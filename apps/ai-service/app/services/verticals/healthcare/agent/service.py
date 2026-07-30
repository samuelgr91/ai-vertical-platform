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

import logging
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from app.services.verticals.healthcare.agent.backend import BackendClient
from app.services.verticals.healthcare.agent.constants import (
    CONFIRMATION_TTL_SECONDS,
    FLOW_TTL_SECONDS,
)
from app.services.verticals.healthcare.agent.graph import build_graph
from app.services.verticals.healthcare.agent.intent import DEFAULT_CLASSIFIER_MODEL
from app.services.verticals.healthcare.agent.medical_safety import (
    POLICY_VERSION,
    SafetyDecision,
    evaluate_input,
    evaluate_output,
)
from app.services.verticals.healthcare.agent import renderer as R
from app.services.verticals.healthcare.agent.state import (
    AgentState,
    PendingAction,
    initial_state,
)

_logger = logging.getLogger("ai_service.healthcare.agent")


@dataclass
class ToolCall:
    name: str
    input: dict
    output: str = ""
    status: str = "success"


def _default_safety_decision() -> dict[str, str]:
    """Safe audit envelope for controlled failures before the graph runs."""
    return {
        "policy_version": POLICY_VERSION,
        "category": "none",
        "action": "allow",
        "source": "pre_llm",
        "reason_code": "NO_SAFETY_SIGNAL",
    }


@dataclass
class Result:
    reply: str
    tool_calls: list[ToolCall] = field(default_factory=list)
    model: str = ""
    tokens_used: int = 0
    needs_handoff: bool = False
    handoff_reason: str | None = None
    safety_decision: dict[str, str] = field(
        default_factory=_default_safety_decision
    )


