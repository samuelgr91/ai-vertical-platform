"""
Copiloto de Consulta router — RAG-first pipeline.
All answers are grounded in indexed documents (PCDTs, CABs, CID-10, etc.)
"""

from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse
from fastapi.routing import APIRouter
from pydantic import BaseModel

from app.config import get_settings
from app.database import get_pool
from app.security import INTERNAL_ERROR_MESSAGE
from app.services.copiloto_service import run_copiloto, stream_copiloto

router = APIRouter(tags=["Copiloto"])


class CopilotoRequest(BaseModel):
    tenant_id: str = ""
    consultation_text: str
    conversation_id: str | None = None
    model: str = "gpt-4o-mini"


@router.post("/run")
async def copiloto_run(req: CopilotoRequest):
    """Streaming SSE — RAG retrieval then document-grounded synthesis."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")

    pool = await get_pool()

    return StreamingResponse(
        stream_copiloto(
            consultation_text=req.consultation_text,
            tenant_id=req.tenant_id,
            pool=pool,
            api_key=settings.OPENAI_API_KEY,
            model=req.model,
        ),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/run/sync")
async def copiloto_run_sync(req: CopilotoRequest):
    """Blocking — returns complete structured JSON."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")

    pool = await get_pool()

    try:
        result = await run_copiloto(
            consultation_text=req.consultation_text,
            tenant_id=req.tenant_id,
            pool=pool,
            api_key=settings.OPENAI_API_KEY,
            model=req.model,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_MESSAGE) from exc

    return {
        "result": result.output,
        "model": result.model,
        "tokens_used": result.tokens_used,
        "chunks_found": result.chunks_found,
    }
