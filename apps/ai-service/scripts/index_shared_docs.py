#!/usr/bin/env python3
"""
index_shared_docs.py — Baixa e indexa documentos médicos públicos brasileiros.

Fontes:
  • CID-10 completo    → GitHub cleytonferrari/CidDataSus (dados DATASUS originais)
  • Portaria 344/98    → BVS (psicotrópicos e receituário especial)
  • ANVISA medicamentos→ dados.gov.br (todos medicamentos registrados)
  • RENAME 2024       → bvsms.saude.gov.br (PDF)
  • PCDTs selecionados → gov.br/conitec (PDFs protocolos mais comuns)

Uso:
  cd apps/ai-service
  python scripts/index_shared_docs.py [--docs all|cid10|medicamentos|pcdt|portaria344]

Pré-requisitos:
  • DATABASE_URL configurado em .env ou variável de ambiente
  • OPENAI_API_KEY configurado
  • Banco com migration aplicada (tabelas shared_documents e shared_document_chunks)
"""

import sys
sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

import argparse
import asyncio
import csv
import html
import io
import os
import re
import sys
import uuid
from pathlib import Path
from typing import NamedTuple

import asyncpg
import httpx
from pgvector.asyncpg import register_vector, Vector

# ── Add project root to path ──────────────────────────────────────────────────
ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT))

from app.config import get_settings
from app.services.rag_service import chunk_text, embed_texts


# ── Constants ─────────────────────────────────────────────────────────────────

CID10_BASE = "https://raw.githubusercontent.com/cleytonferrari/CidDataSus/master/CIDImport/Repositorio/Resources"
CID10_URLS = {
    "capitulos":     f"{CID10_BASE}/CID-10-CAPITULOS.CSV",
    "grupos":        f"{CID10_BASE}/CID-10-GRUPOS.CSV",
    "categorias":    f"{CID10_BASE}/CID-10-CATEGORIAS.CSV",
    "subcategorias": f"{CID10_BASE}/CID-10-SUBCATEGORIAS.CSV",
}

PORTARIA_344_URL = (
    "https://bvsms.saude.gov.br/bvs/saudelegis/svs/1998/prt0344_12_05_1998_rep.html"
)

ANVISA_CSV_URL = "https://dados.anvisa.gov.br/dados/DADOS_ABERTOS_MEDICAMENTOS.csv"

RENAME_PDF_URL = (
    "https://bvsms.saude.gov.br/bvs/publicacoes/relacao_nacional_medicamentos_2024_2ed.pdf"
)

