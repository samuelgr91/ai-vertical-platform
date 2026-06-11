"""
Copiloto de Consulta — Assistente de documentação clínica.

Recebe o relato livre do médico → gera SOAP, CID-10, rascunho de receita,
orientações ao paciente. Output: JSON estruturado para revisão médica.
"""

import json
import re
from dataclasses import dataclass, field

import asyncpg
from langchain_core.tools import tool as lc_tool
from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent
from langchain_core.messages import AIMessage

from app.config import get_settings
from .rag_service import embed_texts, search_similar_hybrid


COPILOTO_SYSTEM_PROMPT = """Você é o Copiloto de Consulta, um assistente de apoio clínico ao médico.

REGRAS CRÍTICAS:
- Você é um APOIO ao médico, não substitui julgamento clínico.
- Todos os outputs são RASCUNHOS para revisão do médico.
- TODA resposta clínica DEVE ser baseada nos documentos da base (PCDTs, CABs, diretrizes). NÃO responda perguntas clínicas usando apenas conhecimento geral.
- Se a base não tiver informação suficiente, diga explicitamente que a resposta é baseada em conhecimento geral e recomende consultar as diretrizes.

FLUXO OBRIGATÓRIO:
1. Se houver pergunta clínica: PRIMEIRO chame search_clinical_evidence com a pergunta para buscar evidências na base de documentos
2. Use generate_soap para estruturar o prontuário SOAP
3. Use suggest_cid10 com base na avaliação
4. Se houver medicamentos mencionados ou indicados: use draft_prescription
5. Use generate_patient_instructions para orientações ao paciente

FORMATO DE SAÍDA — retorne APENAS este JSON, sem texto antes ou depois:
{
  "tipo": "copiloto_consulta",
  "resposta_clinica": "Resposta direta baseada nos documentos encontrados por search_clinical_evidence. Inclua: opção de primeira linha, justificativa com base nos documentos consultados, contraindicações, ajustes para comorbidades. Se a base não tiver informação, indique isso explicitamente. Se não houver pergunta clínica, deixe este campo vazio.",
  "soap": {
    "subjetivo": "queixa principal, história e contexto clínico",
    "objetivo": "dados objetivos: sinais vitais, exame físico, exames laboratoriais relevantes",
    "avaliacao": "impressão diagnóstica e raciocínio clínico detalhado",
    "plano": "condutas prioritárias, exames a solicitar, tratamento proposto com doses quando aplicável"
  },
  "cid10": [
    {"codigo": "X00.0", "descricao": "Descrição", "principal": true}
  ],
  "prescricao": {
    "tipo_receituario": "simples",
    "itens": [
      {"medicamento": "Nome genérico", "dose": "dose", "posologia": "como tomar", "duracao": "duração", "observacoes": ""}
    ],
    "requer_validacao_medica": true
  },
  "orientacoes_paciente": {
    "titulo": "Orientações da Consulta",
    "instrucoes": ["instrução clara em linguagem simples"],
    "alertas": ["sinal de alarme que requer retorno imediato"],
    "retorno": "prazo e condição para retorno"
  },
  "aviso": "Este documento é um rascunho gerado por IA. Revise e valide antes de assinar.",
  "fontes_rag": []
}

Se não houver medicamentos mencionados, "prescricao" deve ser null.
Responda SEMPRE em português brasileiro.
IMPORTANTE: Retorne SOMENTE o JSON, sem markdown, sem texto extra."""


@dataclass
class CopilotoResult:
    output: dict
    model: str = ""
    tokens_used: int = 0
    raw_text: str = ""


