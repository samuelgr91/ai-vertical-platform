#!/usr/bin/env python3
"""
test_clinical_quality.py — Comparativo de qualidade clinica do Copiloto RAG.
"""
import sys
sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

import asyncio
import re
import json
import time
from pathlib import Path

ROOT = Path(__file__).parent
sys.path.insert(0, str(ROOT))

import asyncpg
from pgvector.asyncpg import register_vector
from urllib.parse import urlparse, urlencode, parse_qs, urlunparse

from app.config import get_settings
from app.services.copiloto_service import (
    _retrieve, _build_context, _SYNTHESIS_PROMPT, _parse_output,
    _enrich_prescricao_rename, _build_rename_note,
)

CASOS_TESTE = [
    ("Caso 1 [DEVE ter fonte SBC/SBD]",
     "Paciente hipertensa, 58 anos, diabetica tipo 2, creatinina 1.4 mg/dL. Qual anti-hipertensivo de primeira linha? Ha contraindicacoes?"),
    ("Caso 2 [DEVE ter fonte - gestante/HAS]",
     "Gestante de 28 semanas com hipertensao. Quais anti-hipertensivos sao seguros?"),
    ("Caso 3 [DEVE ter fonte SBD/PCDT - DM2 + DRC]",
     "Diabetico tipo 2 com TFG 45 e albuminuria. Qual a conduta para protecao renal?"),
    ("Caso 4 [SEM fonte esperada - fallback obrigatorio]",
     "Paciente com enxaqueca cronica refrataria. Opcoes de profilaxia?"),
    ("Caso 5 [DEVE ter fonte - Portaria 344]",
     "Vou prescrever clonazepam para ansiedade. Qual receituario usar?"),
]


def clean_url(url: str) -> str:
    p = urlparse(url)
    params = {k: v[0] for k, v in parse_qs(p.query).items() if k != "schema"}
    return urlunparse(p._replace(query=urlencode(params)))


async def run_case(pool, api_key: str, model: str, label: str, query: str, idx: int) -> None:
    sep = "=" * 68
    print(f"\n{sep}")
    print(f"CASO {idx}: {label}")
    print(f"Pergunta: {query}")
    print(sep)

    t0 = time.time()
    chunks = await _retrieve(query, pool, "", api_key, top_k=6)
    context, sources = _build_context(chunks)
    t_ret = time.time() - t0

    print(f"\nDOCUMENTOS RECUPERADOS ({len(chunks)} chunks em {t_ret:.1f}s):")
    for i, c in enumerate(chunks):
        doc = c.title.replace("[BASE] ", "").replace("[CLINICA] ", "")[:60]
        print(f"  {i+1}. [{c.score:.3f}] {doc}  p.{c.page_number}")

    if not chunks:
        context = "[Nenhum protocolo recuperado. Responda com conhecimento medico estabelecido.]"

    from langchain_openai import ChatOpenAI
    llm = ChatOpenAI(model=model, api_key=api_key, temperature=0.0)
    source_names = [s["name"] for s in sources]
    prompt = _SYNTHESIS_PROMPT.format(
        context=context,
        consultation=query,
        sources_json=json.dumps(source_names, ensure_ascii=False),
    )

    t1 = time.time()
    response = await llm.ainvoke(prompt)
    t_gen = time.time() - t1

    raw = str(response.content)
    tokens = response.usage_metadata.get("total_tokens", 0) if response.usage_metadata else "?"

    # Use real _parse_output (applies substitutions + filters sources)
    data = _parse_output(raw, sources)
    data["prescricao"] = await _enrich_prescricao_rename(data.get("prescricao"), pool, api_key)
    rename_note = _build_rename_note(data.get("prescricao"))
    if rename_note and data.get("resposta_clinica"):
        data["resposta_clinica"] += rename_note

    resposta_clinica = data.get("resposta_clinica", "") or ""
    fontes_usadas = data.get("fontes_rag", [])

    print(f"\nRESPOSTA CLINICA (gen: {t_gen:.1f}s | tokens: {tokens}):")
    print(resposta_clinica[:2000] if resposta_clinica else "[VAZIO]")

    print(f"\nFONTES USADAS ({len(fontes_usadas)}):")
    for f in fontes_usadas:
        page = f" p.{f['page']}" if f.get('page') else ""
        print(f"  - {f['name']}{page}")

    # Quality checks
    bad = "nao encontrado nos documentos" in resposta_clinica.lower() or resposta_clinica.strip() == ""
    has_source = len(chunks) > 0 and any(c.score > 0.60 for c in chunks)
    has_rename = "rename" in resposta_clinica.lower() or "sus" in resposta_clinica.lower()
    no_raw_markers = "[f" not in resposta_clinica.lower() and "[med]" not in resposta_clinica
    print(f"\n[CHECK] Fonte oficial: {'SIM' if has_source else 'NAO'} | Sem marcadores crus: {'OK' if no_raw_markers else 'FALHA'} | RENAME/SUS: {'SIM' if has_rename else 'NAO'} | Resposta: {'FALHA' if bad else 'OK'}")
    print(f"[CHECK] Total: {time.time()-t0:.1f}s")


async def main() -> None:
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        print("OPENAI_API_KEY nao configurado")
        sys.exit(1)

    pool = await asyncpg.create_pool(
        clean_url(settings.DATABASE_URL),
        min_size=2, max_size=5,
        init=lambda conn: register_vector(conn),
    )

    model = "gpt-4o-mini"
    print(f"Teste de qualidade clinica | modelo: {model} | {len(CASOS_TESTE)} casos\n")

    try:
        for i, (label, caso) in enumerate(CASOS_TESTE, 1):
            await run_case(pool, settings.OPENAI_API_KEY, model, label, caso, i)
    finally:
        await pool.close()

    print(f"\n\nTodos os casos testados.")


if __name__ == "__main__":
    asyncio.run(main())