# PCDTs mais relevantes — URLs diretas confirmadas via CONITEC
PCDT_PDFS: list[tuple[str, str]] = [
    ("PCDT — Diabetes Mellitus Tipo 1",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/portaria-conjunta-pcdt-diabete-melito-1.pdf"),
    ("PCDT — HIV/AIDS Adultos",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt_manejo_hiv_adulto-1.pdf"),
    ("PCDT — Hipertensão Arterial Sistêmica",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt-hipertensao-arterial-sistemica.pdf"),
    ("PCDT — Dislipidemia",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt_dislipidemia.pdf"),
    ("PCDT — Tuberculose",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt_tuberculose_2019.pdf"),
    ("PCDT — Esquizofrenia",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt-esquizofrenia-livro-2013-1.pdf"),
    ("PCDT — Transtorno Depressivo",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/20220830_pcdt_transtorno_depressivo.pdf"),
    ("PCDT — Transtorno Bipolar",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/20220926_pcdt_transtorno_bipolar.pdf"),
    ("PCDT — Transtorno de Ansiedade",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt_transtornodeansia.pdf"),
    ("PCDT — Epilepsia",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt_epilepsia-1.pdf"),
    ("PCDT — Hepatite C",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt_hepatitec_e_coinfeccoes_2018.pdf"),
    ("PCDT — Osteoporose",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/portaria-no-22-pcdt-da-osteoporose.pdf"),
    ("PCDT — Doença de Crohn",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/portaria_conjunta_14_pcdt_doenca_de_crohn_28_11_2017-1.pdf"),
    ("PCDT — Lúpus Eritematoso Sistêmico",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/20221109_pcdt_lupus.pdf"),
    ("PCDT — Psoríase",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/20211021_portaria_conjunta_pcdt_psoriase.pdf"),
    ("PCDT — Sobrepeso e Obesidade",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/20201113_pcdt_sobrepeso_e_obesidade_em_adultos.pdf"),
    ("PCDT — Endometriose",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt_endometriose_2016-1.pdf"),
    ("PCDT — Dor Crônica",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/dorcronica-1.pdf"),
    ("PCDT — Retinopatia Diabética",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/20211220_portal_retinopatia_diabetica.pdf"),
    ("PCDT — Espondilite Ancilosante",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/20210428_pcdt-espondilite-ancilosante-1.pdf"),
    ("PCDT — Transtorno Afetivo Bipolar Tipo I",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt_transtornoafetivobipolar_tipoi.pdf"),
    ("PCDT — Insuficiência Cardíaca com Fração de Ejeção Reduzida",
     "https://www.gov.br/conitec/pt-br/midias/protocolos/pcdt-de-insuficiencia-cardiaca/@@download/file"),
]

CAB_PDFS: list[tuple[str, str]] = [
    ("CAB 34 — Saúde Mental na Atenção Básica",
     "https://bvsms.saude.gov.br/bvs/publicacoes/cadernos_atencao_basica_34_saude_mental.pdf"),
    ("CAB 36 — Diabetes Mellitus na Atenção Básica",
     "https://bvsms.saude.gov.br/bvs/publicacoes/estrategias_cuidado_doenca_cronica_diabetes_mellitus.pdf"),
    ("CAB 37 — Hipertensão Arterial Sistêmica na Atenção Básica",
     "https://bvsms.saude.gov.br/bvs/publicacoes/hipertensao_arterial_sistemica_cab37.pdf"),
    ("CAB 38 — Obesidade na Atenção Básica",
     "https://bvsms.saude.gov.br/bvs/publicacoes/estrategias_cuidado_doenca_cronica_obesidade_cab38.pdf"),
    ("Manual de Recomendações para o Controle da Tuberculose no Brasil — 2ª ed.",
     "https://www.gov.br/saude/pt-br/centrais-de-conteudo/publicacoes/svsa/tuberculose/manual-de-recomendacoes-e-controle-da-tuberculose-no-brasil-2a-ed.pdf"),
    ("Protocolos da Atenção Básica — Saúde das Mulheres",
     "https://bvsms.saude.gov.br/bvs/publicacoes/protocolos_atencao_basica_saude_mulheres.pdf"),
]


# ── Helpers ───────────────────────────────────────────────────────────────────

async def download(url: str, timeout: int = 60, verify: bool = True) -> bytes | None:
    """Download a URL, returning bytes or None on failure."""
    try:
        async with httpx.AsyncClient(timeout=timeout, verify=verify,
                                     follow_redirects=True) as client:
            r = await client.get(url)
            r.raise_for_status()
            return r.content
    except Exception as exc:
        print(f"  ⚠  Download failed ({url[:70]}...): {exc}")
        return None


def strip_html(raw: str) -> str:
    """Remove HTML tags, decode entities, collapse whitespace."""
    text = re.sub(r"<[^>]+>", " ", raw)
    text = html.unescape(text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def decode_datasus_csv(content: bytes) -> list[dict]:
    """Parse DATASUS CSV (ISO-8859-1, semicolon-delimited)."""
    text = content.decode("iso-8859-1", errors="replace")
    reader = csv.DictReader(io.StringIO(text), delimiter=";")
    return [row for row in reader]


async def upsert_shared_doc(pool: asyncpg.Pool, name: str, category: str, file_url: str = "") -> str:
    """Create or return existing SharedDocument id."""
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            "SELECT id FROM shared_documents WHERE name = $1", name
        )
        if row:
            doc_id = str(row["id"])
            await conn.execute(
                'UPDATE shared_documents SET status = \'PROCESSING\'::"DocumentStatus", "fileUrl" = $2, "updatedAt" = now() WHERE id = $1',
                doc_id, file_url or None,
            )
            return doc_id

        doc_id = str(uuid.uuid4())
        await conn.execute(
            """
            INSERT INTO shared_documents (id, name, category, vertical, "fileUrl", status, "chunkCount", "createdAt", "updatedAt")
            VALUES ($1::uuid, $2, $3, 'HEALTHCARE'::"TenantVertical", $4, 'PROCESSING'::"DocumentStatus", 0, now(), now())
            """,
            doc_id, name, category, file_url or None,
        )
        return doc_id


def chunk_pdf_with_pages(content: bytes, chunk_tokens: int = 700, overlap: int = 100) -> tuple[list[str], list[int]]:
    """Extract PDF text per-page, chunk it, and return (chunks, page_numbers)."""
    import tiktoken
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(content))
    enc = tiktoken.get_encoding("cl100k_base")

    # Build token list with page tracking
    all_tokens: list[int] = []
    token_pages: list[int] = []

    for page_num, page in enumerate(reader.pages, start=1):
        page_text = page.extract_text() or ""
        tokens = enc.encode(page_text)
        all_tokens.extend(tokens)
        token_pages.extend([page_num] * len(tokens))

    if not all_tokens:
        return [], []

    chunks: list[str] = []
    pages: list[int] = []
    start = 0
    while start < len(all_tokens):
        end = min(start + chunk_tokens, len(all_tokens))
        chunk_tokens_slice = all_tokens[start:end]
        chunk_text_decoded = enc.decode(chunk_tokens_slice).strip()
        if chunk_text_decoded:
            chunks.append(chunk_text_decoded)
            pages.append(token_pages[start])
        if end >= len(all_tokens):
            break
        start = end - overlap

    return chunks, pages


async def index_chunks(
    pool: asyncpg.Pool,
    doc_id: str,
    chunks: list[str],
    api_key: str,
    doc_name: str,
    page_numbers: list[int] | None = None,
) -> int:
    """Embed and store chunks for a shared document."""
    if not chunks:
        print(f"  ⚠  No chunks for {doc_name}")
        return 0

    print(f"  → Embedding {len(chunks)} chunks for '{doc_name}'...")
    embeddings = await embed_texts(chunks, api_key)

    from app.services.rag_service import store_shared_chunks
    count = await store_shared_chunks(pool, doc_id, chunks, embeddings, page_numbers=page_numbers)
    print(f"  ✓  {count} chunks armazenados")
    return count


# ── CID-10 Indexer ────────────────────────────────────────────────────────────

async def index_cid10(pool: asyncpg.Pool, api_key: str) -> None:
    print("\n📋 CID-10 — Classificação Internacional de Doenças")

    # 1. Download all CSVs
    print("  Baixando CSVs do GitHub/DATASUS...")
    raw_cap  = await download(CID10_URLS["capitulos"])
    raw_grp  = await download(CID10_URLS["grupos"])
    raw_cat  = await download(CID10_URLS["categorias"])
    raw_sub  = await download(CID10_URLS["subcategorias"])

    if not all([raw_cap, raw_grp, raw_cat, raw_sub]):
        print("  ✗  Falha ao baixar CID-10. Abortando.")
        return

    # 2. Parse CSVs
    cap_rows     = decode_datasus_csv(raw_cap)
    subcategorias = decode_datasus_csv(raw_sub)

    # Build chapter lookup: num → description, and ranges for mapping
    capitulos: dict[str, str] = {}
    cap_ranges: list[tuple[str, str, str]] = []  # (CATINIC, CATFIM, NUMCAP)
    for r in cap_rows:
        num = r.get("NUMCAP", "").strip()
        desc = r.get("DESCRICAO", "").strip()
        cat_ini = r.get("CATINIC", "").strip()
        cat_fim = r.get("CATFIM", "").strip()
        if num and desc:
            capitulos[num] = desc
        if num and cat_ini and cat_fim:
            cap_ranges.append((cat_ini, cat_fim, num))

    print(f"  Capítulos: {len(capitulos)} | Subcategorias: {len(subcategorias)}")

    # 3. Build chapter→subcodes map using chapter ranges directly
    def get_chap(subcat_code: str) -> str:
        cat3 = subcat_code[:3].upper()
        for (ini, fim, num) in cap_ranges:
            if ini <= cat3 <= fim:
                return num
        return "XX"

    cat_to_chap: dict[str, str] = {}

    # 4. Group subcategories by chapter
    from collections import defaultdict
    chap_subs: dict[str, list[dict]] = defaultdict(list)
    for sub in subcategorias:
        subcat_code = sub.get("SUBCAT", "").strip()
        chap = get_chap(subcat_code)
        chap_subs[chap].append(sub)

    # 5. Create one SharedDocument per chapter, chunked
    total_indexed = 0
    for chap_num, subs in sorted(chap_subs.items()):
        cap_desc = capitulos.get(chap_num, f"Capítulo {chap_num}")
        doc_name = f"CID-10 Capítulo {chap_num} — {cap_desc}"

        # Build text blocks of 80 codes each
        BLOCK = 80
        blocks: list[str] = []
        for i in range(0, len(subs), BLOCK):
            batch = subs[i:i + BLOCK]
            lines = [f"CID-10 — {cap_desc} (capítulo {chap_num})\n"]
            for s in batch:
                code = s.get("SUBCAT", "").strip()
                desc = s.get("DESCRICAO", s.get("DESCRABREV", "")).strip()
                if code and desc:
                    lines.append(f"{code} — {desc}")
            blocks.append("\n".join(lines))

        if not blocks:
            continue

        doc_id = await upsert_shared_doc(pool, doc_name, "CID10")
        total_indexed += await index_chunks(pool, doc_id, blocks, api_key, doc_name)

    print(f"  ✅ CID-10: {total_indexed} chunks totais em {len(chap_subs)} capítulos")


# ── Portaria 344/98 Indexer ───────────────────────────────────────────────────

async def index_portaria_344(pool: asyncpg.Pool, api_key: str) -> None:
    print("\n💊 Portaria SVS/MS 344/98 — Receituário e Substâncias Controladas")

    content = await download(PORTARIA_344_URL)
    if not content:
        print("  ✗  Falha ao baixar Portaria 344/98")
        return

    text = strip_html(content.decode("utf-8", errors="replace"))

    # Split into logical sections (articles / annexes)
    # The portaria has ~110 articles organized in chapters
    chunks = chunk_text(text, chunk_tokens=600, overlap=80)
    print(f"  Extraídos {len(chunks)} chunks do HTML")

    doc_id = await upsert_shared_doc(pool, "Portaria SVS/MS 344/98 — Receituário e Substâncias Controladas", "RECEITUARIO")
    await index_chunks(pool, doc_id, chunks, api_key, "Portaria 344/98")
    print("  ✅ Portaria 344/98 indexada")


# ── ANVISA Medicamentos Indexer ───────────────────────────────────────────────

async def index_anvisa_medicamentos(pool: asyncpg.Pool, api_key: str) -> None:
    print("\n💊 ANVISA — Medicamentos Registrados no Brasil")

    # Try with and without SSL verification
    content = await download(ANVISA_CSV_URL, timeout=120, verify=False)
    if not content:
        content = await download(ANVISA_CSV_URL, timeout=120, verify=True)
    if not content:
        print("  ✗  Falha ao baixar CSV da ANVISA. Tentando URL alternativa...")
        # Alternative: dados.gov.br mirror
        alt_url = "https://dados.gov.br/dados/conjuntos-dados/medicamentos-registrados-no-brasil"
        content = await download(alt_url, timeout=60, verify=False)
        if not content:
            print("  ✗  ANVISA não disponível. Pulando.")
            return

    # Parse CSV (UTF-8 or Latin-1, semicolon-delimited)
    for encoding in ("utf-8-sig", "iso-8859-1", "utf-8"):
        try:
            text = content.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = content.decode("iso-8859-1", errors="replace")

    reader = csv.DictReader(io.StringIO(text), delimiter=";")
    rows = []
    for i, row in enumerate(reader):
        if i >= 50_000:  # cap at 50k for reasonable processing time
            break
        rows.append(row)

    print(f"  Processando {len(rows)} medicamentos registrados...")

    # Group by therapeutic category / class
    from collections import defaultdict
    by_class: dict[str, list[str]] = defaultdict(list)

    fieldnames = list(rows[0].keys()) if rows else []
    # Typical ANVISA fields: PRODUTO, LABORATORIO, REGISTRO, SITUACAO, CATEGORIA, CLASS_TERAPEUTICA
    # Field names vary — find them
    name_field = next((f for f in fieldnames if "PRODUTO" in f.upper() or "NOME" in f.upper()), fieldnames[0] if fieldnames else "")
    lab_field  = next((f for f in fieldnames if "LABOR" in f.upper()), "")
    cat_field  = next((f for f in fieldnames if "CATEG" in f.upper() or "CLASS" in f.upper()), "")

    for row in rows:
        nome = row.get(name_field, "").strip()
        lab  = row.get(lab_field, "").strip()
        cat  = row.get(cat_field, "Outros").strip() or "Outros"
        if nome:
            entry = f"{nome}" + (f" ({lab})" if lab else "")
            by_class[cat].append(entry)

    # Create chunks: one document with categories as blocks of 60 meds
    all_blocks: list[str] = []
    for cat, meds in sorted(by_class.items()):
        BLOCK = 60
        for i in range(0, len(meds), BLOCK):
            batch = meds[i:i + BLOCK]
            block = f"Medicamentos registrados ANVISA — {cat}\n" + "\n".join(f"• {m}" for m in batch)
            all_blocks.append(block)

    doc_id = await upsert_shared_doc(pool, "ANVISA — Medicamentos Registrados no Brasil", "MEDICAMENTOS")
    await index_chunks(pool, doc_id, all_blocks, api_key, "ANVISA Medicamentos")
    print(f"  ✅ ANVISA: {len(rows)} medicamentos em {len(all_blocks)} chunks")


# ── RENAME PDF Indexer ────────────────────────────────────────────────────────

async def index_rename(pool: asyncpg.Pool, api_key: str) -> None:
    print("\n📄 RENAME 2024 — Relação Nacional de Medicamentos Essenciais")

    content = await download(RENAME_PDF_URL, timeout=120)
    if not content:
        print("  ✗  RENAME PDF não acessível. Pulando.")
        return

    if content[:4] != b"%PDF":
        print("  ✗  Resposta não é um PDF válido. Pulando.")
        return

    chunks, page_numbers = chunk_pdf_with_pages(content, chunk_tokens=600, overlap=80)
    if not chunks:
        print("  ✗  PDF sem texto extraível (pode ser escaneado). Pulando.")
        return

    print(f"  Extraídas {len(chunks)} seções do PDF")
    doc_id = await upsert_shared_doc(pool, "RENAME 2024 — Relação Nacional de Medicamentos Essenciais", "RENAME", file_url=RENAME_PDF_URL)
    await index_chunks(pool, doc_id, chunks, api_key, "RENAME 2024", page_numbers=page_numbers)
    print("  ✅ RENAME 2024 indexada")


# ── PCDT Indexer ──────────────────────────────────────────────────────────────

async def index_pcdt(pool: asyncpg.Pool, api_key: str) -> None:
    print(f"\n📑 PCDTs — {len(PCDT_PDFS)} protocolos clínicos do CONITEC/MS")

    success = 0
    for doc_name, url in PCDT_PDFS:
        print(f"  ↓  {doc_name}")
        content = await download(url, timeout=90)
        if not content:
            print(f"     ✗  não disponível, pulando")
            continue

        if content[:4] != b"%PDF":
            print(f"     ✗  resposta não é PDF, pulando")
            continue

        chunks, page_numbers = chunk_pdf_with_pages(content, chunk_tokens=700, overlap=100)
        if not chunks:
            print(f"     ✗  PDF sem texto, pulando")
            continue

        doc_id = await upsert_shared_doc(pool, doc_name, "PCDT", file_url=url)
        n = await index_chunks(pool, doc_id, chunks, api_key, doc_name, page_numbers=page_numbers)
        if n > 0:
            success += 1

    print(f"  ✅ PCDTs: {success}/{len(PCDT_PDFS)} indexados com sucesso")


# ── CAB / Manuais Indexer ─────────────────────────────────────────────────────

async def index_cab(pool: asyncpg.Pool, api_key: str) -> None:
    print(f"\n📚 CABs e Manuais MS — {len(CAB_PDFS)} documentos")

    success = 0
    for doc_name, url in CAB_PDFS:
        print(f"  ↓  {doc_name}")
        content = await download(url, timeout=120)
        if not content:
            print(f"     ✗  não disponível, pulando")
            continue

        if content[:4] != b"%PDF":
            print(f"     ✗  resposta não é PDF, pulando")
            continue

        chunks, page_numbers = chunk_pdf_with_pages(content, chunk_tokens=700, overlap=100)
        if not chunks:
            print(f"     ✗  PDF sem texto, pulando")
            continue

        doc_id = await upsert_shared_doc(pool, doc_name, "CAB", file_url=url)
        n = await index_chunks(pool, doc_id, chunks, api_key, doc_name, page_numbers=page_numbers)
        if n > 0:
            success += 1

    print(f"  ✅ CABs/Manuais: {success}/{len(CAB_PDFS)} indexados com sucesso")


# ── Main ──────────────────────────────────────────────────────────────────────

async def main(docs: list[str]) -> None:
    settings = get_settings()

    if not settings.OPENAI_API_KEY:
        print("✗  OPENAI_API_KEY não configurado. Defina em .env e tente novamente.")
        sys.exit(1)
    if not settings.DATABASE_URL:
        print("✗  DATABASE_URL não configurado.")
        sys.exit(1)

    from urllib.parse import urlparse, urlencode, parse_qs, urlunparse
    def clean_url(url: str) -> str:
        p = urlparse(url)
        params = {k: v[0] for k, v in parse_qs(p.query).items() if k != "schema"}
        return urlunparse(p._replace(query=urlencode(params)))

    print("🔌 Conectando ao banco de dados...")
    pool = await asyncpg.create_pool(
        clean_url(settings.DATABASE_URL),
        min_size=2,
        max_size=5,
        init=lambda conn: register_vector(conn),
    )
    print("✓  Conectado")

    run_all = "all" in docs

    try:
        if run_all or "cid10" in docs:
            await index_cid10(pool, settings.OPENAI_API_KEY)

        if run_all or "portaria344" in docs:
            await index_portaria_344(pool, settings.OPENAI_API_KEY)

        if run_all or "medicamentos" in docs:
            await index_rename(pool, settings.OPENAI_API_KEY)
            await index_anvisa_medicamentos(pool, settings.OPENAI_API_KEY)

        if run_all or "pcdt" in docs:
            await index_pcdt(pool, settings.OPENAI_API_KEY)

        if run_all or "cab" in docs:
            await index_cab(pool, settings.OPENAI_API_KEY)

    finally:
        await pool.close()

    # Final stats
    conn = await asyncpg.connect(clean_url(settings.DATABASE_URL))
    try:
        await register_vector(conn)
        stats = await conn.fetch("""
            SELECT sd.name, sd.category, sd."chunkCount", sd.status
            FROM shared_documents sd
            ORDER BY sd.category, sd.name
        """)
    finally:
        await conn.close()

    print("\n" + "═" * 60)
    print("📊 RESUMO — Base RAG Médica Compartilhada")
    print("═" * 60)
    total_chunks = 0
    for row in stats:
        status_icon = "✅" if row["status"] == "PROCESSED" else "⏳"
        print(f"  {status_icon} [{row['category']}] {row['name'][:55]:<55} {row['chunkCount']:>5} chunks")
        total_chunks += row["chunkCount"]
    print(f"\n  Total: {len(stats)} documentos, {total_chunks} chunks indexados")
    print("═" * 60)
    print("\n✅ Indexação concluída! A base RAG compartilhada está pronta.")
    print("   Todos os agentes do Copiloto agora consultam esta base automaticamente.\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Indexa documentos médicos públicos na base RAG compartilhada"
    )
    parser.add_argument(
        "--docs",
        nargs="+",
        default=["all"],
        choices=["all", "cid10", "portaria344", "medicamentos", "pcdt", "cab"],
        help="Quais documentos indexar (default: all)",
    )
    args = parser.parse_args()
    asyncio.run(main(args.docs))
