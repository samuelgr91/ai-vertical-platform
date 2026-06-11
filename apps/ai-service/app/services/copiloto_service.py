"""
Copiloto de Consulta — pipeline RAG-first.

ARQUITETURA:
  1. Recuperar chunks relevantes da base (PCDTs, CABs, CID-10, RENAME, etc.)
  2. Passar os chunks como contexto para o LLM
  3. LLM formata/estrutura APENAS o que está nos documentos
  4. Se a base não tiver a informação, diz explicitamente

O LLM nunca responde com conhecimento geral — apenas organiza o que foi encontrado.
"""

import asyncio
import json
import re
from dataclasses import dataclass

import asyncpg
from langchain_openai import ChatOpenAI

from .rag_service import embed_texts, search_similar_hybrid, ChunkResult


# ── RAG retrieval ─────────────────────────────────────────────────────────────

async def _retrieve(
    queries: list[str],
    pool: asyncpg.Pool,
    tenant_id: str,
    api_key: str,
    top_k: int = 5,
) -> list[ChunkResult]:
    """Multi-query RAG retrieval — merges and deduplicates results by score."""
    embeddings = await embed_texts(queries, api_key)
    tasks = [
        search_similar_hybrid(pool, emb, tenant_id, top_k=top_k)
        for emb in embeddings
    ]
    results_per_query = await asyncio.gather(*tasks)

    seen: dict[str, ChunkResult] = {}
    for chunks in results_per_query:
        for c in chunks:
            key = f"{c.document_id}:{c.chunk_index}"
            if key not in seen or c.score > seen[key].score:
                seen[key] = c

    merged = sorted(seen.values(), key=lambda c: c.score, reverse=True)
    return merged[:top_k * 2]


def _build_context(chunks: list[ChunkResult], max_chars: int = 8000) -> tuple[str, list[str]]:
    """Build context string and collect unique source titles."""
    parts: list[str] = []
    sources: list[str] = []
    total = 0
    for c in chunks:
        source = re.sub(r"^\[(BASE|CLÍNICA)\]\s*", "", c.title)
        block = f"[FONTE: {source} | relevância: {c.score:.2f}]\n{c.content}"
        if total + len(block) > max_chars:
            break
        parts.append(block)
        total += len(block)
        if source not in sources:
            sources.append(source)
    return "\n\n---\n\n".join(parts), sources


# ── Prompts ───────────────────────────────────────────────────────────────────

_SYNTHESIS_PROMPT = """\
Você é o Copiloto de Consulta — um assistente de apoio clínico ao médico.

REGRA FUNDAMENTAL: Responda EXCLUSIVAMENTE com base nos trechos de documentos abaixo.
- Se uma informação NÃO estiver nos trechos, escreva: "Não encontrado nos documentos disponíveis."
- NUNCA use conhecimento próprio de treinamento para preencher lacunas.
- Cite a fonte quando usar uma informação específica (ex: "conforme PCDT de Hipertensão").
- Todos os outputs são RASCUNHOS para revisão e validação do médico.

══════════════════════════════════════════
DOCUMENTOS INDEXADOS RECUPERADOS:
{context}
══════════════════════════════════════════

CONSULTA DO MÉDICO:
{consultation}

══════════════════════════════════════════

Com base EXCLUSIVAMENTE nos documentos acima, retorne o seguinte JSON (sem markdown, sem texto extra):

{{
  "tipo": "copiloto_consulta",
  "resposta_clinica": "<Se houver pergunta clínica: responda diretamente citando os documentos. Inclua: conduta de primeira linha, justificativa com referência à fonte, contraindicações mencionadas nos documentos, ajustes para comorbidades presentes nos trechos. Se a pergunta não for coberta pelos documentos, escreva: 'Informação não encontrada nos documentos indexados — consulte as diretrizes vigentes.' Se não houver pergunta, deixe vazio.>",
  "soap": {{
    "subjetivo": "<queixa principal e histórico extraídos do relato>",
    "objetivo": "<dados objetivos do relato: sinais vitais, exames, achados>",
    "avaliacao": "<impressão diagnóstica e raciocínio, referenciando documentos quando aplicável>",
    "plano": "<condutas e tratamentos com base nos documentos — cite doses e protocolos encontrados nos trechos>"
  }},
  "cid10": [
    {{"codigo": "<código>", "descricao": "<descrição do CID-10 conforme encontrado na base>", "principal": true}}
  ],
  "prescricao": {{
    "tipo_receituario": "simples",
    "itens": [
      {{"medicamento": "<nome genérico conforme RENAME/documentos>", "dose": "<dose dos documentos>", "posologia": "<posologia dos documentos>", "duracao": "<duração>", "observacoes": "<observações dos documentos>"}}
    ],
    "requer_validacao_medica": true
  }},
  "orientacoes_paciente": {{
    "titulo": "Orientações da Consulta",
    "instrucoes": ["<instrução baseada no plano clínico, em linguagem simples>"],
    "alertas": ["<sinais de alarme mencionados nos documentos>"],
    "retorno": "<prazo de retorno conforme protocolo>"
  }},
  "aviso": "Rascunho baseado nos documentos indexados. Valide com as diretrizes originais antes de assinar.",
  "fontes_rag": {sources_json}
}}

Se não houver medicamentos indicados, "prescricao" deve ser null.
Responda em português brasileiro."""


