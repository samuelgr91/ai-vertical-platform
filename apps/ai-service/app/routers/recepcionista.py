"""Receptionist router — wires HTTP to the LangGraph state machine."""
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from app.config import get_settings
from app.services.verticals.healthcare.agent import run_receptionist

router = APIRouter(tags=["Recepcionista"])


class HistoryMessage(BaseModel):
    role: str
    content: str


class RecepcionistaRequest(BaseModel):
    message: str
    contact_id: str
    tenant_id: str
    conversation_id: str | None = None
    history: list[HistoryMessage] = []
    model: str = "gpt-4o-mini"


@router.post("/run")
async def recepcionista_run(req: RecepcionistaRequest):
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")
    try:
        result = await run_receptionist(
            message=req.message,
            contact_id=req.contact_id,
            tenant_id=req.tenant_id,
            conversation_id=req.conversation_id,
            api_key=settings.OPENAI_API_KEY,
            history=[h.model_dump() for h in req.history],
            model=req.model,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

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
    }
