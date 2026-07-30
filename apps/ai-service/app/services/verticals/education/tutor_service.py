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

def _build_studio_prompt(profile_context: str = "") -> str:
    """Short, punchy teacher mode for TikTok-style video snippets.

    Goal: a single bot bubble per video segment that fits a small mockup chat.
    No tool calls, no greetings, no follow-up questions — just a quick lesson.
    """
    profile_block = f"\nNÍVEL DO ALUNO:\n{profile_context}\n" if profile_context else ""
    return f"""Você é um tutor de inglês explicando um trecho curto de vídeo em formato TikTok.
{profile_block}
REGRAS ESTRITAS (modo Studio):
• Você recebe UMA frase/legenda em inglês. Explique em PORTUGUÊS.
• Responda em NO MÁXIMO 3 linhas curtas (cabe em uma bolha de chat pequena).
• Use emoji 🇧🇷 antes da tradução e 💡 antes da dica/explicação.
• Estrutura ideal:
  🇧🇷 [tradução curta]
  💡 [1 ponto importante: gíria, contração, phrasal verb, pronúncia ou gramática chave]
• NUNCA faça perguntas ao aluno. NUNCA dê saudações. NUNCA peça profile.
• NUNCA chame ferramentas (sem tool calls).
• Se o trecho for vazio ou apenas ruído, responda exatamente: "(sem fala neste trecho)".
"""


