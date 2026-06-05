from fastapi import APIRouter, HTTPException
from app.config import get_settings
from app.database import get_pool
from app.models.agent import AgentRunRequest, AgentRunResponse, ToolCallRecord
from app.services.agent_service import run_agent

router = APIRouter(tags=["Agents"])


@router.post("/run", response_model=AgentRunResponse)
async def run_agent_endpoint(request: AgentRunRequest):
    """
    Execute a LangGraph ReAct agent with the given config and input.
    Called by the Core API after fetching the agent record.
    """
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
            user_input=request.input,
            pool=pool,
            api_key=settings.OPENAI_API_KEY,
            model=request.model,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Agent execution failed: {exc}") from exc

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
