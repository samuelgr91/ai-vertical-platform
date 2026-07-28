"""Entrypoint. Translates router input/output to/from AgentState.

This is the ONLY public surface of the new agent. Callers see a dict in,
a Result out — same wire contract as the previous receptionist.

Cross-turn state lives in Postgres, owned by the Core API, in TWO independent
layers exposed through a single envelope at /conversations/:id/agent-state:

  * Pending-action layer (Point 1): the `{kind,payload,summary}` needed to
    interpret the next "sim/não". TTL from the reservation (schedule) or a
    fixed ~5min window (cancel/reschedule).
  * Incomplete-flow layer (Point 2): flow + step + structured context to
    resume multi-turn SCHEDULE/CANCEL/RESCHEDULE processes across messages.
    TTL ~30min so slow patients don't get their process silently reinterpreted.

This module talks HTTP through BackendClient — it never touches the DB. Two
constraints follow from that:

  * We refuse to invent state if load fails. A network error is *not* the
    same as "no pending action" or "no active flow" — silently defaulting
    would let a stale confirmation or step slip through the next turn.
  * We refuse to offer a fresh "Posso confirmar?" if the persist call fails.
    If a reservation was just created, we try to release it before returning
    the controlled error; otherwise the patient sees a confirmation prompt
    whose "sim" the next turn can't recover.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from app.services.verticals.healthcare.agent.backend import BackendClient
from app.services.verticals.healthcare.agent.constants import (
    CONFIRMATION_TTL_SECONDS,
    FLOW_TTL_SECONDS,
)
from app.services.verticals.healthcare.agent.graph import build_graph
from app.services.verticals.healthcare.agent.state import (
    AgentState,
    PendingAction,
    initial_state,
)


@dataclass
class ToolCall:
    name: str
    input: dict
    output: str = ""
    status: str = "success"


@dataclass
class Result:
    reply: str
    tool_calls: list[ToolCall] = field(default_factory=list)
    model: str = ""
    tokens_used: int = 0
    needs_handoff: bool = False
    handoff_reason: str | None = None


_graph = None


def _get_graph():
    global _graph
    if _graph is None:
        _graph = build_graph()
    return _graph


def _compute_pending_expires_at_iso(pending: PendingAction) -> str | None:
    """Return the ISO-8601 expiry the Core API should stamp on the pending action.

    schedule: prefer the reservation's reservedUntil (already in payload —
    set by propose_schedule_node). Falls through to `None` if the reservation
    path wasn't taken (legacy compatibility).
    cancel / reschedule: now + CONFIRMATION_TTL_SECONDS, centralised so we
    can raise the ceiling in one place if patients complain about racing
    the timer.
    """
    kind = pending.get("kind")
    payload = pending.get("payload") or {}
    if kind == "schedule":
        return payload.get("reserved_until")
    if kind in ("cancel", "reschedule"):
        return (datetime.now(timezone.utc) + timedelta(seconds=CONFIRMATION_TTL_SECONDS)).isoformat()
    return None


def _compute_flow_expires_at_iso() -> str:
    """Fresh flow TTL — bumped each time we persist the flow layer.

    Kept as a plain 'now + TTL' rather than 'preserve original expiry'
    because every turn that advances the flow is evidence the patient is
    still engaged; punishing them for a slow earlier turn would break the
    UX ("estava respondendo devagar, mas ainda estou aqui").
    """
    return (datetime.now(timezone.utc) + timedelta(seconds=FLOW_TTL_SECONDS)).isoformat()


async def _try_release_fresh_reservation(client: BackendClient, pending: PendingAction) -> None:
    """Best-effort release of a schedule reservation created in this turn.

    We only reach here when the graph proposed a schedule but persistence
    failed. Leaving the slot held would block other patients until the TTL
    expires; release is idempotent server-side, so we swallow errors.
    """
    if pending.get("kind") != "schedule":
        return
    reservation_id = (pending.get("payload") or {}).get("reservation_id")
    if not reservation_id:
        return
    try:
        await client.release_reservation(reservation_id)
    except Exception:
        # Deliberately silent: the reservation TTL is the safety net.
        pass


def _persistence_failure_result(model: str, tool_calls: list[dict]) -> Result:
    """Returned when we couldn't persist the envelope.

    Never asks the patient to confirm — a "sim" the next turn can't
    resolve is worse than a controlled fallback. Flags handoff so an
    operator can see something went wrong.
    """
    return Result(
        reply=(
            "Não consegui registrar sua solicitação com segurança neste momento. "
            "Vou pedir para alguém da equipe entrar em contato com você em instantes."
        ),
        tool_calls=[
            ToolCall(name=tc.get("name", ""), input={k: v for k, v in tc.items() if k != "name"})
            for tc in tool_calls
        ],
        model=model,
        tokens_used=0,
        needs_handoff=True,
        handoff_reason="pending_action_persistence_failed",
    )


async def run_receptionist(
    *,
    message: str,
    contact_id: str,
    tenant_id: str,
    conversation_id: str | None,
    api_key: str,
    history: list[dict] | None = None,
    model: str = "gpt-4o-mini",
) -> Result:
    # conversation_id is the identity of the cross-turn flow. Without it the
    # agent cannot honour a pending confirmation or an incomplete flow across
    # turns, and a silent in-memory fallback is explicitly forbidden — fail
    # loud instead.
    if not conversation_id:
        return Result(
            reply=(
                "Estou com um problema técnico e não consigo continuar essa conversa agora. "
                "Vou pedir para alguém da equipe assumir."
            ),
            model=model,
            needs_handoff=True,
            handoff_reason="missing_conversation_id",
        )

    client = BackendClient(tenant_id=tenant_id, contact_id=contact_id)

    # ── Load: full envelope (pending + flow layers, plus expiry flags) ──────
    try:
        load = await client.get_agent_state(conversation_id)
    except Exception:
        return _persistence_failure_result(model, tool_calls=[])
    if not load.ok:
        # 404 on the conversation itself, or any 5xx: refuse to guess.
        return _persistence_failure_result(model, tool_calls=[])

    envelope: dict = load.data if isinstance(load.data, dict) else {}
    existing_pending_raw = envelope.get("pendingAction") or None
    existing_pending_expires = envelope.get("expiresAt") or None
    existing_flow = envelope.get("flow") or None
    existing_step = envelope.get("step") or None
    existing_flow_context = envelope.get("context") or None
    existing_flow_expires = envelope.get("flowExpiresAt") or None
    expired_flags = envelope.get("expired") or {}
    pending_expired = bool(expired_flags.get("pending"))
    flow_expired = bool(expired_flags.get("flow"))

    state: AgentState = initial_state(
        message=message,
        history=history or [],
        contact_id=contact_id,
        tenant_id=tenant_id,
        conversation_id=conversation_id,
        api_key=api_key,
        model=model,
    )
    if existing_pending_raw:
        # The Core API stores whatever we PUT verbatim — the shape matches
        # PendingAction by construction, no re-validation needed.
        state["pending_action"] = existing_pending_raw  # type: ignore[assignment]
        state["pending_expires_at"] = existing_pending_expires
    if existing_flow:
        state["active_flow"] = existing_flow  # type: ignore[assignment]
        state["current_step"] = existing_step  # type: ignore[assignment]
        state["flow_context"] = existing_flow_context  # type: ignore[assignment]
        state["flow_expires_at"] = existing_flow_expires
    state["pending_expired_just_now"] = pending_expired
    state["flow_expired_just_now"] = flow_expired

    # ── Execute the graph ────────────────────────────────────────────────────
    final = await _get_graph().ainvoke(state)
    new_pending: dict | None = final.get("pending_action")
    new_flow = final.get("active_flow")
    new_step = final.get("current_step")
    new_flow_context = final.get("flow_context")
    tool_calls_raw: list[dict] = final.get("tool_calls", [])

    # ── Persist: mirror the graph's decision to Postgres ────────────────────
    #
    # Two layers, one round-trip. We PUT explicit values for every field
    # (never rely on partial-upsert preservation here) so the persisted row
    # always matches what the graph decided this turn — no stale flow
    # surviving because a node forgot to touch it.
    pending_expires_iso = _compute_pending_expires_at_iso(new_pending) if new_pending else None  # type: ignore[arg-type]
    flow_expires_iso = _compute_flow_expires_at_iso() if new_flow else None

    # A reservation may only be auto-released on persistence failure when the
    # pending action was created THIS turn. Releasing the reservation of a
    # pre-existing pending (e.g. the patient asked an unrelated question while
    # a confirmation was open) would silently invalidate a still-valid "sim".
    pending_is_fresh = new_pending is not None and new_pending != existing_pending_raw
    # True when the graph completed a state-changing operation this turn
    # (event created/cancelled/moved). If only the state CLEANUP fails after
    # that, the truthful reply is "it worked" — plus a handoff flag so an
    # operator knows the leftover row needs eyes. Claiming failure would be a
    # lie; claiming clean success would hide the broken cleanup.
    operation_confirmed = bool(final.get("confirmed"))

    cleanup_failed = False
    try:
        # If nothing to persist on either layer, wipe the row so the next turn
        # loads a clean envelope (avoids a lingering expiry stamp on a NULL
        # payload). Any non-2xx here is a real problem: state-absent is 204 by
        # contract, so 404 means wrong tenant/conversation, 401/403 means auth
        # breakage — none of them may pass silently (§3.6).
        if not new_pending and not new_flow:
            clear = await client.clear_agent_state(conversation_id)
            if not clear.ok:
                if not operation_confirmed:
                    return _persistence_failure_result(model, tool_calls=tool_calls_raw)
                cleanup_failed = True
        else:
            put = await client.put_agent_state(
                conversation_id,
                pending_action=new_pending,
                expires_at_iso=pending_expires_iso,
                flow=new_flow,
                step=new_step,
                context=new_flow_context,
                flow_expires_at_iso=flow_expires_iso,
            )
            if not put.ok:
                # Newly-proposed action couldn't be saved. Release any fresh
                # reservation we're about to abandon and refuse to prompt.
                if pending_is_fresh:
                    await _try_release_fresh_reservation(client, new_pending)  # type: ignore[arg-type]
                return _persistence_failure_result(model, tool_calls=tool_calls_raw)
    except Exception:
        if pending_is_fresh:
            await _try_release_fresh_reservation(client, new_pending)  # type: ignore[arg-type]
        if not operation_confirmed:
            return _persistence_failure_result(model, tool_calls=tool_calls_raw)
        cleanup_failed = True

    tool_calls = [
        ToolCall(name=tc.get("name", ""), input={k: v for k, v in tc.items() if k != "name"})
        for tc in tool_calls_raw
    ]
    return Result(
        reply=final.get("reply") or "Olá! Como posso ajudar? 😊",
        tool_calls=tool_calls,
        model=model,
        tokens_used=0,
        needs_handoff=bool(final.get("needs_handoff")) or cleanup_failed,
        handoff_reason=(
            "state_cleanup_failed" if cleanup_failed else final.get("handoff_reason")
        ),
    )
