from pydantic import BaseModel, Field
from typing import Any


class AgentRunRequest(BaseModel):
    agent_id: str
    agent_run_id: str
    tenant_id: str
    conversation_id: str | None = None
    input: str = Field(..., min_length=1)
    instructions: str | None = None
    allowed_tools: list[str] = Field(default_factory=list)
    approval_rules: dict[str, Any] | None = None
    model: str = "gpt-4o-mini"


class ToolCallRecord(BaseModel):
    tool_name: str
    input: dict[str, Any]
    output: str
    status: str = "success"


class AgentRunResponse(BaseModel):
    agent_run_id: str
    output: str
    tool_calls: list[ToolCallRecord] = []
    model: str
    tokens_used: int
    requires_approval: bool = False
