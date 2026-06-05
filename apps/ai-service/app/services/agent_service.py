"""
Agent Service — Phase 11.

Executes a LangGraph ReAct agent with a dynamic tool registry.
Tools available: rag_search, get_documents.
"""

from dataclasses import dataclass, field
from typing import Any

import asyncpg
from langchain_core.messages import AIMessage
from langchain_core.tools import tool as lc_tool
from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent

from .rag_service import embed_texts, search_similar


@dataclass
class ToolCallRecord:
    tool_name: str
    input: dict[str, Any]
    output: str
    status: str = "success"


@dataclass
class AgentRunResult:
    output: str
    tool_calls: list[ToolCallRecord] = field(default_factory=list)
    model: str = ""
    tokens_used: int = 0
    requires_approval: bool = False


def _build_tools(
    allowed_tools: list[str],
    tenant_id: str,
    pool: asyncpg.Pool,
    api_key: str,
) -> tuple[list, list[ToolCallRecord]]:
    call_log: list[ToolCallRecord] = []
    tools = []

    if "rag_search" in allowed_tools:

        @lc_tool
        async def rag_search(query: str) -> str:
            """Search the tenant knowledge base for information relevant to the query."""
            try:
                [embedding] = await embed_texts([query], api_key)
                chunks = await search_similar(pool, embedding, tenant_id, top_k=4)
                if not chunks:
                    result = "Nenhum documento relevante encontrado."
                else:
                    result = "\n---\n".join(
                        f"[{c.title}]: {c.content[:600]}" for c in chunks
                    )
                call_log.append(ToolCallRecord("rag_search", {"query": query}, result))
                return result
            except Exception as exc:
                err = f"Erro ao buscar na base de conhecimento: {exc}"
                call_log.append(ToolCallRecord("rag_search", {"query": query}, err, "error"))
                return err

        tools.append(rag_search)

    if "get_documents" in allowed_tools:

        @lc_tool
        async def get_documents() -> str:
            """List all indexed documents available in the tenant knowledge base."""
            try:
                async with pool.acquire() as conn:
                    rows = await conn.fetch(
                        "SELECT title FROM documents WHERE tenant_id = $1 AND status = 'PROCESSED' LIMIT 20",
                        tenant_id,
                    )
                result = (
                    "\n".join(f"- {r['title']}" for r in rows)
                    or "Nenhum documento disponível."
                )
                call_log.append(ToolCallRecord("get_documents", {}, result))
                return result
            except Exception as exc:
                err = f"Erro ao listar documentos: {exc}"
                call_log.append(ToolCallRecord("get_documents", {}, err, "error"))
                return err

        tools.append(get_documents)

    return tools, call_log


async def run_agent(
    instructions: str | None,
    allowed_tools: list[str],
    approval_rules: dict[str, Any] | None,
    tenant_id: str,
    user_input: str,
    pool: asyncpg.Pool,
    api_key: str,
    model: str,
) -> AgentRunResult:
    tools, call_log = _build_tools(allowed_tools, tenant_id, pool, api_key)

    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.2)

    system_prompt = (
        instructions
        or "Você é um assistente prestativo. Responda com base nos documentos disponíveis."
    )

    agent = create_react_agent(llm, tools, prompt=system_prompt)

    result = await agent.ainvoke({"messages": [("human", user_input)]})

    # Extract final AI text output
    output = ""
    for msg in reversed(result["messages"]):
        if isinstance(msg, AIMessage) and msg.content:
            output = str(msg.content)
            break

    # Sum token usage across all messages
    tokens_used = 0
    for msg in result["messages"]:
        if hasattr(msg, "usage_metadata") and msg.usage_metadata:
            tokens_used += msg.usage_metadata.get("total_tokens", 0)

    requires_approval = bool(approval_rules and approval_rules.get("always_require"))

    return AgentRunResult(
        output=output,
        tool_calls=call_log,
        model=model,
        tokens_used=tokens_used,
        requires_approval=requires_approval,
    )