# ── Main pipeline ─────────────────────────────────────────────────────────────

@dataclass
class CopilotoResult:
    output: dict
    model: str = ""
    tokens_used: int = 0
    chunks_found: int = 0


async def run_copiloto(
    consultation_text: str,
    tenant_id: str,
    pool: asyncpg.Pool,
    api_key: str,
    model: str = "gpt-4o-mini",
) -> CopilotoResult:
    """RAG-first pipeline: retrieve → synthesize from documents only."""
    # 1. Multi-query retrieval
    queries = [consultation_text]
    # Extract potential clinical question if present
    if "?" in consultation_text:
        question_part = consultation_text[consultation_text.rfind("?", 0, -1) - 120 if len(consultation_text) > 120 else 0:]
        queries.append(question_part.strip())

    chunks = await _retrieve(queries, pool, tenant_id, api_key, top_k=6)
    context, sources = _build_context(chunks)

    no_docs = not chunks or not context.strip()

    if no_docs:
        context = "Nenhum documento relevante foi encontrado na base para esta consulta."

    # 2. Single LLM call — synthesis strictly from context
    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.0)
    prompt = _SYNTHESIS_PROMPT.format(
        context=context,
        consultation=consultation_text,
        sources_json=json.dumps(sources, ensure_ascii=False),
    )

    response = await llm.ainvoke(prompt)
    raw = str(response.content)
    tokens = response.usage_metadata.get("total_tokens", 0) if response.usage_metadata else 0

    structured = _parse_output(raw, sources)
    return CopilotoResult(output=structured, model=model, tokens_used=tokens, chunks_found=len(chunks))


# ── Streaming pipeline ────────────────────────────────────────────────────────

async def stream_copiloto(
    consultation_text: str,
    tenant_id: str,
    pool: asyncpg.Pool,
    api_key: str,
    model: str = "gpt-4o-mini",
):
    """
    Async generator — yields SSE-formatted strings.
    Steps: retrieval → streaming LLM synthesis → done
    """
    yield _sse("step", {"label": "Buscando documentos relevantes na base..."})

    # 1. Retrieve
    queries = [consultation_text]
    if "?" in consultation_text:
        question_part = consultation_text[max(0, len(consultation_text) - 200):]
        queries.append(question_part.strip())

    chunks = await _retrieve(queries, pool, tenant_id, api_key, top_k=6)
    context, sources = _build_context(chunks)

    no_docs = not chunks or not context.strip()
    if no_docs:
        context = "Nenhum documento relevante foi encontrado na base para esta consulta."
        yield _sse("step", {"label": "⚠️ Nenhum documento encontrado — resposta limitada"})
    else:
        yield _sse("step", {
            "label": f"Encontrados {len(chunks)} trechos em {len(sources)} documento(s)",
            "sources": sources,
        })

    yield _sse("step", {"label": "Estruturando resposta com base nos documentos..."})

    # 2. Stream LLM synthesis
    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.0, streaming=True)
    prompt = _SYNTHESIS_PROMPT.format(
        context=context,
        consultation=consultation_text,
        sources_json=json.dumps(sources, ensure_ascii=False),
    )

    full_response = ""
    async for chunk in llm.astream(prompt):
        token = chunk.content
        if token:
            full_response += token
            yield _sse("token", {"content": token})

    # 3. Parse and emit done
    structured = _parse_output(full_response, sources)
    yield _sse("done", {"result": structured})
    yield "data: [DONE]\n\n"


# ── Helpers ───────────────────────────────────────────────────────────────────

def _sse(event_type: str, data: dict) -> str:
    return f"data: {json.dumps({'type': event_type, **data}, ensure_ascii=False)}\n\n"


def _parse_output(text: str, sources: list[str]) -> dict:
    """Extract JSON from LLM response, inject sources."""
    clean = re.sub(r"```(?:json)?\s*", "", text).strip().rstrip("`").strip()

    for candidate in [clean, text]:
        try:
            data = json.loads(candidate)
            if isinstance(data, dict):
                data["fontes_rag"] = sources
                return data
        except json.JSONDecodeError:
            pass
        match = re.search(r'\{.*\}', candidate, re.DOTALL)
        if match:
            try:
                data = json.loads(match.group(0))
                if isinstance(data, dict):
                    data["fontes_rag"] = sources
                    return data
            except json.JSONDecodeError:
                pass

    return {
        "tipo": "copiloto_consulta",
        "resposta_clinica": "Não foi possível estruturar a resposta. Tente novamente.",
        "soap": {"subjetivo": "", "objetivo": "", "avaliacao": "", "plano": clean[:1500]},
        "cid10": [],
        "prescricao": None,
        "orientacoes_paciente": {"titulo": "Orientações", "instrucoes": [], "alertas": [], "retorno": ""},
        "aviso": "Rascunho baseado nos documentos indexados. Valide antes de assinar.",
        "fontes_rag": sources,
    }
