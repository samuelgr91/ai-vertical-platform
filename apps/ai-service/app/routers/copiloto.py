"""
Copiloto de Consulta router — endpoints /copiloto/run and /copiloto/run/sync
"""

import json

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent
from langchain_core.messages import AIMessage
from pydantic import BaseModel

from app.config import get_settings
from app.database import get_pool
from app.services.copiloto_service import run_copiloto, _build_copiloto_tools, COPILOTO_SYSTEM_PROMPT

router = APIRouter(tags=["Copiloto"])


class CopilotoRequest(BaseModel):
    tenant_id: str = ""
    consultation_text: str
    conversation_id: str | None = None
    model: str = "gpt-4o-mini"


@router.post("/run/sync")
async def copiloto_run_sync(req: CopilotoRequest):
    """Execute Copiloto de Consulta (blocking). Returns complete structured JSON."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")
    if not settings.DATABASE_URL:
        raise HTTPException(status_code=503, detail="Database not configured")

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
        raise HTTPException(status_code=500, detail=f"Copiloto execution failed: {exc}") from exc

    return {
        "result": result.output,
        "model": result.model,
        "tokens_used": result.tokens_used,
    }


@router.post("/run")
async def copiloto_run_stream(req: CopilotoRequest):
    """Execute Copiloto de Consulta with SSE streaming. Emits sections as they complete."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")
    if not settings.DATABASE_URL:
        raise HTTPException(status_code=503, detail="Database not configured")

    pool = await get_pool()

    async def event_generator():
        try:
            tools, rag_sources = _build_copiloto_tools(
                req.tenant_id, pool, settings.OPENAI_API_KEY
            )
            llm = ChatOpenAI(
                model=req.model,
                api_key=settings.OPENAI_API_KEY,
                temperature=0.1,
            )
            agent = create_react_agent(llm, tools, prompt=COPILOTO_SYSTEM_PROMPT)

            full_response = ""

            async for event in agent.astream_events(
                {"messages": [("human", req.consultation_text)]},
                version="v2",
            ):
                kind = event["event"]

                if kind == "on_chat_model_stream":
                    chunk = event["data"]["chunk"].content
                    if chunk:
                        full_response += chunk
                        yield f"data: {json.dumps({'type': 'token', 'content': chunk})}\n\n"

                elif kind == "on_tool_start":
                    tool_name = event["name"]
                    tool_labels = {
                        "generate_soap": "📋 Estruturando prontuário SOAP...",
                        "suggest_cid10": "🔍 Sugerindo códigos CID-10...",
                        "draft_prescription": "💊 Rascunhando receita...",
                        "generate_patient_instructions": "📄 Gerando orientações ao paciente...",
                    }
                    yield f"data: {json.dumps({'type': 'tool_call', 'tool': tool_name, 'label': tool_labels.get(tool_name, tool_name)})}\n\n"

                elif kind == "on_tool_end":
                    yield f"data: {json.dumps({'type': 'tool_result', 'tool': event['name']})}\n\n"

            # Parse and emit final structured result
            from app.services.copiloto_service import _parse_copiloto_output
            structured = _parse_copiloto_output(full_response, list(set(rag_sources)))
            yield f"data: {json.dumps({'type': 'done', 'result': structured})}\n\n"

        except Exception as exc:
            yield f"data: {json.dumps({'type': 'error', 'message': str(exc)})}\n\n"

        yield "data: [DONE]\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