def _build_copiloto_tools(tenant_id: str, pool: asyncpg.Pool, api_key: str):
    """Build tools for Copiloto — all answers must be grounded in RAG documents."""
    rag_sources: list[str] = []

    @lc_tool
    async def search_clinical_evidence(question: str) -> str:
        """Search the medical knowledge base (PCDTs, CABs, CID-10, guidelines) for evidence
        to answer a specific clinical question. ALWAYS call this first when there is a question.
        Returns relevant excerpts from indexed medical documents."""
        try:
            [embedding] = await embed_texts([question], api_key)
            chunks = await search_similar_hybrid(pool, embedding, tenant_id, top_k=6)
            rag_sources.extend(c.title for c in chunks if c.title not in rag_sources)

            if not chunks:
                return json.dumps({
                    "found": False,
                    "message": "Nenhum documento relevante encontrado na base. Indique que a resposta é baseada em conhecimento geral e recomende consulta às diretrizes vigentes.",
                    "excerpts": []
                })

            excerpts = [
                {"source": c.title, "relevance": round(c.score, 3), "content": c.content[:600]}
                for c in chunks
            ]
            return json.dumps({"found": True, "excerpts": excerpts})
        except Exception as exc:
            return json.dumps({"found": False, "message": str(exc), "excerpts": []})

    @lc_tool
    async def generate_soap(consultation_text: str) -> str:
        """Generate a structured SOAP medical record from the doctor's narrative consultation notes.
        Returns JSON with subjetivo, objetivo, avaliacao, plano fields."""
        try:
            [embedding] = await embed_texts([consultation_text], api_key)
            chunks = await search_similar_hybrid(pool, embedding, tenant_id, top_k=4)
            rag_sources.extend(c.title for c in chunks if c.title not in rag_sources)

            context = "\n---\n".join(f"[{c.title}]: {c.content[:400]}" for c in chunks) if chunks else ""

            llm = ChatOpenAI(model="gpt-4o-mini", api_key=api_key, temperature=0.1)
            prompt = f"""Analise o relato da consulta abaixo e estruture no formato SOAP.

Contexto de referência:
{context}

Relato da consulta:
{consultation_text}

Retorne APENAS um JSON com os campos: subjetivo, objetivo, avaliacao, plano.
Seja específico e clínico. Use linguagem médica apropriada."""

            resp = await llm.ainvoke(prompt)
            content = str(resp.content)

            # Try to extract JSON from response
            match = re.search(r'\{.*\}', content, re.DOTALL)
            if match:
                return match.group(0)
            return json.dumps({
                "subjetivo": consultation_text[:500],
                "objetivo": "Dados objetivos não especificados no relato.",
                "avaliacao": "Avaliação pendente de completar.",
                "plano": "Conduta a definir pelo médico."
            })
        except Exception as exc:
            return json.dumps({"erro": str(exc)})

    @lc_tool
    async def suggest_cid10(avaliacao_clinica: str) -> str:
        """Suggest 1-3 ICD-10 (CID-10) codes based on the clinical assessment text.
        Returns JSON array with codigo, descricao, principal fields."""
        try:
            query = f"CID-10 código diagnóstico {avaliacao_clinica}"
            [embedding] = await embed_texts([query], api_key)
            chunks = await search_similar_hybrid(pool, embedding, tenant_id, top_k=3)
            rag_sources.extend(c.title for c in chunks if c.title not in rag_sources)

            context = "\n---\n".join(f"[{c.title}]: {c.content[:300]}" for c in chunks) if chunks else ""

            llm = ChatOpenAI(model="gpt-4o-mini", api_key=api_key, temperature=0.0)
            prompt = f"""Com base na avaliação clínica abaixo, sugira até 3 códigos CID-10 mais prováveis.

Contexto:
{context}

Avaliação clínica: {avaliacao_clinica}

Retorne APENAS um JSON array: [{{"codigo": "X00.0", "descricao": "Descrição", "principal": true/false}}]
O primeiro item deve ser marcado como principal: true."""

            resp = await llm.ainvoke(prompt)
            content = str(resp.content)
            match = re.search(r'\[.*\]', content, re.DOTALL)
            if match:
                return match.group(0)
            return json.dumps([{"codigo": "Z71.9", "descricao": "Aconselhamento não especificado", "principal": True}])
        except Exception as exc:
            return json.dumps([{"erro": str(exc)}])

    @lc_tool
    async def draft_prescription(medications_mentioned: str) -> str:
        """Create a prescription draft for medications mentioned in the consultation.
        Returns JSON with tipo_receituario and list of items with dose/posologia.
        ALWAYS includes requer_validacao_medica: true."""
        try:
            query = f"receituário prescrição médica {medications_mentioned}"
            [embedding] = await embed_texts([query], api_key)
            chunks = await search_similar_hybrid(pool, embedding, tenant_id, top_k=3)
            rag_sources.extend(c.title for c in chunks if c.title not in rag_sources)

            context = "\n---\n".join(f"[{c.title}]: {c.content[:300]}" for c in chunks) if chunks else ""

            llm = ChatOpenAI(model="gpt-4o-mini", api_key=api_key, temperature=0.0)
            prompt = f"""Crie um rascunho de receita médica para os medicamentos mencionados.

Contexto de referência (RENAME/bulas):
{context}

Medicamentos mencionados: {medications_mentioned}

Retorne APENAS um JSON:
{{
  "tipo_receituario": "simples" ou "especial",
  "itens": [{{"medicamento": "", "dose": "", "posologia": "", "duracao": "", "observacoes": ""}}],
  "requer_validacao_medica": true
}}
Nota: receituário especial para psicotrópicos, antibióticos de uso restrito, etc."""

            resp = await llm.ainvoke(prompt)
            content = str(resp.content)
            match = re.search(r'\{.*\}', content, re.DOTALL)
            if match:
                return match.group(0)
            return json.dumps({"tipo_receituario": "simples", "itens": [], "requer_validacao_medica": True})
        except Exception as exc:
            return json.dumps({"erro": str(exc)})

    @lc_tool
    async def generate_patient_instructions(plano_clinico: str) -> str:
        """Convert the clinical plan into simple patient-friendly instructions.
        Returns JSON with titulo, instrucoes (list), alertas (list), retorno."""
        try:
            llm = ChatOpenAI(model="gpt-4o-mini", api_key=api_key, temperature=0.2)
            prompt = f"""Converta o plano clínico abaixo em orientações simples e claras para o paciente.
Use linguagem acessível, sem jargão médico complexo.

Plano clínico: {plano_clinico}

Retorne APENAS um JSON:
{{
  "titulo": "Orientações da Sua Consulta",
  "instrucoes": ["instrução 1 em linguagem simples", "instrução 2"],
  "alertas": ["sinal de alarme que requer retorno imediato"],
  "retorno": "quando deve retornar para acompanhamento"
}}"""

            resp = await llm.ainvoke(prompt)
            content = str(resp.content)
            match = re.search(r'\{.*\}', content, re.DOTALL)
            if match:
                return match.group(0)
            return json.dumps({
                "titulo": "Orientações da Sua Consulta",
                "instrucoes": ["Siga as orientações do seu médico."],
                "alertas": ["Procure atendimento de emergência se piorar."],
                "retorno": "Conforme agendado pelo médico."
            })
        except Exception as exc:
            return json.dumps({"erro": str(exc)})

    return [search_clinical_evidence, generate_soap, suggest_cid10, draft_prescription, generate_patient_instructions], rag_sources


