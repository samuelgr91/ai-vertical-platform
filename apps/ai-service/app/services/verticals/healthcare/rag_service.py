"""
RAG Service — Phase 9 implementation.

Pipeline:
  INDEX:  extract_text → chunk_text → embed_chunks → store_chunks → mark PROCESSED
  QUERY:  embed_query  → vector_search → build_context → generate_answer → return sources
"""

import io
import re
from dataclasses import dataclass

import asyncpg
import tiktoken
from openai import AsyncOpenAI

EMBED_MODEL = "text-embedding-3-small"
EMBED_DIM = 1536
CHUNK_TOKENS = 512
CHUNK_OVERLAP = 64
CHAT_MAX_CONTEXT_TOKENS = 6000


# ─── Text extraction ──────────────────────────────────────────────────────────

def extract_text(content: bytes, mime_type: str, filename: str) -> str:
    mime = mime_type.lower()
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""

    if mime == "application/pdf" or ext == "pdf":
        return _extract_pdf(content)
    if mime in (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/msword",
    ) or ext in ("docx", "doc"):
        return _extract_docx(content)
    # TXT, CSV, Markdown, JSON — decode as UTF-8
    return content.decode("utf-8", errors="replace")


def _extract_pdf(content: bytes) -> str:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(content))
    pages = [page.extract_text() or "" for page in reader.pages]
    return "\n\n".join(pages)


def _extract_docx(content: bytes) -> str:
    from docx import Document

    doc = Document(io.BytesIO(content))
    return "\n\n".join(p.text for p in doc.paragraphs if p.text.strip())


# ─── Chunking ─────────────────────────────────────────────────────────────────

def chunk_text(text: str, chunk_tokens: int = CHUNK_TOKENS, overlap: int = CHUNK_OVERLAP) -> list[str]:
    enc = tiktoken.get_encoding("cl100k_base")
    tokens = enc.encode(text)

    if not tokens:
        return []

    chunks: list[str] = []
    start = 0
    while start < len(tokens):
        end = min(start + chunk_tokens, len(tokens))
        chunk_tokens_slice = tokens[start:end]
        chunk_text_decoded = enc.decode(chunk_tokens_slice)
        chunks.append(chunk_text_decoded.strip())
        if end >= len(tokens):
            break
        start = end - overlap  # overlap for context continuity

    return [c for c in chunks if c]


# ─── Embeddings ───────────────────────────────────────────────────────────────

async def embed_texts(texts: list[str], api_key: str) -> list[list[float]]:
    client = AsyncOpenAI(api_key=api_key)
    # Batch in groups of 100 (OpenAI limit)
    all_embeddings: list[list[float]] = []
    for i in range(0, len(texts), 100):
        batch = texts[i : i + 100]
        response = await client.embeddings.create(model=EMBED_MODEL, input=batch)
        all_embeddings.extend([item.embedding for item in response.data])
    return all_embeddings


# ─── Storage ──────────────────────────────────────────────────────────────────

async def store_chunks(
    pool: asyncpg.Pool,
    document_id: str,
    tenant_id: str,
    chunks: list[str],
    embeddings: list[list[float]],
) -> None:
    async with pool.acquire() as conn:
        # Remove previous chunks for this document (re-index case)
        await conn.execute('DELETE FROM document_chunks WHERE "documentId" = $1', document_id)

        for idx, (chunk, embedding) in enumerate(zip(chunks, embeddings)):
            from pgvector.asyncpg import Vector
            await conn.execute(
                """
                INSERT INTO document_chunks
                  (id, "tenantId", "documentId", "chunkIndex", content, embedding, "createdAt", "updatedAt")
                VALUES
                  (gen_random_uuid(), $1, $2, $3, $4, $5, now(), now())
                """,
                tenant_id,
                document_id,
                idx,
                chunk,
                Vector(embedding),
            )


async def update_document_status(pool: asyncpg.Pool, document_id: str, status: str) -> None:
    async with pool.acquire() as conn:
        await conn.execute(
            'UPDATE documents SET status = $1::"DocumentStatus", "updatedAt" = now() WHERE id = $2',
            status,
            document_id,
        )


# ─── Search ───────────────────────────────────────────────────────────────────

@dataclass
class ChunkResult:
    document_id: str
    title: str
    chunk_index: int
    content: str
    score: float
    source_url: str = ""
    page_number: int | None = None
    category: str = ""


async def search_similar(
    pool: asyncpg.Pool,
    query_embedding: list[float],
    tenant_id: str,
    top_k: int = 5,
) -> list[ChunkResult]:
    from pgvector.asyncpg import Vector

    async with pool.acquire() as conn:
        rows = await conn.fetch(
            """
            SELECT dc."documentId",
                   d.title,
                   dc."chunkIndex",
                   dc.content,
                   1 - (dc.embedding <=> $1::vector) AS score
            FROM   document_chunks dc
            JOIN   documents d ON d.id = dc."documentId"
            WHERE  dc."tenantId" = $2
              AND  dc.embedding IS NOT NULL
            ORDER  BY dc.embedding <=> $1::vector
            LIMIT  $3
            """,
            Vector(query_embedding),
            tenant_id,
            top_k,
        )
    return [
        ChunkResult(
            document_id=str(r["documentId"]),
            title=r["title"],
            chunk_index=r["chunkIndex"],
            content=r["content"],
            score=float(r["score"]),
        )
        for r in rows
    ]


