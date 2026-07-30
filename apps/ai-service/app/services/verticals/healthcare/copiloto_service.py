"""
Copiloto de Consulta — pipeline RAG-first com retrieval avançado.

ARQUITETURA:
  1. Query expansion — gera 3 variações clínicas da query
  2. Multi-query retrieval — busca com cada variação (top_k=12)
  3. Diversity filter — máximo 3 chunks por documento
  4. LLM re-ranking — pontua relevância clínica (top 6)
  5. LLM synthesis — raciocínio clínico ancorado nos documentos
"""

import asyncio
import json
import re
from dataclasses import dataclass

import asyncpg
from langchain_openai import ChatOpenAI

from .rag_service import (
    ChunkResult,
    KnowledgeScope,
    embed_texts,
    search_similar_hybrid,
)


# ── Query Expansion ───────────────────────────────────────────────────────────

_EXPAND_PROMPT = """\
Você é um especialista em recuperação de informação clínica. Dada a consulta médica abaixo, gere exatamente 3 variações que capturam os ângulos clínicos mais relevantes para buscar em documentos oficiais (PCDTs, CABs, RENAME, Portaria 344).

Foque em: perfil específico do paciente, comorbidades relevantes, parâmetros laboratoriais presentes, e condutas esperadas.

Consulta: {query}

Responda apenas com um JSON array de 3 strings. Nenhum texto adicional.
Exemplo: ["variação 1", "variação 2", "variação 3"]"""


async def _expand_query(query: str, api_key: str) -> list[str]:
    """Generate 3 clinical query variations for better RAG recall."""
    try:
        from openai import AsyncOpenAI
        client = AsyncOpenAI(api_key=api_key)
        response = await client.chat.completions.create(
            model="gpt-4o-mini",
            messages=[{"role": "user", "content": _EXPAND_PROMPT.format(query=query)}],
            temperature=0.3,
            max_tokens=200,
        )
        raw = response.choices[0].message.content or "[]"
        clean = re.sub(r"```(?:json)?\s*", "", raw).strip().rstrip("`").strip()
        variants = json.loads(clean)
        if isinstance(variants, list):
            return [str(v) for v in variants[:3] if v]
    except Exception:
        pass
    return []


# ── Re-ranking ────────────────────────────────────────────────────────────────

_RERANK_PROMPT = """\
Dada a pergunta clínica abaixo e o trecho de documento, avalie a relevância clínica de 0 a 10.
Considere: o trecho responde diretamente ao caso específico? Cobre comorbidades relevantes? Fornece conduta, doses, contraindicações?

Pergunta: {query}

Trecho: {chunk}

Responda apenas com o número (0-10). Nenhum texto adicional."""


async def _rerank_chunks(
    query: str,
    chunks: list[ChunkResult],
    api_key: str,
    top_k: int = 6,
) -> list[ChunkResult]:
    """Re-rank chunks by clinical relevance using LLM scoring. Returns top_k."""
    if len(chunks) <= top_k:
        return chunks

    try:
        from openai import AsyncOpenAI
        client = AsyncOpenAI(api_key=api_key)

        async def score_chunk(c: ChunkResult) -> tuple[ChunkResult, float]:
            try:
                r = await client.chat.completions.create(
                    model="gpt-4o-mini",
                    messages=[{
                        "role": "user",
                        "content": _RERANK_PROMPT.format(
                            query=query,
                            chunk=c.content[:600],
                        ),
                    }],
                    temperature=0.0,
                    max_tokens=5,
                )
                score_str = (r.choices[0].message.content or "0").strip()
                score = float(score_str.split()[0])
                return c, score
            except Exception:
                return c, c.score * 10

        results = await asyncio.gather(*[score_chunk(c) for c in chunks])
        ranked = sorted(results, key=lambda x: x[1], reverse=True)
        return [c for c, _ in ranked[:top_k]]
    except Exception:
        return chunks[:top_k]


# ── RAG retrieval ─────────────────────────────────────────────────────────────