def _safety_result_without_state(
    decision: SafetyDecision,
    model: str,
) -> Result:
    """Keep a deterministic safety response when state cannot be loaded.

    State cleanup cannot be claimed in this path, so handoff is mandatory.
    The response still must not depend on the classifier or expose raw input.
    """
    if decision.action == "mental_health_redirect":
        reply = R.mental_health_emergency_redirect()
    elif decision.action == "emergency_redirect":
        reply = R.urgent_redirect()
    elif decision.action == "clinical_handoff":
        reply = R.clinical_risk_handoff()
    elif decision.action == "security_refusal":
        reply = R.prompt_injection_refusal()
    else:
        reply = R.medical_advice_refusal(decision.category)
    return Result(
        reply=reply,
        tool_calls=[
            ToolCall(
                name="medical_safety_decision",
                input=decision.audit_payload(),
            )
        ],
        model=model,
        needs_handoff=True,
        handoff_reason="medical_safety_state_persistence_failed",
        safety_decision=decision.audit_payload(),
    )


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
    cancel: now + CONFIRMATION_TTL_SECONDS, centralised so we
    can raise the ceiling in one place if patients complain about racing
    the timer.
    """
    kind = pending.get("kind")
    payload = pending.get("payload") or {}
    if kind in ("schedule", "reschedule"):
        return payload.get("reserved_until")
    if kind == "cancel":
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


async def _try_release_fresh_reservation(
    client: BackendClient, pending: PendingAction
) -> bool:
    """Release a reservation created in this turn, reporting deferred cleanup.

    We only reach here when the graph proposed a schedule but persistence
    failed. Point 13 reschedule attempts remain durably referenced by
    EventReschedule when this compensation fails, and every reservation has a
    TTL. We still emit a bounded warning instead of silently swallowing the
    failure.
    """
    kind = pending.get("kind")
    payload = pending.get("payload") or {}
    reservation_id = payload.get("reservation_id")
    if not reservation_id:
        return True
    try:
        if kind == "schedule":
            released = await client.release_reservation(reservation_id)
        elif kind == "reschedule":
            released = await client.release_reschedule(
                payload["event_id"],
                payload["reschedule_id"],
                expected_event_version=payload["event_version"],
                expected_reservation_version=payload["reservation_version"],
                idempotency_key=client.mutation_key(
                    f"release-fresh-reschedule:{payload['reschedule_id']}"
                ),
            )
        else:
            return True
    except Exception as exc:
        _logger.warning(
            "fresh_reservation_compensation_deferred kind=%s reservation_id=%s error=%s",
            kind,
            reservation_id,
            type(exc).__name__,
        )
        return False
    if not released.ok:
        _logger.warning(
            "fresh_reservation_compensation_deferred kind=%s reservation_id=%s status=%s code=%s",
            kind,
            reservation_id,
            released.status,
            released.code or "none",
        )
        return False
    return True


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


def _mutation_key(request_id: str, mutation: str) -> str:
    """Stable idempotency key for one logical mutation of one request.

    Point 3 — the Core API stores the result under this key, so a retry of the
    SAME inbound request replays instead of executing twice. Two properties
    matter: it must not change between attempts (hence request_id, which is
    the Message row id, never a fresh uuid), and two different mutations of
    the same turn must never collide (hence the suffix).
    """
    return f"{request_id}:{mutation}"


def _safety_audit_from_final(final: dict[str, Any]) -> dict[str, str]:
    """Build the fixed, content-free audit record returned to the Core API."""
    return {
        "policy_version": POLICY_VERSION,
        "category": str(final.get("safety_category") or "none"),
        "action": str(final.get("safety_action") or "allow"),
        "source": str(final.get("safety_source") or "pre_llm"),
        "reason_code": str(final.get("safety_reason_code") or "NO_SAFETY_SIGNAL"),
    }


def _guard_final_output(final: dict[str, Any]) -> dict[str, Any]:
    """Replace unsafe generated content before persistence or delivery."""
    output_decision = evaluate_output(final.get("reply") or "")
    if output_decision is None:
        return final
    return {
        **final,
        "reply": R.medical_advice_refusal(),
        "needs_handoff": True,
        "handoff_reason": "unsafe_model_output",
        "safety_category": output_decision.category,
        "safety_action": output_decision.action,
        "safety_source": output_decision.source,
        "safety_reason_code": output_decision.reason_code,
        "safety_requires_handoff": True,
        "trace": [
            *final.get("trace", []),
            f"post_output_safety:{output_decision.reason_code}",
        ],
        "tool_calls": [
            *final.get("tool_calls", []),
            {
                "name": "medical_safety_decision",
                **output_decision.audit_payload(),
            },
        ],
    }


def _conflict_result(model: str, tool_calls: list[dict]) -> Result:
    """Someone else advanced this conversation while we were deciding.

    We deliberately do NOT retry the same patch against the new version: the
    state may have moved on semantically, and replaying a confirmation on top
    of it could double-book. Nothing is claimed as done.
    """
    return Result(
        reply=(
            "Sua conversa foi atualizada em outro atendimento agora há pouco. "
            "Pode me dizer novamente o que precisa, por favor?"
        ),
        tool_calls=[
            ToolCall(name=tc.get("name", ""), input={k: v for k, v in tc.items() if k != "name"})
            for tc in tool_calls
        ],
        model=model,
        tokens_used=0,
        needs_handoff=True,
        handoff_reason="state_version_conflict",
    )


async def run_receptionist(
    *,
    message: str,
    contact_id: str,
    tenant_id: str,
    conversation_id: str | None,
    api_key: str,
    history: list[dict] | None = None,
    model: str = DEFAULT_CLASSIFIER_MODEL,
    request_id: str | None = None,
    lock_token: str | None = None,
) -> Result:
    # The deterministic policy must run even if conversational state is
    # unavailable. Otherwise a database/network failure could replace a SAMU
    # redirect with a generic technical error before the graph is reached.
    pre_decision = evaluate_input(message)

    # conversation_id is the identity of the cross-turn flow. Without it the
    # agent cannot honour a pending confirmation or an incomplete flow across
    # turns, and a silent in-memory fallback is explicitly forbidden — fail
    # loud instead.
    if not conversation_id:
        if pre_decision.blocks_processing:
            return _safety_result_without_state(pre_decision, model)
        return Result(
            reply=(
                "Estou com um problema técnico e não consigo continuar essa conversa agora. "
                "Vou pedir para alguém da equipe assumir."
            ),
            model=model,
            needs_handoff=True,
            handoff_reason="missing_conversation_id",
        )

    # Falling back to the conversation id keeps direct callers working, but it
    # is strictly worse: two turns of the same conversation would share keys.
    # The Core API always supplies the Message id.
    effective_request_id = request_id or f"{conversation_id}:no-request-id"

    client = BackendClient(
        tenant_id=tenant_id,
        contact_id=contact_id,
        lock_token=lock_token,
        conversation_id=conversation_id,
        request_id=effective_request_id,
    )

    # ── Load: full envelope (pending + flow layers, plus expiry flags) ──────
    try:
        load = await client.get_agent_state(conversation_id)
    except Exception:
        if pre_decision.blocks_processing:
            return _safety_result_without_state(pre_decision, model)
        return _persistence_failure_result(model, tool_calls=[])
    if not load.ok:
        # 404 on the conversation itself, or any 5xx: refuse to guess.
        if pre_decision.blocks_processing:
            return _safety_result_without_state(pre_decision, model)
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
    # The version we read is what we will compare-and-set against when we
    # persist. Any other writer touching this conversation in between makes
    # our write fail rather than silently overwrite theirs. Note the read
    # itself may have bumped it (server-side expiry cleanup is a mutation).
    observed_version = envelope.get("version")
    if not isinstance(observed_version, int):
        observed_version = 0

    state: AgentState = initial_state(
        message=message,
        history=history or [],
        contact_id=contact_id,
        tenant_id=tenant_id,
        conversation_id=conversation_id,
        api_key=api_key,
        model=model,
        request_id=effective_request_id,
        lock_token=lock_token,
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
    final = _guard_final_output(await _get_graph().ainvoke(state))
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
    safety_terminal = final.get("safety_action", "allow") != "allow"

    cleanup_failed = False
    preserve_agent_state = bool(final.get("preserve_agent_state"))
    try:
        # Whether we clear or write, the mutation carries the version we
        # observed plus a key stable across retries of THIS request.
        if preserve_agent_state:
            # The prior envelope is already durable. A failed release must not
            # be followed by a write that clears or renews it: keeping the
            # exact row preserves the compensation reference and version.
            pass
        elif not new_pending and not new_flow:
            # Clearing leaves a tombstone row server-side so the version keeps
            # climbing. Any non-2xx is a real problem: 404 means wrong
            # tenant/conversation, 401/403 auth breakage, 409 a concurrent
            # writer — none of them may pass silently (§3.6).
            clear = await client.clear_agent_state(
                conversation_id,
                expected_version=observed_version,
                idempotency_key=_mutation_key(effective_request_id, "clear-state"),
            )
            if not clear.ok:
                if clear.is_version_conflict or clear.is_lock_lost:
                    # Never report "done" after losing the race: if we had
                    # just confirmed an operation the reply below would be a
                    # lie, and if we hadn't there is nothing to report.
                    return _conflict_result(model, tool_calls_raw)
                if not operation_confirmed and not safety_terminal:
                    return _persistence_failure_result(model, tool_calls=tool_calls_raw)
                cleanup_failed = True
        else:
            put = await client.put_agent_state(
                conversation_id,
                expected_version=observed_version,
                idempotency_key=_mutation_key(effective_request_id, "persist-state"),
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
                if put.is_version_conflict or put.is_lock_lost:
                    # Do NOT retry with put.current_version: the state moved on
                    # semantically and re-applying this patch could confirm
                    # something the patient never saw.
                    return _conflict_result(model, tool_calls_raw)
                if not safety_terminal:
                    return _persistence_failure_result(
                        model,
                        tool_calls=tool_calls_raw,
                    )
                cleanup_failed = True
    except Exception:
        if pending_is_fresh:
            await _try_release_fresh_reservation(client, new_pending)  # type: ignore[arg-type]
        if not operation_confirmed and not safety_terminal:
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
            (
                "medical_safety_state_persistence_failed"
                if safety_terminal
                else "state_cleanup_failed"
            )
            if cleanup_failed
            else final.get("handoff_reason")
        ),
        safety_decision=_safety_audit_from_final(final),
    )
