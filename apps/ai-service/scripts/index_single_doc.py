#!/usr/bin/env python3
"""
index_single_doc.py — Indexa um único PDF ou HTML como SharedDocument.

Uso:
  python scripts/index_single_doc.py --file /tmp/sbc_has_2020.pdf \
      --name "Diretrizes Brasileiras de Hipertensão Arterial 2020 - SBC/SBH/SBN" \
      --category DIRETRIZ_SBC \
      --url "http://departamentos.cardiol.br/sbc-dha/profissional/pdf/Diretriz-HAS-2020.pdf"

  python scripts/index_single_doc.py --url "https://..." \
      --name "SBD 2025 - ..." --category DIRETRIZ_SBD
"""

import argparse
import asyncio
import io
import sys
from pathlib import Path

ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT))

import asyncpg
from pgvector.asyncpg import register_vector
from urllib.parse import urlparse, urlencode, parse_qs, urlunparse

from app.config import get_settings
from app.services.rag_service import embed_texts


def clean_url(url: str) -> str:
    p = urlparse(url)
    params = {k: v[0] for k, v in parse_qs(p.query).items() if k != "schema"}
    return urlunparse(p._replace(query=urlencode(params)))


def chunk_pdf_with_pages(content: bytes, chunk_tokens: int = 700, overlap: int = 100):
    import tiktoken
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(content))
    enc = tiktoken.get_encoding("cl100k_base")

    all_tokens = []
    token_pages = []
    for page_num, page in enumerate(reader.pages, start=1):
        text = page.extract_text() or ""
        tokens = enc.encode(text)
        all_tokens.extend(tokens)
        token_pages.extend([page_num] * len(tokens))

    if not all_tokens:
        return [], []

    chunks, pages = [], []
    start = 0
    while start < len(all_tokens):
        end = min(start + chunk_tokens, len(all_tokens))
        decoded = enc.decode(all_tokens[start:end]).strip()
        if decoded:
            chunks.append(decoded)
            pages.append(token_pages[start])
        if end >= len(all_tokens):
            break
        start = end - overlap

    return chunks, pages


def extract_html_text(content: bytes) -> str:
    """Extract main article text from HTML, strip nav/footer/scripts."""
    import html as html_lib
    import re

    text = content.decode("utf-8", errors="replace")

    # Remove scripts, styles, nav, footer, header
    for tag in ["script", "style", "nav", "footer", "header", "aside", "noscript"]:
        text = re.sub(rf"<{tag}[^>]*>.*?</{tag}>", " ", text, flags=re.DOTALL | re.IGNORECASE)

    # Try to extract article/main content
    for selector in [r"<article[^>]*>(.*?)</article>", r"<main[^>]*>(.*?)</main>",
                     r'<div[^>]*class="[^"]*content[^"]*"[^>]*>(.*?)</div>']:
        match = re.search(selector, text, re.DOTALL | re.IGNORECASE)
        if match and len(match.group(1)) > 1000:
            text = match.group(1)
            break

    # Strip remaining HTML tags
    text = re.sub(r"<[^>]+>", " ", text)
    text = html_lib.unescape(text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


async def upsert_shared_doc(conn, name: str, category: str, file_url: str) -> str:
    import uuid
    row = await conn.fetchrow("SELECT id FROM shared_documents WHERE name = $1", name)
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


async def store_chunks(pool, doc_id: str, chunks: list, embeddings: list, page_numbers: list) -> int:
    from pgvector.asyncpg import Vector
    async with pool.acquire() as conn:
        await conn.execute('DELETE FROM shared_document_chunks WHERE "documentId" = $1', doc_id)
        for idx, (chunk, embedding) in enumerate(zip(chunks, embeddings)):
            page_num = page_numbers[idx] if page_numbers and idx < len(page_numbers) else None
            await conn.execute(
                """
                INSERT INTO shared_document_chunks
                  (id, "documentId", "chunkIndex", "pageNumber", content, embedding, "createdAt")
                VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, now())
                """,
                doc_id, idx, page_num, chunk, Vector(embedding),
            )
        await conn.execute(
            'UPDATE shared_documents SET "chunkCount" = $1, status = \'PROCESSED\'::"DocumentStatus", "updatedAt" = now() WHERE id = $2',
            len(chunks), doc_id,
        )
    return len(chunks)


async def main(args) -> None:
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        print("✗  OPENAI_API_KEY não configurado")
        sys.exit(1)

    pool = await asyncpg.create_pool(
        clean_url(settings.DATABASE_URL),
        min_size=2, max_size=5,
        init=lambda conn: register_vector(conn),
    )

    try:
        # Load content
        if args.file:
            content = Path(args.file).read_bytes()
            source_url = args.url or ""
            print(f"Arquivo local: {args.file} ({len(content):,} bytes)")
        else:
            import httpx
            print(f"Baixando: {args.url}")
            headers = {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
            }
            async with httpx.AsyncClient(timeout=120, follow_redirects=True, headers=headers) as client:
                r = await client.get(args.url)
                r.raise_for_status()
                content = r.content
            source_url = args.url
            print(f"  {len(content):,} bytes")

        # Detect type and chunk
        is_pdf = content[:4] == b"%PDF"
        if is_pdf:
            print("   Tipo: PDF — extraindo texto por página...")
            chunks, page_numbers = chunk_pdf_with_pages(content, chunk_tokens=700, overlap=100)
        else:
            print("   Tipo: HTML — extraindo conteúdo principal...")
            text = extract_html_text(content)
            print(f"   Texto extraído: {len(text):,} chars")
            if len(text) < 200:
                print("   ✗  Texto muito curto — possível SPA com JS. Abortando.")
                return
            from app.services.rag_service import chunk_text
            chunks = chunk_text(text, chunk_tokens=600, overlap=80)
            page_numbers = [None] * len(chunks)

        if not chunks:
            print("   ✗  Nenhum chunk gerado")
            return

        print(f"   {len(chunks)} chunks gerados")

        # Embed
        print(f"   Gerando embeddings ({len(chunks)} chunks)...")
        embeddings = await embed_texts(chunks, settings.OPENAI_API_KEY)

        # Store
        async with pool.acquire() as conn:
            doc_id = await upsert_shared_doc(conn, args.name, args.category, source_url)
        count = await store_chunks(pool, doc_id, chunks, embeddings, page_numbers)
        print(f"\nOK: '{args.name}' indexado: {count} chunks armazenados")

    finally:
        await pool.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", help="Caminho para arquivo PDF local")
    parser.add_argument("--url", help="URL do documento (PDF ou HTML)")
    parser.add_argument("--name", required=True, help="Nome do documento")
    parser.add_argument("--category", required=True, help="Categoria (ex: DIRETRIZ_SBC)")
    asyncio.run(main(parser.parse_args()))