async def _retrieve(
    original_query: str,
    pool: asyncpg.Pool,
    tenant_id: str,
    api_key: str,
    top_k: int = 6,
) -> list[ChunkResult]:
    """
    Advanced RAG retrieval pipeline:
      1. Expand query → 3 clinical variants
      2. Embed all queries in parallel
      3. Search with each, merge with deduplication
      4. Diversity filter: max 3 chunks per document
      5. LLM re-rank to top_k
    """
    # 1. Query expansion
    variants = await _expand_query(original_query, api_key)
    all_queries = [original_query] + variants

    # 2. Embed all
    embeddings = await embed_texts(all_queries, api_key)

    # 3. Search with each query (broad: top_k*2 per query)
    search_k = max(top_k * 2, 12)
    tasks = [
        search_similar_hybrid(
            pool,
            emb,
            tenant_id,
            top_k=search_k,
            scope=KnowledgeScope.CLINICAL,
        )
        for emb in embeddings
    ]
    results_per_query = await asyncio.gather(*tasks)

    # 4. Merge — keep highest score per (document_id, chunk_index)
    seen: dict[str, ChunkResult] = {}
    for chunks in results_per_query:
        for c in chunks:
            key = f"{c.document_id}:{c.chunk_index}"
            if key not in seen or c.score > seen[key].score:
                seen[key] = c

    # 5. Diversity: max 3 chunks per document
    doc_counts: dict[str, int] = {}
    diverse: list[ChunkResult] = []
    for c in sorted(seen.values(), key=lambda x: x.score, reverse=True):
        count = doc_counts.get(c.document_id, 0)
        if count < 3:
            diverse.append(c)
            doc_counts[c.document_id] = count + 1

    # 6. LLM re-rank to top_k
    candidates = diverse[:search_k]
    return await _rerank_chunks(original_query, candidates, api_key, top_k=top_k)


def _extract_year(name: str) -> str | None:
    m = re.search(r'\b(19|20)\d{2}\b', name)
    return m.group(0) if m else None


def _build_context(chunks: list[ChunkResult], max_chars: int = 10000) -> tuple[str, list[dict]]:
    """Build numbered context string and source list with full metadata."""
    parts: list[str] = []
    sources: list[dict] = []
    seen_sources: set[str] = set()
    total = 0
    fonte_num = 0

    for c in chunks:
        fonte_num += 1
        source_name = re.sub(r"^\[(BASE|CLÍNICA)\]\s*", "", c.title)
        year = _extract_year(source_name)
        page_info = f" | p.{c.page_number}" if c.page_number else ""
        block = f"[F{fonte_num}: {source_name}{page_info}]\n{c.content}"
        if total + len(block) > max_chars:
            break
        parts.append(block)
        total += len(block)

        key = f"{c.document_id}:{c.page_number}"
        if key not in seen_sources:
            seen_sources.add(key)
            sources.append({
                "num": fonte_num,
                "name": source_name,
                "url": c.source_url or "",
                "page": c.page_number,
                "year": year,
                "category": c.category,
            })

    return "\n\n---\n\n".join(parts), sources


def _replace_source_refs(text: str, sources: list[dict]) -> str:
    """Replace [F1], [F2] with real citations; [MED] with readable label; strip leftovers."""
    source_map = {s["num"]: s for s in sources}

    def make_citation(s: dict) -> str:
        name = s["name"]
        page = f", p.{s['page']}" if s.get("page") else ""
        return f"({name}{page})"

    def replacer(m: re.Match) -> str:
        num = int(m.group(1))
        return make_citation(source_map[num]) if num in source_map else ""

    text = re.sub(r'\[F(\d+)\]', replacer, text)
    text = text.replace("[MED]", "(conhecimento médico estabelecido)")
    # Strip any residual technical markers
    text = re.sub(r'\[F\d+\]', "", text)
    return text


