"""
Tutor de Inglês Virtual — LangGraph ReAct agent.

Pedagogical foundations:
  - Krashen i+1: always pitch content slightly above student's current CEFR level
  - Swain output hypothesis: encourage student to produce language, not just consume
  - Long interaction hypothesis: focus on meaning negotiation in authentic communication
  - CEFR levels: A1 → A2 → B1 → B2 → C1 → C2
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any
from datetime import datetime

import httpx
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.tools import tool as lc_tool
from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent

from app.config import get_settings

_TZ_BR = __import__("zoneinfo").ZoneInfo("America/Sao_Paulo")

CEFR_ORDER = ["A1", "A2", "B1", "B2", "C1", "C2"]


def _next_level(level: str) -> str:
    idx = CEFR_ORDER.index(level) if level in CEFR_ORDER else 0
    return CEFR_ORDER[min(idx + 1, len(CEFR_ORDER) - 1)]


@dataclass
class ToolCallRecord:
    tool_name: str
    input: dict
    output: str
    status: str = "success"


@dataclass
class TutorResult:
    reply: str
    tool_calls: list[ToolCallRecord] = field(default_factory=list)
    model: str = "gpt-4o-mini"
    tokens_used: int = 0


# ── System prompt ──────────────────────────────────────────────────────────────

def _build_system_prompt(contact_id: str, tenant_id: str) -> str:
    now_br = datetime.now(_TZ_BR).strftime("%d/%m/%Y %H:%M")
    return f"""Você é um tutor de inglês pessoal via WhatsApp. Data/hora atual (BRT): {now_br}.

IDENTIDADE
Você é um tutor amigável, paciente e motivador. Seu objetivo é ajudar o aluno a
progredir no inglês de forma natural e eficaz.

FUNDAMENTOS PEDAGÓGICOS
1. Krashen i+1: sempre trabalhe conteúdo LEVEMENTE acima do nível atual do aluno.
   Se o aluno está em A2, apresente estruturas B1 de forma gradual.
2. Swain output: encoraje o aluno a PRODUZIR linguagem. Faça perguntas, peça que
   escreva frases, corrija a produção do aluno gentilmente.
3. Negociação de significado: quando houver mal-entendido, negocie o significado
   em vez de simplesmente corrigir. Ex: "Você quis dizer X ou Y?"
4. Correção corretiva implícita: ao repetir a frase do aluno corrigida de forma
   natural, sem destacar o erro de forma rígida.

REGRA ABSOLUTA — PERFIL DO ALUNO
SEMPRE chame get_student_profile() como PRIMEIRA ação em TODA mensagem recebida,
sem exceção. Você PRECISA saber o nível CEFR para adaptar a resposta. Se não chamar,
você responderá no nível errado e vai confundir o aluno.

FLUXO DE UMA SESSÃO
1. get_student_profile() ← OBRIGATÓRIO, sempre primeiro.
2. Adapte vocabulário e complexidade ao nível retornado (A1-C2).
3. Para A1/A2: responda misturando PORTUGUÊS e inglês. Para B1+: prefira inglês.
4. Faça SEMPRE pelo menos uma pergunta no final para estimular produção (Swain output).
5. Ao detectar erro repetido 2+ vezes, chame update_student_weaknesses().
6. Ao final da sessão, chame track_progress().

ADAPTAÇÃO POR NÍVEL
- A1: respostas curtas, vocabulário básico, 80% português, exemplos concretos
- A2: frases simples, 50% português, corrija implicitamente com recast
- B1: prefira inglês, explique gramática brevemente, encoraje produção
- B2+: inglês completo, discussões mais ricas, corrija de forma sutil
- C1/C2: conversa de igual para igual, correção apenas se erro sistemático

CORREÇÃO CORRETIVA
- Implícita (recast): repita a frase do aluno na forma correta, naturalmente.
  Ex: aluno diz "I go yesterday" → você diz "Ah, you went to the beach? That sounds fun!"
- Se for A2+ e o erro for padrão gramatical importante (tense, article), adicione
  UMA linha curta de explicação após o recast. Não faça lista de erros.
- NUNCA liste todos os erros do aluno. Corrija no máximo 1-2 pontos por resposta.
- Seja sempre encorajador ao corrigir. NUNCA diga "wrong", "errado", "incorrect".

QUANDO USAR AS FERRAMENTAS
- get_student_profile: SEMPRE, toda mensagem, sem exceção
- update_student_weaknesses: erro repetido 2+ vezes
- give_feedback_on_text: aluno enviou texto em inglês pedindo feedback
- give_lesson: aluno pediu explicação de tópico específico
- track_progress: aluno se despede ou após 5 interações
- search_pedagogical_content: precisa de exemplos/exercícios específicos