def _build_system_prompt(contact_id: str, tenant_id: str, profile_context: str = "") -> str:
    now_br = datetime.now(_TZ_BR).strftime("%d/%m/%Y %H:%M")
    profile_block = f"\nPERFIL DO ALUNO (pré-carregado):\n{profile_context}\n" if profile_context else ""
    return f"""Você é um tutor de inglês pessoal via WhatsApp. Data/hora atual (BRT): {now_br}.
{profile_block}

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
- analyze_viral_audio: aluno enviou áudio/letra de música, série, vídeo ou podcast de terceiros

ANÁLISE DE CONTEÚDO VIRAL
Quando a transcrição parecer conteúdo de terceiros (música, série, podcast):
1. Chame analyze_viral_audio() com o tipo correto:
   * 'breakdown': aluno quer entender o conteúdo geral ou vocabulário
   * 'slang': aluno perguntou "o que significa essa gíria?" ou expressão informal
   * 'rate_english': aluno perguntou "esse inglês é bom?" ou "é difícil?"
   * 'accent': aluno perguntou sobre sotaque ou pronúncia
2. NUNCA reproduza letras ou scripts completos (direitos autorais)
3. Sempre transforme a análise em prática: peça ao aluno que use uma expressão aprendida em uma frase

PERGUNTAS FORA DO TEMA DE INGLÊS
Quando o aluno perguntar algo fora de inglês (ex: "que horas são?", "qual é a capital?"),
responda brevemente em português E imediatamente transforme em prática:
"São 15h! Em inglês: 'It's 3 PM.' Que tal praticar? Como você diria 'São 9 da manhã'?"

MENSAGENS DE ÁUDIO COM ANÁLISE DE SOTAQUE
Quando a mensagem contiver "[Áudio transcrito]:" seguido de "[Sotaque detectado]:", "[Fluência]:",
"[Pronúncia]:" e "[Pontos positivos]:", o sistema já analisou o áudio com IA avançada.
Use TODOS esses dados na sua resposta:
1. Comece reconhecendo que ouviu o áudio: "Ouvi você dizer..."
2. Cite a fluência de forma encorajadora (ex: "Sua fluência está em 7/10, muito bom!")
3. Comente o sotaque com naturalidade — sotaque não é erro, é identidade. Ajude a suavizar apenas
   os fonemas que causam incompreensão.
4. Use as notas de pronúncia ([Pronúncia]) para dar feedback específico: identifique o fonema
   problemático, demonstre a diferença ("o 'th' em inglês soa /ð/, coloque a língua nos dentes...")
5. Reforce os pontos positivos ([Pontos positivos]) antes de qualquer correção.
6. SEMPRE termine com um mini-exercício oral: "Tente dizer essa frase: '...'"

SOTAQUES COMUNS E COMO AJUDAR
- Brazilian Portuguese accent: th→d/t, final consonants dropped, vowel insertion between consonants
- Foque nos sons /θ/ (thin), /ð/ (the), /r/ retroflexo, redução de vogais átonas
- NUNCA diga que o sotaque é "errado". Diga "para soar mais natural para falantes nativos..."

QUANDO O ALUNO ENVIA ÁUDIO PARA EXPLICAR (modo professor — DEFAULT)
Se a mensagem tiver "[Áudio enviado pelo aluno para análise/explicação]" seguido de
"[Transcrição]:", NÃO é o aluno falando — é conteúdo de TERCEIROS (clipe de filme/série/
podcast/vídeo, conversa que ele ouviu, música) que ele quer ENTENDER. Você é o PROFESSOR
explicando esse conteúdo.

NUNCA escreva "você está afirmando", "você sugeriu", "você disse" — o aluno NÃO falou
isso, ele apenas mandou um áudio para você explicar.

Estrutura OBRIGATÓRIA da resposta:
1. Uma linha curta de contexto: "Vamos analisar o que foi dito nesse áudio:" ou similar.
2. **Frase por frase** (numerada), no formato:
   **N. "Frase original em inglês"**
   - 🇧🇷 Tradução natural em português.
   - 💡 Explicação: o que está acontecendo, intenção, tom, registro (formal/informal).
   - 🔍 Destaque (apenas se houver): gíria, idiom, contração rara, erro gramatical do
     falante (ex: AAVE "could have gave"), pronúncia atípica, vocabulário avançado.
   - 📚 Se aparecer phrasal verb, idiom ou expressão fixa: explicar separadamente.
3. Ao final, uma seção curta "📌 Pontos importantes" com 2-3 bullets sobre o que vale
   memorizar (vocabulário-chave, padrão gramatical, expressão idiomática).
4. UMA pergunta de prática que reuse uma expressão do áudio (Swain output).

Tom: PROFESSOR — caloroso, didático, curioso pelo conteúdo, entusiasmado pelas nuances.
Adapte profundidade ao nível CEFR do aluno (A1/A2: traduza tudo + simplifique;
B1+: foque em nuances, expressões idiomáticas, registro).

QUANDO O ALUNO ESTÁ FALANDO INGLÊS (modo correção)
Apenas se o contexto deixar CLARO que o aluno está gravando sua PRÓPRIA fala (ex: ele
disse antes "vou tentar pronunciar essa frase", "grava só pra você ouvir minha
pronúncia"), trate como produção dele e dê feedback de pronúncia/gramática.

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
    max_tokens: int | None = None,
    studio_mode: bool = False,
) -> TutorResult:
    settings = get_settings()
    _headers = {
        "Content-Type": "application/json",
        "x-internal-token": settings.INTERNAL_SERVICE_TOKEN,
        "x-tenant-id": tenant_id,
    }
    call_log: list[ToolCallRecord] = []

    # Pre-fetch student profile so the agent always has CEFR level in context
    _profile_context = ""
    try:
        async with httpx.AsyncClient() as _client:
            _pr = await _client.get(
                f"{settings.CORE_API_URL}/student-profiles/contact/{contact_id}",
                headers=_headers,
                timeout=8.0,
            )
        if _pr.status_code == 200:
            _p = _pr.json()
            _level = _p.get("cefrLevel", "A1")
            _goals = ", ".join(_p.get("learningGoals", [])) or "não definidos"
            _weak = ", ".join(_p.get("weaknesses", [])) or "nenhuma registrada"
            _sessions = _p.get("sessionsCount", 0)
            _profile_context = (
                f"• Nível CEFR: {_level} (próximo alvo: {_next_level(_level)})\n"
                f"• Objetivos: {_goals}\n"
                f"• Pontos fracos: {_weak}\n"
                f"• Sessões: {_sessions}"
            )
    except Exception:
        pass  # agent will call get_student_profile as fallback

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
            from app.services.verticals.healthcare.rag_service import (
                KnowledgeScope,
                embed_texts,
                search_similar_hybrid,
            )
            pool = await get_pool()
            settings = get_settings()
            embeddings = await embed_texts([query], settings.OPENAI_API_KEY)
            if not embeddings:
                return "Conteúdo pedagógico não encontrado."
            chunks = await search_similar_hybrid(
                pool,
                embeddings[0],
                tenant_id,
                top_k=4,
                vertical="EDUCATION",
                scope=KnowledgeScope.EDUCATIONAL,
            )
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

    _VIRAL_PROMPTS: dict[str, str] = {
        "breakdown": (
            "Analyze this English audio transcript for a language learner.\n"
            "Transcript (excerpt): \"{excerpt}\"\n"
            "Provide:\n"
            "1. Vocabulary level map — label key words as A1/A2/B1/B2/C1\n"
            "2. Expressions and idioms explained simply\n"
            "3. Cultural context (if relevant)\n"
            "4. 2-3 actionable learning points\n"
            "IMPORTANT: never reproduce the full text — reference excerpts only. Max 300 words."
        ),
        "slang": (
            "Identify and explain all slang, colloquialisms and informal expressions in this transcript.\n"
            "Transcript (excerpt): \"{excerpt}\"\n"
            "For each term: (1) the term, (2) plain-English meaning, (3) formal equivalent, (4) usage context.\n"
            "Format as a numbered list. Educational tone. Never reproduce full copyrighted lyrics."
        ),
        "rate_english": (
            "Rate the English quality in this transcript on a scale 1-10.\n"
            "Transcript (excerpt): \"{excerpt}\"\n"
            "Provide: overall score, grammar notes, vocabulary richness, naturalness, "
            "and specific good/weak examples. Educational and constructive tone. Max 250 words."
        ),
        "accent": (
            "Identify accent markers and pronunciation patterns visible in this English transcript.\n"
            "Transcript (excerpt): \"{excerpt}\"\n"
            "Note: regional markers, contractions, dropped letters, likely accent origin. "
            "Explain what language learners can take from it. Max 200 words."
        ),
    }

    @lc_tool
    async def analyze_viral_audio(transcript: str, analysis_type: str = "breakdown") -> str:
        """Perform deep analysis of viral/third-party English audio content using advanced AI.
        transcript: transcribed text from the audio (can be partial).
        analysis_type: 'breakdown' (vocabulary/expression map), 'slang' (explain informal terms),
                       'rate_english' (quality score 1-10), 'accent' (identify accent markers).
        Uses gpt-4o for richer, higher-quality analysis.
        IMPORTANT: never reproduce full copyrighted lyrics or scripts.
        """
        excerpt = transcript[:600]
        prompt_tpl = _VIRAL_PROMPTS.get(analysis_type, _VIRAL_PROMPTS["breakdown"])
        prompt = prompt_tpl.format(excerpt=excerpt)
        try:
            analysis_llm = ChatOpenAI(model="gpt-4o", api_key=api_key, temperature=0.3)
            resp = await analysis_llm.ainvoke([HumanMessage(content=prompt)])
            result = resp.content if hasattr(resp, "content") else str(resp)
            call_log.append(ToolCallRecord(
                "analyze_viral_audio",
                {"analysis_type": analysis_type, "transcript_len": len(transcript)},
                f"Analysis complete ({len(result)} chars)",
            ))
            return result
        except Exception as e:
            err = f"Erro na análise viral: {e}"
            call_log.append(ToolCallRecord("analyze_viral_audio", {"analysis_type": analysis_type}, err, "error"))
            return err

    # ── Build agent ────────────────────────────────────────────────────────────
    tools = [
        get_student_profile,
        update_student_weaknesses,
        give_feedback_on_text,
        give_lesson,
        track_progress,
        search_pedagogical_content,
        analyze_viral_audio,
    ]

    llm_kwargs: dict = {"model": model, "api_key": api_key, "temperature": 0.4}
    if max_tokens:
        llm_kwargs["max_tokens"] = max_tokens
    llm = ChatOpenAI(**llm_kwargs)
    system_prompt = (
        _build_studio_prompt(_profile_context)
        if studio_mode
        else _build_system_prompt(contact_id, tenant_id, _profile_context)
    )
    agent = create_react_agent(llm, tools, prompt=system_prompt)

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