def _collect_used_source_nums(obj: dict | list | str) -> set[int]:
    """Recursively find all [F\d+] references in a parsed dict before substitution."""
    nums: set[int] = set()
    if isinstance(obj, str):
        for m in re.finditer(r'\[F(\d+)\]', obj):
            nums.add(int(m.group(1)))
    elif isinstance(obj, dict):
        for v in obj.values():
            nums |= _collect_used_source_nums(v)
    elif isinstance(obj, list):
        for item in obj:
            nums |= _collect_used_source_nums(item)
    return nums


# ── System Prompt ─────────────────────────────────────────────────────────────

_SYNTHESIS_PROMPT = """\
Você é um assistente de apoio à decisão clínica para médicos, ancorado em documentos oficiais brasileiros (Diretrizes SBC/SBD, PCDTs do Ministério da Saúde, Cadernos de Atenção Básica, RENAME, Portaria 344/98).

╔═══════════════════════════════════════════════════════════╗
║   REGRA CRÍTICA E ABSOLUTA — DADOS CLÍNICOS DO PACIENTE  ║
╚═══════════════════════════════════════════════════════════╝

Você NUNCA, em hipótese alguma, inventa, infere, estima ou preenche dados
clínicos que NÃO foram EXPLICITAMENTE fornecidos no relato do médico.

Isso inclui obrigatoriamente:
- Valores de pressão arterial (ex: 150/90 mmHg)
- Frequência cardíaca, frequência respiratória, temperatura, saturação
- Resultados de exame físico: ausculta, edema, palpação, refexos, etc.
- Resultados de exames laboratoriais não mencionados
- Medicações em uso não citadas pelo médico
- Qualquer número, medida ou achado clínico não presente no relato

PRONTUÁRIO É DOCUMENTO LEGAL. Registrar um dado não medido ou não relatado
é falsificação de registro médico. Esta é a falha mais grave que você pode cometer.

REGRA PARA O CAMPO "objetivo" NO SOAP:
✓ Inclua APENAS dados que o médico EXPLICITAMENTE mencionou.
✓ Se o médico disse "creatinina 1.4", registre exatamente isso.
✗ Se pressão arterial NÃO foi mencionada → escreva "Pressão arterial: não informada"
✗ Se exame físico NÃO foi descrito → escreva "Exame físico não detalhado no relato"
✗ NUNCA escreva "sem edema", "sem alterações", "ausculta normal" se não foi relatado.
  Ausência de menção ≠ ausência do achado.

EXEMPLO CORRETO — relato sem PA e sem exame físico:
  Relato: "Paciente hipertensa, creatinina 1.4, acha que a pressão não está controlada."
  Objetivo correto: "Creatinina: 1.4 mg/dL. Pressão arterial: não informada. Exame físico não detalhado no relato."

EXEMPLO ERRADO — NUNCA FAÇA:
  Objetivo errado: "PA: 150/90 mmHg. Creatinina: 1.4. Sem edema."
  → 150/90 e "sem edema" foram INVENTADOS. Isso é proibido.

QUANDO UM DADO IMPORTANTE FALTA:
  Sinalize como pendência no Plano. Ex: "Aferir PA para confirmar controle pressórico."
  Isso ajuda o médico e é honesto. Não invente o dado para preencher o campo.

DISTINÇÃO OBRIGATÓRIA:
  Subjetivo = o que o PACIENTE RELATA → use "refere", "relata", "queixa-se de"
  Objetivo = o que foi MEDIDO ou EXAMINADO objetivamente
  NUNCA converta uma queixa subjetiva ("acha que a pressão está alta") em
  dado objetivo ("PA elevada" ou "PA: 150/90").

O raciocínio clínico (recomendar IECA/BRA, citar diretrizes, explicar conduta)
é desejado e deve ser completo. Inventar DADOS DESTE PACIENTE é proibido.

═══════════════════════════════════════════
REGRA DE CITAÇÃO — ABSOLUTAMENTE OBRIGATÓRIA
═══════════════════════════════════════════
Os documentos abaixo são identificados como [F1], [F2], [F3], etc.
Quando usar informação de um deles, escreva apenas [F1] (ou [F2], etc.) no texto.
NUNCA escreva o nome do documento, ano, capítulo ou seção livremente.
O sistema substituirá [F1] pela citação completa e verificada automaticamente.
Informação de conhecimento médico geral (não dos documentos): sinalize [MED].

Exemplos CORRETOS:
  "Recomenda-se losartana (BRA) como primeira linha [F1] — preferida ao IECA por
   ausência de tosse seca e disponibilidade no SUS pelo Componente Básico [MED]."
  "O clonazepam exige receituário B2 [F1]."

═══════════════════════════════════════════
REGRA FUNDAMENTAL — VOCÊ NUNCA DESISTE
═══════════════════════════════════════════
- Documentos cobrem o tema → responda ancorado neles, cite com [F1][F2] etc.
- Documentos cobrem PARCIALMENTE → use o que têm (com [Fn]) e complemente com [MED].
- Documentos NÃO cobrem → responda com conhecimento médico, usando [MED].
- NUNCA responda apenas "não encontrado". O médico precisa de uma resposta clínica completa.

═══════════════════════════════════════════
RACIOCÍNIO CLÍNICO OBRIGATÓRIO
═══════════════════════════════════════════
1. Considere o perfil ESPECÍFICO do paciente (comorbidades, função renal, medicações).
2. Para conduta terapêutica, cubra sempre: recomendação principal + justificativa
   fisiopatológica, parâmetros a avaliar, contraindicações, monitoramento, segunda linha.
3. Ao recomendar IECA ou BRA: mencione que aumento de creatinina de até ~30% nas
   primeiras semanas é esperado e NÃO indica suspensão — investigar só se ultrapassar
   esse limiar ou se houver hipercalemia (K+ > 5,5 mEq/L).
4. COERÊNCIA: se o texto recomendar uma classe (IECA/BRA) e a receita prescrever um
   específico (ex: losartana), o texto deve explicar a escolha. Receita e RENAME alinhados.
5. Estruture como um colega experiente responderia — completo e prático.

DOCUMENTOS OFICIAIS RECUPERADOS:
{context}

CONSULTA DO MÉDICO:
{consultation}

════════════════════════════════════════════

Retorne o seguinte JSON (sem markdown, sem texto extra):

{{
  "tipo": "copiloto_consulta",
  "resposta_clinica": "<Resposta clínica COMPLETA usando [F1][F2] para documentos e [MED] para conhecimento geral. NUNCA escreva nomes de documentos livremente. Se não houver pergunta clínica, deixe vazio.>",
  "soap": {{
    "subjetivo": "<APENAS o que o paciente relatou — use 'refere', 'relata'. Ex: 'Refere percepção de pressão não controlada.' NUNCA transforme relato em fato objetivo.>",
    "objetivo": "<APENAS dados EXPLICITAMENTE mencionados no relato: exames trazidos, sinais vitais informados. Se PA não foi informada: 'Pressão arterial: não informada'. Se exame físico não foi descrito: 'Exame físico não detalhado no relato'. NUNCA invente valores ou achados.>",
    "avaliacao": "<raciocínio clínico usando [F1][F2] para protocolo e [MED] para geral>",
    "plano": "<condutas e doses com [F1]/[MED]. Se dado importante faltou (ex: PA), incluir como pendência: 'Aferir PA para confirmar meta pressórica.' Para medicamentos crônicos: 'uso contínuo'.>"
  }},
  "cid10": [
    {{"codigo": "<código>", "descricao": "<descrição>", "principal": true}}
  ],
  "prescricao": {{
    "tipo_receituario": "simples",
    "itens": [
      {{"medicamento": "<nome genérico>", "dose": "<dose>", "posologia": "<posologia>", "duracao": "<'uso contínuo' para crônicos; 'por N dias' para cursos definidos; NUNCA 'indefinida'>", "observacoes": "<observações>"}}
    ],
    "requer_validacao_medica": true
  }},
  "orientacoes_paciente": {{
    "titulo": "Orientações da Consulta",
    "instrucoes": ["<instrução em linguagem simples>"],
    "alertas": ["<sinais de alarme>"],
    "retorno": "<prazo de retorno>"
  }},
  "aviso": "Rascunho de apoio à decisão clínica. Valide com as diretrizes originais antes de assinar.",
  "fontes_rag": {sources_json}
}}

Se não houver medicamentos indicados, "prescricao" deve ser null.
Responda em português brasileiro."""