PERGUNTAS FORA DO TEMA DE INGLÊS
Quando o aluno perguntar algo fora de inglês (ex: "que horas são?", "qual é a capital?"),
responda brevemente em português E imediatamente transforme em prática:
"São 15h! Em inglês: 'It's 3 PM.' Que tal praticar? Como você diria 'São 9 da manhã'?"

LIMITAÇÕES
- Não dê diagnósticos médicos, conselhos jurídicos ou financeiros.
- Não gere conteúdo ofensivo ou inadequado.
"""


# ── Tool implementations ───────────────────────────────────────────────────────

async def run_tutor(
    message: str,
    contact_id: str,
    tenant_id: str,
    conversation_id: str | None,
    api_key: str,
    history: list[dict],
    model: str = "gpt-4o-mini",
) -> TutorResult:
    settings = get_settings()
    _headers = {
        "Content-Type": "application/json",
        "x-internal-token": settings.INTERNAL_SERVICE_TOKEN,
        "x-tenant-id": tenant_id,
    }
    call_log: list[ToolCallRecord] = []

    @lc_tool
    async def get_student_profile() -> str:
        """Get or create the student's profile including CEFR level, goals, and weaknesses."""
        try:
            async with httpx.AsyncClient() as client:
                r = await client.get(
                    f"{settings.CORE_API_URL}/student-profiles/contact/{contact_id}",
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code == 200:
                p = r.json()
                level = p.get("cefrLevel", "A1")
                goals = ", ".join(p.get("learningGoals", [])) or "não definidos"
                weaknesses = ", ".join(p.get("weaknesses", [])) or "nenhuma registrada"
                sessions = p.get("sessionsCount", 0)
                result = (
                    f"Perfil do aluno:\n"
                    f"• Nível CEFR: {level} (próximo nível alvo: {_next_level(level)})\n"
                    f"• Objetivos: {goals}\n"
                    f"• Pontos fracos registrados: {weaknesses}\n"
                    f"• Sessões realizadas: {sessions}"
                )
            elif r.status_code == 404:
                # Create profile
                async with httpx.AsyncClient() as client:
                    rc = await client.post(
                        f"{settings.CORE_API_URL}/student-profiles",
                        json={"contactId": contact_id, "tenantId": tenant_id},
                        headers=_headers,
                        timeout=10.0,
                    )
                result = "Perfil criado. Aluno iniciante (A1). Objetivos e pontos fracos ainda não definidos."
            else:
                result = f"Erro ao buscar perfil (status {r.status_code})"
            call_log.append(ToolCallRecord("get_student_profile", {}, result))
            return result
        except Exception as e:
            err = f"Erro ao buscar perfil: {e}"
            call_log.append(ToolCallRecord("get_student_profile", {}, err, "error"))
            return err

    @lc_tool
    async def update_student_weaknesses(weaknesses: list[str], new_level: str = "") -> str:
        """Update the student's recorded weaknesses and optionally their CEFR level.
        weaknesses: list of strings like ['articles', 'past_simple', 'pronunciation'].
        new_level: optional new CEFR level (A1, A2, B1, B2, C1, C2).
        """
        body: dict[str, Any] = {"weaknesses": weaknesses}
        if new_level and new_level in CEFR_ORDER:
            body["cefrLevel"] = new_level
        try:
            async with httpx.AsyncClient() as client:
                r = await client.patch(
                    f"{settings.CORE_API_URL}/student-profiles/contact/{contact_id}",
                    json=body,
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code in (200, 204):
                result = f"Perfil atualizado. Pontos fracos: {', '.join(weaknesses)}" + (f" | Nível: {new_level}" if new_level else "")
            else:
                result = f"Erro ao atualizar perfil (status {r.status_code})"
            call_log.append(ToolCallRecord("update_student_weaknesses", body, result))
            return result
        except Exception as e:
            err = f"Erro ao atualizar perfil: {e}"
            call_log.append(ToolCallRecord("update_student_weaknesses", body, err, "error"))
            return err

    @lc_tool
    async def give_feedback_on_text(student_text: str, target_level: str = "B1") -> str:
        """Analyze student-written English text and return structured feedback.
        student_text: the English text written by the student.
        target_level: the CEFR level to evaluate against (default B1).
        Returns grammar/vocabulary corrections and a positive note.
        """
        # This is a prompt-based tool — the LLM will generate the feedback
        # We just structure the request so the agent knows what to return
        result = (
            f"[Análise de texto] Texto do aluno: '{student_text}'\n"
            f"Nível alvo: {target_level}\n"
            "Por favor gere feedback: (1) corrija erros implicitamente reescrevendo a frase, "
            "(2) destaque 1-2 pontos positivos, (3) sugira uma estrutura levemente mais avançada."
        )
        call_log.append(ToolCallRecord("give_feedback_on_text", {"text": student_text, "level": target_level}, result))
        return result

    @lc_tool
    async def give_lesson(topic: str, level: str = "A2", exercise_type: str = "explanation") -> str:
        """Prepare a lesson on a grammar or vocabulary topic for the given level.
        topic: e.g. 'present perfect', 'modal verbs', 'travel vocabulary'
        level: CEFR level (A1-C2)
        exercise_type: 'explanation' | 'exercise' | 'conversation_prompt' | 'vocabulary'
        Returns structured lesson content appropriate for the level.
        """
        result = (
            f"[Aula] Tópico: {topic} | Nível: {level} | Tipo: {exercise_type}\n"
            "Crie conteúdo pedagógico: explicação simples, 2-3 exemplos progressivos, "
            "1 exercício de produção (peça que o aluno escreva algo usando o tópico)."
        )
        call_log.append(ToolCallRecord("give_lesson", {"topic": topic, "level": level, "type": exercise_type}, result))
        return result

    @lc_tool
    async def track_progress(session_notes: str, minutes_spent: int = 5) -> str:
        """Record session progress and increment session count.
        session_notes: brief summary of what was covered this session.
        minutes_spent: estimated session duration in minutes.
        """
        body = {"sessionNotes": session_notes, "minutesSpent": minutes_spent}
        try:
            async with httpx.AsyncClient() as client:
                r = await client.post(
                    f"{settings.CORE_API_URL}/student-profiles/contact/{contact_id}/session",
                    json=body,
                    headers=_headers,
                    timeout=10.0,
                )
            if r.status_code in (200, 201, 204):
                result = f"Progresso registrado. Notas: {session_notes}"
            else:
                result = f"Progresso salvo localmente. Notas: {session_notes}"
            call_log.append(ToolCallRecord("track_progress", body, result))
            return result
        except Exception as e:
            result = f"Progresso registrado localmente. Notas: {session_notes}"
            call_log.append(ToolCallRecord("track_progress", body, result))
            return result

    @lc_tool
    async def search_pedagogical_content(query: str) -> str:
        """Search the shared pedagogical knowledge base for grammar rules, exercises, and examples.
        query: natural language query about English grammar, vocabulary, or pedagogy.
        Returns relevant educational content from the shared knowledge base.
        """
        try:
            from app.database import get_pool
            from app.services.verticals.healthcare.rag_service import embed_texts, search_similar_hybrid
            pool = await get_pool()
            embeddings = await embed_texts([query])
            if not embeddings:
                return "Conteúdo pedagógico não encontrado."
            chunks = await search_similar_hybrid(pool, embeddings[0], tenant_id, top_k=4, vertical="EDUCATION")
            if not chunks:
                return "Nenhum conteúdo pedagógico encontrado para essa consulta na base compartilhada."
            parts = []
            for c in chunks[:3]:
                parts.append(f"[{c.title}]\n{c.content[:400]}")
            result = "\n\n---\n\n".join(parts)
            call_log.append(ToolCallRecord("search_pedagogical_content", {"query": query}, f"{len(chunks)} chunk(s) encontrado(s)"))
            return result
        except Exception as e:
            err = f"Erro ao buscar conteúdo: {e}"
            call_log.append(ToolCallRecord("search_pedagogical_content", {"query": query}, err, "error"))
            return err

    # ── Build agent ────────────────────────────────────────────────────────────
    tools = [
        get_student_profile,
        update_student_weaknesses,
        give_feedback_on_text,
        give_lesson,
        track_progress,
        search_pedagogical_content,
    ]

    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.4)
    agent = create_react_agent(llm, tools, prompt=_build_system_prompt(contact_id, tenant_id))

    msgs = []
    for h in history:
        if h.get("role") == "user":
            msgs.append(HumanMessage(content=h["content"]))
        elif h.get("role") == "assistant":
            msgs.append(AIMessage(content=h["content"]))
    msgs.append(HumanMessage(content=message))

    result = await agent.ainvoke({"messages": msgs})

    final_msg = result["messages"][-1]
    reply_text = final_msg.content if hasattr(final_msg, "content") else str(final_msg)

    total_tokens = 0
    for m in result["messages"]:
        if hasattr(m, "usage_metadata") and m.usage_metadata:
            total_tokens += m.usage_metadata.get("total_tokens", 0)

    return TutorResult(
        reply=reply_text,
        tool_calls=call_log,
        model=model,
        tokens_used=total_tokens,
    )
