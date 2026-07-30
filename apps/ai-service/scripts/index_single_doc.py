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
from app.services.rag_service import (
    KnowledgeScope,
    SHARED_CHUNKING_VERSION,
    embed_texts,
    prepare_shared_document_version,
    store_shared_chunks,
)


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

        # Store as one immutable clinical-source version.
        doc_id = await prepare_shared_document_version(
            pool,
            name=args.name,
            category=args.category,
            vertical="HEALTHCARE",
            scope=KnowledgeScope.CLINICAL,
            chunks=chunks,
            file_url=source_url,
            chunking_version=SHARED_CHUNKING_VERSION,
        )
        count = await store_shared_chunks(
            pool,
            doc_id,
            chunks,
            embeddings,
            page_numbers,
        )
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