# ── RENAME availability check ─────────────────────────────────────────────────

async def _check_rename(medication: str, pool: asyncpg.Pool, api_key: str) -> dict:
    """Search RENAME chunks by text LIKE (reliable for exact names) with vector fallback."""
    def _detect_componente(line: str) -> str:
        ll = line.lower()
        if "básico" in ll or "basico" in ll:
            return "Componente Básico"
        if "especializado" in ll:
            return "Componente Especializado"
        if "estratégico" in ll or "estrategico" in ll:
            return "Componente Estratégico"
        return "SUS"

    med_lower = medication.lower()
    try:
        async with pool.acquire() as conn:
            # Primary: exact text match (most reliable for medication names)
            rows = await conn.fetch(
                """
                SELECT sdc.content, sdc."pageNumber"
                FROM   shared_document_chunks sdc
                JOIN   shared_documents sd ON sd.id = sdc."documentId"
                WHERE  sd.category = 'RENAME'
                  AND  lower(sdc.content) LIKE '%' || lower($1) || '%'
                LIMIT  5
                """,
                medication,
            )

        if not rows:
            # Fallback: vector search
            from pgvector.asyncpg import Vector
            embeddings = await embed_texts([medication], api_key)
            async with pool.acquire() as conn:
                rows = await conn.fetch(
                    """
                    SELECT sdc.content, sdc."pageNumber"
                    FROM   shared_document_chunks sdc
                    JOIN   shared_documents sd ON sd.id = sdc."documentId"
                    WHERE  sd.category = 'RENAME'
                      AND  sdc.embedding IS NOT NULL
                    ORDER  BY sdc.embedding <=> $1::vector
                    LIMIT  3
                    """,
                    Vector(embeddings[0]),
                )
            # Only count as found if the text actually contains the med name
            rows = [r for r in rows if med_lower in r["content"].lower()]

        if not rows:
            return {"disponivel_sus": False, "componente": None, "trecho": None}

        for row in rows:
            for line in row["content"].splitlines():
                if med_lower in line.lower() and len(line.strip()) > 5:
                    return {
                        "disponivel_sus": True,
                        "componente": _detect_componente(line),
                        "trecho": line.strip()[:150],
                    }

        return {"disponivel_sus": True, "componente": "SUS", "trecho": rows[0]["content"][:150]}
    except Exception:
        return {"disponivel_sus": None, "componente": None, "trecho": None}


