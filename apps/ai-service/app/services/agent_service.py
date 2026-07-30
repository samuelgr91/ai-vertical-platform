"""
Agent Service — executes a LangGraph ReAct agent with a dynamic tool registry.
Tools: rag_search, get_documents, get_contacts, schedule_appointment, create_case_note.
"""

from dataclasses import dataclass, field
from typing import Any

import asyncpg
import httpx
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.tools import tool as lc_tool
from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent

from app.config import get_settings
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


async def fetch_conversation_history(
    pool: asyncpg.Pool,
    conversation_id: str,
    limit: int = 20,
) -> list:
    """Fetch last N messages from a conversation as LangChain messages."""
    rows = await pool.fetch(
        """
        SELECT sendertype, content FROM messages
        WHERE conversationid = $1
        ORDER BY createdat ASC
        LIMIT $2
        """,
        conversation_id,
        limit,
    )
    history = []
    for row in rows:
        if row["sendertype"] in ("USER", "CONTACT"):
            history.append(HumanMessage(content=row["content"]))
        else:
            history.append(AIMessage(content=row["content"]))
    return history


def _build_tools(
    allowed_tools: list[str],
    tenant_id: str,
    pool: asyncpg.Pool,
    api_key: str,
) -> tuple[list, list[ToolCallRecord]]:
    settings = get_settings()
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
                        """
                        SELECT title
                        FROM documents
                        WHERE "tenantId" = $1
                          AND status = 'PROCESSED'::"DocumentStatus"
                          AND "knowledgeScope" = 'ADMINISTRATIVE'::"KnowledgeScope"
                          AND "isCurrent" = true
                          AND "validFrom" <= now()
                          AND ("validUntil" IS NULL OR "validUntil" > now())
                          AND "contactId" IS NULL
                          AND "caseId" IS NULL
                        LIMIT 20
                        """,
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

    if "get_contacts" in allowed_tools:

        @lc_tool
        async def get_contacts(query: str) -> str:
            """Search for patients or contacts by name. Use to find a contact ID before scheduling."""
            try:
                async with httpx.AsyncClient(timeout=10.0) as client:
                    r = await client.get(
                        f"{settings.CORE_API_URL}/contacts",
                        params={"search": query},
                        headers={
                            "x-internal-token": settings.INTERNAL_SERVICE_TOKEN,
                            "x-tenant-id": tenant_id,
                        },
                    )
                contacts = r.json() if r.status_code == 200 else []
                if not contacts:
                    result = "Nenhum contato encontrado."
                else:
                    result = "\n".join(
                        f"- {c['name']} (id: {c['id']}, phone: {c.get('phone') or 'N/A'})"
                        for c in contacts[:10]
                    )
                call_log.append(ToolCallRecord("get_contacts", {"query": query}, result))
                return result
            except Exception as exc:
                err = f"Erro ao buscar contatos: {exc}"
                call_log.append(ToolCallRecord("get_contacts", {"query": query}, err, "error"))
                return err

        tools.append(get_contacts)

    if "schedule_appointment" in allowed_tools:

        @lc_tool
        async def schedule_appointment(
            contact_id: str,
            professional_id: str,
            datetime: str,
            notes: str = "",
        ) -> str:
            """Schedule a medical appointment. datetime must be ISO 8601 (e.g. 2026-06-10T14:00:00)."""
            try:
                async with httpx.AsyncClient(timeout=10.0) as client:
                    r = await client.post(
                        f"{settings.CORE_API_URL}/events",
                        json={
                            "title": "Consulta",
                            "type": "consulta",
                            "startsAt": datetime,
                            "contactId": contact_id,
                            "professionalId": professional_id,
                            "notes": notes,
                        },
                        headers={
                            "x-internal-token": settings.INTERNAL_SERVICE_TOKEN,
                            "x-tenant-id": tenant_id,
                        },
                    )
                ev = r.json() if r.status_code in (200, 201) else {}
                if "id" not in ev:
                    return f"Erro ao agendar: {r.text}"
                result = f"Consulta agendada com sucesso. ID: {ev['id']}, data: {ev.get('startsAt', datetime)}"
                call_log.append(ToolCallRecord("schedule_appointment", {"contact_id": contact_id, "datetime": datetime}, result))
                return result
            except Exception as exc:
                err = f"Erro ao agendar consulta: {exc}"
                call_log.append(ToolCallRecord("schedule_appointment", {"contact_id": contact_id, "datetime": datetime}, err, "error"))
                return err

        tools.append(schedule_appointment)

    if "create_case_note" in allowed_tools:

        @lc_tool
        async def create_case_note(
            contact_id: str,
            content: str,
            type: str = "OTHER",
        ) -> str:
            """Add a note or record to a patient's file. type: ANAMNESIS | EVOLUTION | PRESCRIPTION | OTHER."""
            try:
                async with httpx.AsyncClient(timeout=10.0) as client:
                    r = await client.post(
                        f"{settings.CORE_API_URL}/cases",
                        json={
                            "title": f"[{type}] Registro automático",
                            "contactId": contact_id,
                            "status": "open",
                            "notes": content,
                        },
                        headers={
                            "x-internal-token": settings.INTERNAL_SERVICE_TOKEN,
                            "x-tenant-id": tenant_id,
                        },
                    )
                c = r.json() if r.status_code in (200, 201) else {}
                if "id" not in c:
                    return f"Erro ao criar registro: {r.text}"
                result = f"Registro criado com sucesso. ID: {c['id']}"
                call_log.append(ToolCallRecord("create_case_note", {"contact_id": contact_id, "type": type}, result))
                return result
            except Exception as exc:
                err = f"Erro ao criar registro no prontuário: {exc}"
                call_log.append(ToolCallRecord("create_case_note", {"contact_id": contact_id, "type": type}, err, "error"))
                return err

        tools.append(create_case_note)

    return tools, call_log


async def run_agent(
    instructions: str | None,
    allowed_tools: list[str],
    approval_rules: dict[str, Any] | None,
    tenant_id: str,
    conversation_id: str | None,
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

    # Inject conversation history as context
    history: list = []
    if conversation_id:
        history = await fetch_conversation_history(pool, conversation_id)

    result = await agent.ainvoke({"messages": [*history, ("human", user_input)]})

    output = ""
    for msg in reversed(result["messages"]):
        if isinstance(msg, AIMessage) and msg.content:
            output = str(msg.content)
            break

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