async def search_similar_hybrid(
    pool: asyncpg.Pool,
    query_embedding: list[float],
    tenant_id: str,
    top_k: int = 6,
    vertical: str = "HEALTHCARE",
) -> list[ChunkResult]:
    """
    Searches both shared_document_chunks (public medical base) AND
    document_chunks (tenant-specific). Returns top_k merged by score.
    Each result has an extra 'source' marker in title: [BASE] or [CLÍNICA].
    """
    from pgvector.asyncpg import Vector

    half_k = max(top_k // 2, 2)

    # Validate tenant_id is a plausible UUID before querying
    import re as _re
    _uuid_re = _re.compile(r'^[0-9a-f-]{32,36}$', _re.I)
    valid_tenant = bool(tenant_id and _uuid_re.match(tenant_id.replace('-', '')))

    try:
        async with pool.acquire() as conn:
            # Tenant-specific chunks (skip if tenant_id invalid)
            tenant_rows = []
            if valid_tenant:
                try:
                    tenant_rows = await conn.fetch(
                        """
                        SELECT dc."documentId",
                               '[CLÍNICA] ' || d.title AS title,
                               dc."chunkIndex",
                               dc.content,
                               1 - (dc.embedding <=> $1::vector) AS score
                        FROM   document_chunks dc
                        JOIN   documents d ON d.id = dc."documentId"
                        WHERE  dc."tenantId" = $2
                          AND  dc.embedding IS NOT NULL
                        ORDER  BY dc.embedding <=> $1::vector
                        LIMIT  $3
                        """,
                        Vector(query_embedding),
                        tenant_id,
                        half_k,
                    )
                except Exception:
                    tenant_rows = []

            # Shared base chunks — filtered by vertical so tenants only see their own domain
            try:
                shared_rows = await conn.fetch(
                    """
                    SELECT sdc."documentId",
                           '[BASE] ' || sd.name AS title,
                           sdc."chunkIndex",
                           sdc."pageNumber",
                           sdc.content,
                           COALESCE(sd."fileUrl", '') AS source_url,
                           sd.category,
                           1 - (sdc.embedding <=> $1::vector) AS score
                    FROM   shared_document_chunks sdc
                    JOIN   shared_documents sd ON sd.id = sdc."documentId"
                    WHERE  sdc.embedding IS NOT NULL
                      AND  sd.vertical = $3::"TenantVertical"
                    ORDER  BY sdc.embedding <=> $1::vector
                    LIMIT  $2
                    """,
                    Vector(query_embedding),
                    half_k,
                    vertical,
                )
            except Exception:
                shared_rows = []

        all_rows = list(tenant_rows) + list(shared_rows)
        all_rows.sort(key=lambda r: r["score"], reverse=True)

        return [
            ChunkResult(
                document_id=str(r["documentId"]),
                title=r["title"],
                chunk_index=r["chunkIndex"],
                content=r["content"],
                score=float(r["score"]),
                source_url=r.get("source_url", "") or "",
                page_number=r.get("pageNumber") or r.get("page_number"),
                category=r.get("category", "") or "",
            )
            for r in all_rows[:top_k]
        ]
    except Exception:
        # Last-resort fallback: return tenant-only results via existing function
        return await search_similar(pool, query_embedding, tenant_id, top_k=top_k)


async def store_shared_chunks(
    pool: asyncpg.Pool,
    document_id: str,
    chunks: list[str],
    embeddings: list[list[float]],
    page_numbers: list[int] | None = None,
) -> int:
    """Stores chunks for a SharedDocument. Returns count stored."""
    from pgvector.asyncpg import Vector
    async with pool.acquire() as conn:
        await conn.execute('DELETE FROM shared_document_chunks WHERE "documentId" = $1', document_id)
        for idx, (chunk, embedding) in enumerate(zip(chunks, embeddings)):
            page_num = page_numbers[idx] if page_numbers and idx < len(page_numbers) else None
            await conn.execute(
                """
                INSERT INTO shared_document_chunks
                  (id, "documentId", "chunkIndex", "pageNumber", content, embedding, "createdAt")
                VALUES
                  (gen_random_uuid(), $1, $2, $3, $4, $5, now())
                """,
                document_id,
                idx,
                page_num,
                chunk,
                Vector(embedding),
            )
        await conn.execute(
            'UPDATE shared_documents SET "chunkCount" = $1, status = \'PROCESSED\'::"DocumentStatus", "updatedAt" = now() WHERE id = $2',
            len(chunks),
            document_id,
        )
    return len(chunks)


# ─── Answer generation ────────────────────────────────────────────────────────

_SYSTEM_PROMPT = """Você é um assistente especializado.
Responda SOMENTE com base nos trechos do documento fornecidos no contexto.
Se o contexto não contiver a resposta, diga: "Não encontrei essa informação nos documentos disponíveis."
Cite os documentos usados ao final da resposta no formato: [Fonte: <título>].
Seja objetivo e claro."""


async def generate_answer(
    query: str,
    chunks: list[ChunkResult],
    api_key: str,
    model: str,
) -> tuple[str, int]:
    client = AsyncOpenAI(api_key=api_key)
    enc = tiktoken.get_encoding("cl100k_base")

    # Build context, respecting token budget
    context_parts: list[str] = []
    tokens_used = 0
    for chunk in chunks:
        part = f"[{chunk.title} — trecho {chunk.chunk_index + 1}]\n{chunk.content}"
        part_tokens = len(enc.encode(part))
        if tokens_used + part_tokens > CHAT_MAX_CONTEXT_TOKENS:
            break
        context_parts.append(part)
        tokens_used += part_tokens

    context = "\n\n---\n\n".join(context_parts)

    response = await client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": _SYSTEM_PROMPT},
            {"role": "user", "content": f"Contexto:\n{context}\n\nPergunta: {query}"},
        ],
        temperature=0.2,
        max_tokens=1024,
    )

    answer = response.choices[0].message.content or ""
    total_tokens = response.usage.total_tokens if response.usage else 0
    return answer, total_tokens
