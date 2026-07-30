"""Receptionist router — wires HTTP to the LangGraph state machine."""
import time
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.config import get_settings
from app.security import INTERNAL_ERROR_MESSAGE
from app.services.verticals.healthcare.agent import run_receptionist
from app.services.verticals.healthcare.agent.intent import DEFAULT_CLASSIFIER_MODEL
from app.observability import bind_context, observe_agent, structured_log

router = APIRouter(tags=["Recepcionista"])


class HistoryMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(..., min_length=1, max_length=4_000)


class RecepcionistaRequest(BaseModel):
    message: str
    contact_id: str
    tenant_id: str
    # Required: cross-turn state is keyed by conversation_id. Missing it means
    # the caller cannot honour a pending confirmation across turns, and the
    # service is not allowed to silently fabricate one. Absence surfaces as
    # 422 (Pydantic contract error), not as a conversational handoff — that
    # would hide a wiring bug behind a user-facing message.
    conversation_id: str = Field(..., min_length=1)
    history: list[HistoryMessage] = Field(default_factory=list, max_length=50)
    model: str | None = Field(default=None, min_length=1)
    # Point 3 — stable id of the inbound request (the Core API sends the
    # Message row id). Every state mutation derives its idempotency key from
    # it, so a redelivery replays instead of executing twice. A fresh id per
    # attempt would defeat idempotency, which is why the caller must not
    # generate one per retry.
    request_id: str | None = None
    # Token proving this run owns the conversation lock. Forwarded to the Core
    # API on each mutation; a superseded token is refused there.
    lock_token: str | None = None


@router.post("/run")
async def recepcionista_run(req: RecepcionistaRequest):
    started = time.perf_counter()
    bind_context(
        request_id=req.request_id,
        message_id=req.request_id,
        conversation_id=req.conversation_id,
        tenant_id=req.tenant_id,
        vertical="HEALTHCARE",
    )
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        observe_agent(
            "failure",
            (time.perf_counter() - started) * 1000,
            vertical="HEALTHCARE",
            error_code="OPENAI_NOT_CONFIGURED",
        )
        raise HTTPException(
            status_code=503,
            detail={
                "code": "OPENAI_NOT_CONFIGURED",
                "stage": "agent_configuration",
                "message": "AI provider is not configured.",
            },
        )
    try:
        result = await run_receptionist(
            message=req.message,
            contact_id=req.contact_id,
            tenant_id=req.tenant_id,
            conversation_id=req.conversation_id,
            api_key=settings.OPENAI_API_KEY,
            history=[h.model_dump() for h in req.history],
            model=req.model or DEFAULT_CLASSIFIER_MODEL,
            request_id=req.request_id,
            lock_token=req.lock_token,
        )
    except Exception as exc:
        duration_ms = (time.perf_counter() - started) * 1000
        observe_agent(
            "failure",
            duration_ms,
            vertical="HEALTHCARE",
            error_code="AI_AGENT_FAILED",
        )
        structured_log(
            "agent.run.failed",
            "agent_execution",
            "failure",
            level="error",
            error_code="AI_AGENT_FAILED",
            duration_ms=duration_ms,
        )
        raise HTTPException(
            status_code=500,
            detail={
                "code": "AI_AGENT_FAILED",
                "stage": "agent_execution",
                "message": INTERNAL_ERROR_MESSAGE,
            },
        ) from exc

    duration_ms = (time.perf_counter() - started) * 1000
    outcome = "handoff" if result.needs_handoff else "success"
    observe_agent(
        outcome,
        duration_ms,
        vertical="HEALTHCARE",
        handoff_reason=result.handoff_reason,
    )
    structured_log(
        "agent.run.completed",
        "agent_execution",
        outcome,
        duration_ms=duration_ms,
    )

    return {
        "reply": result.reply,
        "tool_calls": [
            {"tool_name": tc.name, "input": tc.input, "output": tc.output, "status": tc.status}
            for tc in result.tool_calls
        ],
        "model": result.model,
        "tokens_used": result.tokens_used,
        "needs_handoff": result.needs_handoff,
        "handoff_reason": result.handoff_reason,
        "safety_decision": result.safety_decision,
    }