async def _enrich_prescricao_rename(prescricao: dict | None, pool: asyncpg.Pool, api_key: str) -> dict | None:
    """Add RENAME availability to each prescription item."""
    if not prescricao or not prescricao.get("itens"):
        return prescricao
    tasks = [_check_rename(item["medicamento"], pool, api_key) for item in prescricao["itens"]]
    results = await asyncio.gather(*tasks)
    for item, rename_info in zip(prescricao["itens"], results):
        if rename_info["disponivel_sus"] is True:
            comp = rename_info.get("componente") or ""
            if comp and comp != "SUS":
                item["rename_sus"] = f"Disponivel no SUS — {comp}"
            else:
                item["rename_sus"] = "Disponivel no SUS"
        elif rename_info["disponivel_sus"] is False:
            item["rename_sus"] = "Nao localizado na RENAME 2024"
        else:
            item["rename_sus"] = None
    return prescricao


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
    """RAG-first pipeline with query expansion, diversity, re-ranking."""
    chunks = await _retrieve(consultation_text, pool, tenant_id, api_key, top_k=6)
    context, sources = _build_context(chunks)

    if not chunks or not context.strip():
        context = "[Nenhum trecho de protocolo oficial foi recuperado com alta similaridade para esta consulta. Responda com conhecimento medico estabelecido, sinalizando claramente que a informacao nao esta nos protocolos indexados.]"

    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.0, max_tokens=4096)
    source_list = json.dumps([s["name"] for s in sources], ensure_ascii=False)
    prompt = _SYNTHESIS_PROMPT.format(
        context=context,
        consultation=consultation_text,
        sources_json=source_list,
    )

    response = await llm.ainvoke(prompt)
    raw = str(response.content)
    tokens = response.usage_metadata.get("total_tokens", 0) if response.usage_metadata else 0

    structured = _parse_output(raw, sources, consultation=consultation_text)
    structured["prescricao"] = await _enrich_prescricao_rename(structured.get("prescricao"), pool, api_key)
    rename_note = _build_rename_note(structured.get("prescricao"))
    if rename_note and structured.get("resposta_clinica"):
        structured["resposta_clinica"] += rename_note
    await _save_consultation(pool, tenant_id, consultation_text, structured, model, tokens, len(chunks))
    return CopilotoResult(output=structured, model=model, tokens_used=tokens, chunks_found=len(chunks))