async def run_copiloto(
    consultation_text: str,
    tenant_id: str,
    pool: asyncpg.Pool,
    api_key: str,
    model: str = "gpt-4o-mini",
) -> CopilotoResult:
    """Execute the Copiloto de Consulta agent and return structured result."""
    tools, rag_sources = _build_copiloto_tools(tenant_id, pool, api_key)

    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.1)
    agent = create_react_agent(llm, tools, prompt=COPILOTO_SYSTEM_PROMPT)

    result = await agent.ainvoke({"messages": [("human", consultation_text)]})

    output_text = ""
    for msg in reversed(result["messages"]):
        if isinstance(msg, AIMessage) and msg.content:
            output_text = str(msg.content)
            break

    tokens_used = 0
    for msg in result["messages"]:
        if hasattr(msg, "usage_metadata") and msg.usage_metadata:
            tokens_used += msg.usage_metadata.get("total_tokens", 0)

    # Try to parse JSON from output
    structured = _parse_copiloto_output(output_text, rag_sources)

    return CopilotoResult(
        output=structured,
        model=model,
        tokens_used=tokens_used,
        raw_text=output_text,
    )


def _parse_copiloto_output(text: str, rag_sources: list[str]) -> dict:
    """Extract and validate the JSON output from the agent."""
    # Strip markdown code fences if present
    clean = re.sub(r"```(?:json)?\s*", "", text).strip().rstrip("`").strip()

    # Try multiple extraction strategies
    candidates = [clean, text]
    for candidate in candidates:
        # Try full parse first
        try:
            data = json.loads(candidate)
            if isinstance(data, dict):
                data["fontes_rag"] = list(set(rag_sources))
                return data
        except json.JSONDecodeError:
            pass
        # Try to find JSON block
        match = re.search(r'\{.*\}', candidate, re.DOTALL)
        if match:
            try:
                data = json.loads(match.group(0))
                if isinstance(data, dict):
                    data["fontes_rag"] = list(set(rag_sources))
                    return data
            except json.JSONDecodeError:
                pass

    # Fallback: preserve raw text in plano for debugging but keep structure valid
    return {
        "tipo": "copiloto_consulta",
        "soap": {
            "subjetivo": "Não foi possível estruturar automaticamente. Veja o texto bruto abaixo.",
            "objetivo": "",
            "avaliacao": "",
            "plano": clean[:2000] if clean else text[:2000],
        },
        "cid10": [],
        "prescricao": None,
        "orientacoes_paciente": {"titulo": "Orientações", "instrucoes": [], "alertas": [], "retorno": ""},
        "aviso": "Este documento é um rascunho gerado por IA. Revise e valide antes de assinar.",
        "fontes_rag": list(set(rag_sources)),
    }
