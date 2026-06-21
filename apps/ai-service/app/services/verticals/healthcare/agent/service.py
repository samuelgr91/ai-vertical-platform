"""Entrypoint. Translates router input/output to/from AgentState.

This is the ONLY public surface of the new agent. Callers see a dict in,
a Result out — same wire contract as the previous receptionist.
"""
from __future__ import annotations

from dataclasses import dataclass, field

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

# Cross-turn pending-action store. The agent is stateless per HTTP call, but a
# "Posso confirmar?" question only makes sense if the answer (sim/não) can find
# the action it was offered. Keyed by contact_id because that's the WhatsApp
# conversation identity. In-process is enough for one ai-service replica; for
# multi-replica deploys swap for Redis.
_pending_store: dict[str, PendingAction] = {}


def _get_graph():
    global _graph
    if _graph is None:
        _graph = build_graph()
    return _graph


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
    state: AgentState = initial_state(
        message=message,
        history=history or [],
        contact_id=contact_id,
        tenant_id=tenant_id,
        conversation_id=conversation_id,
        api_key=api_key,
        model=model,
    )
    state["pending_action"] = _pending_store.get(contact_id)

    final = await _get_graph().ainvoke(state)

    new_pending = final.get("pending_action")
    if new_pending:
        _pending_store[contact_id] = new_pending
    else:
        _pending_store.pop(contact_id, None)

    tool_calls = [
        ToolCall(name=tc.get("name", ""), input={k: v for k, v in tc.items() if k != "name"})
        for tc in final.get("tool_calls", [])
    ]
    return Result(
        reply=final.get("reply") or "Olá! Como posso ajudar? 😊",
        tool_calls=tool_calls,
        model=model,
        tokens_used=0,
        needs_handoff=bool(final.get("needs_handoff")),
        handoff_reason=final.get("handoff_reason"),
    )