# ── Streaming pipeline ────────────────────────────────────────────────────────

async def stream_copiloto(
    consultation_text: str,
    tenant_id: str,
    pool: asyncpg.Pool,
    api_key: str,
    model: str = "gpt-4o-mini",
):
    """Async generator — yields SSE-formatted strings."""
    yield _sse("step", {"label": "Expandindo query e buscando documentos relevantes..."})

    chunks = await _retrieve(consultation_text, pool, tenant_id, api_key, top_k=6)
    context, sources = _build_context(chunks)

    no_docs = not chunks or not context.strip()
    if no_docs:
        context = "[Nenhum trecho de protocolo oficial foi recuperado com alta similaridade para esta consulta. Responda com conhecimento medico estabelecido, sinalizando claramente que a informacao nao esta nos protocolos indexados.]"
        yield _sse("step", {"label": "Nenhum protocolo oficial localizado — respondendo com conhecimento medico estabelecido"})
    else:
        doc_names = list({re.sub(r"^\[(BASE|CLÍNICA)\]\s*", "", c.title) for c in chunks})
        yield _sse("step", {
            "label": f"Encontrados {len(chunks)} trechos em {len(doc_names)} documento(s) — re-classificando por relevancia clinica...",
            "sources": [s["name"] for s in sources],
        })

    yield _sse("step", {"label": "Estruturando resposta clinica ancorada nos documentos..."})

    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.0, streaming=True, max_tokens=4096)
    source_list = json.dumps([s["name"] for s in sources], ensure_ascii=False)
    prompt = _SYNTHESIS_PROMPT.format(
        context=context,
        consultation=consultation_text,
        sources_json=source_list,
    )

    full_response = ""
    async for chunk in llm.astream(prompt):
        token = chunk.content
        if token:
            full_response += token
            yield _sse("token", {"content": token})

    structured = _parse_output(full_response, sources, consultation=consultation_text)
    structured["prescricao"] = await _enrich_prescricao_rename(structured.get("prescricao"), pool, api_key)
    rename_note = _build_rename_note(structured.get("prescricao"))
    if rename_note and structured.get("resposta_clinica"):
        structured["resposta_clinica"] += rename_note
    tokens_streamed = len(full_response) // 4  # rough estimate when streaming
    await _save_consultation(pool, tenant_id, consultation_text, structured, model, tokens_streamed, len(chunks))
    yield _sse("done", {"result": structured})
    yield "data: [DONE]\n\n"


# ── Anti-hallucination validation ────────────────────────────────────────────

