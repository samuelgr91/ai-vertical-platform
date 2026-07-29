import json

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from langchain_core.messages import AIMessage
from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent

from app.config import get_settings
from app.database import get_pool
from app.models.agent import AgentRunRequest, AgentRunResponse, ToolCallRecord
from app.security import INTERNAL_ERROR_MESSAGE
from app.services.agent_service import _build_tools, fetch_conversation_history, run_agent

router = APIRouter(tags=["Agents"])


@router.post("/run", response_model=AgentRunResponse)
async def run_agent_endpoint(request: AgentRunRequest):
    """Execute a LangGraph ReAct agent (blocking). Called by the Core API."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")
    if not settings.DATABASE_URL:
        raise HTTPException(status_code=503, detail="Database not configured")

    pool = await get_pool()

    try:
        result = await run_agent(
            instructions=request.instructions,
            allowed_tools=request.allowed_tools,
            approval_rules=request.approval_rules,
            tenant_id=request.tenant_id,
            conversation_id=request.conversation_id,
            user_input=request.input,
            pool=pool,
            api_key=settings.OPENAI_API_KEY,
            model=request.model,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_MESSAGE) from exc

    return AgentRunResponse(
        agent_run_id=request.agent_run_id,
        output=result.output,
        tool_calls=[
            ToolCallRecord(
                tool_name=tc.tool_name,
                input=tc.input,
                output=tc.output,
                status=tc.status,
            )
            for tc in result.tool_calls
        ],
        model=result.model,
        tokens_used=result.tokens_used,
        requires_approval=result.requires_approval,
    )


@router.post("/run/stream")
async def run_agent_stream(request: AgentRunRequest):
    """Execute a LangGraph ReAct agent with SSE streaming."""
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")
    if not settings.DATABASE_URL:
        raise HTTPException(status_code=503, detail="Database not configured")

    pool = await get_pool()

    async def event_generator():
        try:
            tools, _ = _build_tools(
                request.allowed_tools, request.tenant_id, pool, settings.OPENAI_API_KEY
            )
            llm = ChatOpenAI(
                model=request.model,
                api_key=settings.OPENAI_API_KEY,
                temperature=0.2,
            )
            system_prompt = (
                request.instructions
                or "Você é um assistente prestativo. Responda com base nos documentos disponíveis."
            )
            agent = create_react_agent(llm, tools, prompt=system_prompt)

            history: list = []
            if request.conversation_id:
                history = await fetch_conversation_history(pool, request.conversation_id)

            full_response = ""

            async for event in agent.astream_events(
                {"messages": [*history, ("human", request.input)]},
                version="v2",
            ):
                kind = event["event"]

                if kind == "on_chat_model_stream":
                    chunk = event["data"]["chunk"].content
                    if chunk:
                        full_response += chunk
                        yield f"data: {json.dumps({'type': 'token', 'content': chunk})}\n\n"

                elif kind == "on_tool_start":
                    yield f"data: {json.dumps({'type': 'tool_call', 'tool': event['name'], 'input': str(event['data'].get('input', ''))})}\n\n"

                elif kind == "on_tool_end":
                    yield f"data: {json.dumps({'type': 'tool_result', 'tool': event['name']})}\n\n"

            requires_approval = bool(
                request.approval_rules and request.approval_rules.get("always_require")
            )
            yield f"data: {json.dumps({'type': 'done', 'full_response': full_response, 'requires_approval': requires_approval, 'agent_run_id': request.agent_run_id})}\n\n"

        except Exception:
            yield f"data: {json.dumps({'type': 'error', 'message': INTERNAL_ERROR_MESSAGE})}\n\n"

        yield "data: [DONE]\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