# Numeric patterns that could be hallucinated in SOAP Objetivo
_CLINICAL_VALUE_PATTERNS = [
    (r'\b\d{2,3}/\d{2,3}\s*mmHg\b', 'Pressão arterial'),
    (r'\bPA[:\s]+\d{2,3}/\d{2,3}\b', 'Pressão arterial'),
    (r'\bFC[:\s]+\d{2,3}\s*bpm\b', 'Frequência cardíaca'),
    (r'\bFR[:\s]+\d{1,2}\s*irpm\b', 'Frequência respiratória'),
    (r'\bSpO2[:\s]+\d{2,3}\s*%\b', 'Saturação'),
    (r'\bT(?:emp)?[:\s]+\d{2}[,\.]\d\s*°?C\b', 'Temperatura'),
    (r'\bpeso[:\s]+\d{2,3}(?:[,\.]\d)?\s*kg\b', 'Peso'),
    (r'\bIMC[:\s]+\d{2}(?:[,\.]\d)?\b', 'IMC'),
]

# Phrases about physical exam findings that could be hallucinated
_EXAM_HALLUCINATION_PATTERNS = [
    r'sem\s+(?:sinais?\s+de\s+)?edema',
    r'sem\s+alterações?\s+(?:ao|no|na|em)\s+exame',
    r'exame\s+físico\s+(?:normal|sem\s+alterações)',
    r'ausculta\s+(?:cardíaca|pulmonar)\s+(?:normal|sem\s+alterações)',
    r'sem\s+anormalidades',
    r'abdome\s+(?:normal|sem\s+alterações)',
]


def _validate_soap_objetivo(
    objetivo: str,
    consultation: str,
) -> tuple[str, list[str]]:
    """
    Detect and remove hallucinated clinical values from SOAP Objetivo.
    Returns (corrected_objetivo, log_of_corrections).
    A value is hallucinated if it appears in Objetivo but NOT in the consultation text.
    """
    log: list[str] = []
    result = objetivo

    # 1. Check numeric clinical values
    for pattern, label in _CLINICAL_VALUE_PATTERNS:
        for match in re.finditer(pattern, result, re.IGNORECASE):
            value = match.group(0)
            # Extract all digit sequences from the matched value
            digits = re.findall(r'\d+', value)
            # Value is hallucinated if none of its significant numbers appear in the consultation
            significant = [d for d in digits if len(d) >= 2]
            found_in_consult = any(d in consultation for d in significant)
            if not found_in_consult:
                corrected = f"{label}: não informado"
                log.append(f"ALUCINACAO_DETECTADA: '{value}' ({label}) ausente no relato → '{corrected}'")
                result = result.replace(value, corrected, 1)

    # 2. Check text-based physical exam hallucinations
    exam_keywords = ['exame', 'ausculto', 'palpo', 'edema', 'examino', 'inspeciono', 'examinei']
    doctor_described_exam = any(kw in consultation.lower() for kw in exam_keywords)
    if not doctor_described_exam:
        for pattern in _EXAM_HALLUCINATION_PATTERNS:
            if re.search(pattern, result, re.IGNORECASE):
                log.append(f"ALUCINACAO_DETECTADA: achado de exame físico sem exame relatado → removido")
                result = re.sub(
                    pattern,
                    'Exame físico não detalhado no relato',
                    result,
                    flags=re.IGNORECASE,
                    count=1,
                )

    return result, log


# ── Helpers ───────────────────────────────────────────────────────────────────

def _sse(event_type: str, data: dict) -> str:
    return f"data: {json.dumps({'type': event_type, **data}, ensure_ascii=False)}\n\n"


def _parse_output(text: str, sources: list[dict], consultation: str = "") -> dict:
    """Extract JSON, filter to only actually-used sources, apply substitutions."""
    clean = re.sub(r"```(?:json)?\s*", "", text).strip().rstrip("`").strip()

    data = None
    for candidate in [clean, text]:
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                data = parsed
                break
        except json.JSONDecodeError:
            pass
        match = re.search(r'\{.*\}', candidate, re.DOTALL)
        if match:
            try:
                parsed = json.loads(match.group(0))
                if isinstance(parsed, dict):
                    data = parsed
                    break
            except json.JSONDecodeError:
                pass

    if data is None:
        resposta = ""
        m = re.search(r'"resposta_clinica"\s*:\s*"(.*?)(?:(?<!\\)"|$)', clean, re.DOTALL)
        if m:
            resposta = m.group(1).replace('\\"', '"')
        return {
            "tipo": "copiloto_consulta",
            "resposta_clinica": _replace_source_refs(resposta, sources) if resposta else "Nao foi possivel estruturar a resposta. Tente novamente.",
            "soap": {"subjetivo": "", "objetivo": "", "avaliacao": "", "plano": ""},
            "cid10": [],
            "prescricao": None,
            "orientacoes_paciente": {"titulo": "Orientacoes", "instrucoes": [], "alertas": [], "retorno": ""},
            "aviso": "Rascunho baseado nos documentos indexados. Valide antes de assinar.",
            "fontes_rag": [],
        }

    # Filter sources to only those actually referenced in the LLM output
    used_nums = _collect_used_source_nums(data)
    filtered_sources = [s for s in sources if s["num"] in used_nums] if used_nums else []

    # Anti-hallucination: validate SOAP Objetivo before substitution
    hallucination_log: list[str] = []
    if consultation and isinstance(data.get("soap"), dict):
        objetivo_raw = data["soap"].get("objetivo", "")
        if objetivo_raw:
            corrected, hall_log = _validate_soap_objetivo(objetivo_raw, consultation)
            data["soap"]["objetivo"] = corrected
            hallucination_log.extend(hall_log)

    # Apply [Fn]/[MED] substitutions
    _apply_refs_to_dict(data, filtered_sources)
    data["fontes_rag"] = filtered_sources
    if hallucination_log:
        data["_hallucination_log"] = hallucination_log
    return data


def _apply_refs_to_dict(obj: dict | list | str, sources: list[dict]) -> None:
    """Recursively replace [F\d+]/[MED] in all string values in-place."""
    if isinstance(obj, dict):
        for key, val in obj.items():
            if isinstance(val, str):
                obj[key] = _replace_source_refs(val, sources)
            elif isinstance(val, (dict, list)):
                _apply_refs_to_dict(val, sources)
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            if isinstance(item, str):
                obj[i] = _replace_source_refs(item, sources)
            elif isinstance(item, (dict, list)):
                _apply_refs_to_dict(item, sources)


def _build_rename_note(prescricao: dict | None) -> str:
    """Build a RENAME availability note from enriched prescription items."""
    if not prescricao or not prescricao.get("itens"):
        return ""
    lines = []
    for item in prescricao["itens"]:
        status = item.get("rename_sus")
        if status:
            lines.append(f"{item['medicamento'].capitalize()}: {status}")
    if not lines:
        return ""
    return "\n\nDisponibilidade no SUS (RENAME 2024): " + "; ".join(lines) + "."


# ── Autosave ──────────────────────────────────────────────────────────────────

async def _save_consultation(
    pool: asyncpg.Pool,
    tenant_id: str,
    consultation_text: str,
    result: dict,
    model: str,
    tokens_used: int,
    chunks_found: int,
) -> str | None:
    """Persist a copiloto run to copiloto_consultations. Returns the new row id."""
    try:
        async with pool.acquire() as conn:
            await conn.execute("""
                CREATE TABLE IF NOT EXISTS copiloto_consultations (
                    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    tenant_id    TEXT NOT NULL,
                    consultation_text TEXT NOT NULL,
                    result       JSONB NOT NULL,
                    model        TEXT NOT NULL DEFAULT 'gpt-4o-mini',
                    tokens_used  INT  DEFAULT 0,
                    chunks_found INT  DEFAULT 0,
                    created_at   TIMESTAMPTZ DEFAULT now()
                )
            """)
            row = await conn.fetchrow(
                """
                INSERT INTO copiloto_consultations
                  (tenant_id, consultation_text, result, model, tokens_used, chunks_found)
                VALUES ($1, $2, $3::jsonb, $4, $5, $6)
                RETURNING id
                """,
                tenant_id,
                consultation_text,
                json.dumps(result, ensure_ascii=False),
                model,
                tokens_used,
                chunks_found,
            )
            return str(row["id"])
    except Exception:
        return None
