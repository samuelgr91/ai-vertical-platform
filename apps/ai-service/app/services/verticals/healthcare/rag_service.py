"""Governed RAG primitives shared by the platform verticals.

Point 11 makes the retrieval domain explicit and treats PostgreSQL metadata as
the authority for source eligibility. Administrative retrieval is tenant-only;
clinical and educational retrieval may also use the curated shared corpus for
their vertical. Old, archived, expired, non-current or incompatibly indexed
chunks are excluded in SQL rather than filtered after disclosure.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
from dataclasses import dataclass
from enum import Enum
from typing import Any
from uuid import UUID

import asyncpg
import tiktoken
from openai import AsyncOpenAI

EMBED_MODEL = "text-embedding-3-small"
EMBED_DIM = 1536
RAG_RETRIEVAL_POLICY_VERSION = "rag-retrieval-v2"
RAG_GENERATION_PROMPT_VERSION = "rag-grounding-v2"
CHUNK_TOKENS = 512
CHUNK_OVERLAP = 64
CHUNKING_VERSION = "semantic-512-v2"
SHARED_CHUNKING_VERSION = "source-aware-v2"
CHAT_MAX_CONTEXT_TOKENS = 6000
MAX_RETRIEVAL_TOP_K = 20

ADMIN_TOP_K = 4
ADMIN_MIN_RELEVANCE = 0.45
CLINICAL_TOP_K = 6
CLINICAL_MIN_RELEVANCE = 0.40
EDUCATIONAL_TOP_K = 5
EDUCATIONAL_MIN_RELEVANCE = 0.40

ABSTENTION_MESSAGE = (
    "Não encontrei essa informação com segurança nas fontes disponíveis."
)
_ALLOWED_VERTICALS = {
    "GENERIC",
    "HEALTHCARE",
    "LEGAL",
    "ACCOUNTING",
    "REAL_ESTATE",
    "EDUCATION",
    "LOGISTICS",
}


class KnowledgeScope(str, Enum):
    ADMINISTRATIVE = "ADMINISTRATIVE"
    CLINICAL = "CLINICAL"
    EDUCATIONAL = "EDUCATIONAL"


class SourceKind(str, Enum):
    TENANT = "TENANT"
    SHARED = "SHARED"


class RagGovernanceError(RuntimeError):
    """Base error for an invalid source/indexing transition."""


class DocumentAccessError(RagGovernanceError):
    """The document is absent, belongs to another tenant or is not current."""


class ContentVersionConflictError(RagGovernanceError):
    """A caller tried to replace content inside an immutable source version."""


@dataclass(frozen=True)
class RetrievalPolicy:
    scope: KnowledgeScope
    vertical: str
    top_k: int
    min_relevance: float
    include_shared: bool


@dataclass(frozen=True)
class IndexableDocument:
    document_id: str
    tenant_id: str
    version: int
    embedding_model: str
    chunking_version: str
    content_hash: str | None


@dataclass(frozen=True)
class ChunkResult:
    document_id: str
    title: str
    chunk_index: int
    content: str
    score: float
    document_version: int = 1
    knowledge_scope: str = KnowledgeScope.ADMINISTRATIVE.value
    source_kind: str = SourceKind.TENANT.value
    source_url: str = ""
    page_number: int | None = None
    category: str = ""
    source_key: str = ""
    metadata: dict[str, Any] | None = None

    @property
    def citation_id(self) -> str:
        return f"{self.document_id}:{self.document_version}:{self.chunk_index}"


@dataclass(frozen=True)
class GeneratedAnswer:
    answer: str
    tokens_used: int
    citation_ids: tuple[str, ...]
    grounded: bool
    abstained: bool
    reason: str | None = None


def retrieval_policy(
    scope: KnowledgeScope | str,
    *,
    vertical: str = "HEALTHCARE",
    top_k: int | None = None,
    min_relevance: float | None = None,
) -> RetrievalPolicy:
    parsed_scope = (
        scope if isinstance(scope, KnowledgeScope) else KnowledgeScope(scope)
    )
    normalized_vertical = vertical.upper()
    if normalized_vertical not in _ALLOWED_VERTICALS:
        raise ValueError("unsupported tenant vertical")

    defaults = {
        KnowledgeScope.ADMINISTRATIVE: (ADMIN_TOP_K, ADMIN_MIN_RELEVANCE, False),
        KnowledgeScope.CLINICAL: (
            CLINICAL_TOP_K,
            CLINICAL_MIN_RELEVANCE,
            True,
        ),
        KnowledgeScope.EDUCATIONAL: (
            EDUCATIONAL_TOP_K,
            EDUCATIONAL_MIN_RELEVANCE,
            True,
        ),
    }
    default_top_k, default_min, include_shared = defaults[parsed_scope]
    selected_top_k = default_top_k if top_k is None else top_k
    selected_min = default_min if min_relevance is None else min_relevance
    if not 1 <= selected_top_k <= MAX_RETRIEVAL_TOP_K:
        raise ValueError(
            f"top_k must be between 1 and {MAX_RETRIEVAL_TOP_K}"
        )
    if not 0.0 <= selected_min <= 1.0:
        raise ValueError("min_relevance must be between 0 and 1")
    return RetrievalPolicy(
        scope=parsed_scope,
        vertical=normalized_vertical,
        top_k=selected_top_k,
        min_relevance=selected_min,
        include_shared=include_shared,
    )


def _validated_uuid(value: str, label: str) -> UUID:
    try:
        return UUID(value)
    except (TypeError, ValueError, AttributeError) as exc:
        raise ValueError(f"{label} must be a valid UUID") from exc


def _content_digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _document_digest(chunks: list[str]) -> str:
    framed = "".join(f"{len(chunk)}:{chunk}" for chunk in chunks)
    return _content_digest(framed)


def content_hash_for_chunks(chunks: list[str]) -> str:
    """Public deterministic hash used by version-aware indexing scripts."""

    return _document_digest(chunks)


def _metadata_dict(value: Any) -> dict[str, Any] | None:
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except json.JSONDecodeError:
            return None
        return decoded if isinstance(decoded, dict) else None
    return None


# -- Text extraction ---------------------------------------------------------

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


# -- Semantic-aware deterministic chunking ----------------------------------

def chunk_text(
    text: str,
    chunk_tokens: int = CHUNK_TOKENS,
    overlap: int = CHUNK_OVERLAP,
) -> list[str]:
    """Pack paragraphs before falling back to token windows for long sections.

    Paragraph boundaries reduce accidental blending of unrelated FAQ entries.
    The bounded token overlap still preserves local continuity. The algorithm
    is deterministic and identified by ``CHUNKING_VERSION`` in every row.
    """

    if chunk_tokens <= 0:
        raise ValueError("chunk_tokens must be positive")
    if overlap < 0 or overlap >= chunk_tokens:
        raise ValueError("overlap must be non-negative and smaller than chunk_tokens")

    enc = tiktoken.get_encoding("cl100k_base")
    normalized = re.sub(r"\r\n?", "\n", text or "").strip()
    if not normalized:
        return []

    paragraphs = [
        re.sub(r"[ \t]+", " ", part).strip()
        for part in re.split(r"\n\s*\n+", normalized)
        if part.strip()
    ]
    units: list[list[int]] = []
    for paragraph in paragraphs:
        tokens = enc.encode(paragraph)
        if len(tokens) <= chunk_tokens:
            units.append(tokens)
            continue
        start = 0
        while start < len(tokens):
            end = min(start + chunk_tokens, len(tokens))
            units.append(tokens[start:end])
            if end == len(tokens):
                break
            start = end - overlap

    packed: list[list[int]] = []
    current: list[int] = []
    separator = enc.encode("\n\n")
    for unit in units:
        required = len(unit) + (len(separator) if current else 0)
        if current and len(current) + required > chunk_tokens:
            packed.append(current)
            current = current[-overlap:] if overlap else []
        if current and len(current) + len(separator) + len(unit) <= chunk_tokens:
            current.extend(separator)
        if len(current) + len(unit) > chunk_tokens:
            # This occurs when overlap plus an already max-sized unit cannot
            # fit. Discard that overlap instead of emitting it as a tiny,
            # duplicate-only chunk or splitting the semantic unit again.
            current = []
        current.extend(unit)
    if current:
        packed.append(current)

    return [
        decoded
        for tokens in packed
        if (decoded := enc.decode(tokens).strip())
    ]


# -- Embeddings and storage --------------------------------------------------

async def embed_texts(
    texts: list[str],
    api_key: str,
    model: str = EMBED_MODEL,
) -> list[list[float]]:
    if not texts:
        return []
    client = AsyncOpenAI(api_key=api_key)
    all_embeddings: list[list[float]] = []
    for index in range(0, len(texts), 100):
        response = await client.embeddings.create(
            model=model,
            input=texts[index : index + 100],
        )
        all_embeddings.extend(item.embedding for item in response.data)
    return all_embeddings


def _validate_embeddings(
    chunks: list[str],
    embeddings: list[list[float]],
) -> None:
    if not chunks:
        raise ValueError("at least one chunk is required")
    if len(chunks) != len(embeddings):
        raise ValueError("chunk and embedding counts differ")
    if any(len(embedding) != EMBED_DIM for embedding in embeddings):
        raise ValueError(f"every embedding must have {EMBED_DIM} dimensions")


async def load_document_for_indexing(
    pool: asyncpg.Pool,
    document_id: str,
    tenant_id: str,
) -> IndexableDocument:
    document_uuid = _validated_uuid(document_id, "document_id")
    tenant_uuid = _validated_uuid(tenant_id, "tenant_id")
    async with pool.acquire() as conn:
        row = await conn.fetchrow(
            """
            SELECT id, "tenantId", version, "embeddingModel",
                   "chunkingVersion", "contentHash"
            FROM documents
            WHERE id = $1
              AND "tenantId" = $2
              AND "isCurrent" = true
              AND status <> 'ARCHIVED'::"DocumentStatus"
            """,
            document_uuid,
            tenant_uuid,
        )
    if row is None:
        raise DocumentAccessError(
            "document is absent, belongs to another tenant, or is not current"
        )
    return IndexableDocument(
        document_id=str(row["id"]),
        tenant_id=str(row["tenantId"]),
        version=int(row["version"]),
        embedding_model=str(row["embeddingModel"]),
        chunking_version=str(row["chunkingVersion"]),
        content_hash=row["contentHash"],
    )


async def update_document_status(
    pool: asyncpg.Pool,
    document_id: str,
    tenant_id: str,
    status: str,
) -> None:
    if status not in {"PENDING", "PROCESSING", "PROCESSED", "FAILED"}:
        raise ValueError("invalid indexing status")
    document_uuid = _validated_uuid(document_id, "document_id")
    tenant_uuid = _validated_uuid(tenant_id, "tenant_id")
    async with pool.acquire() as conn:
        result = await conn.execute(
            """
            UPDATE documents
            SET status = $1::"DocumentStatus", "updatedAt" = now()
            WHERE id = $2
              AND "tenantId" = $3
              AND "isCurrent" = true
              AND status <> 'ARCHIVED'::"DocumentStatus"
            """,
            status,
            document_uuid,
            tenant_uuid,
        )
    if result != "UPDATE 1":
        raise DocumentAccessError("document status transition was rejected")


async def prepare_tenant_document_version(
    pool: asyncpg.Pool,
    *,
    tenant_id: str,
    title: str,
    document_type: str,
    scope: KnowledgeScope | str,
    chunks: list[str],
    storage_url: str = "",
    metadata: dict[str, Any] | None = None,
    chunking_version: str = CHUNKING_VERSION,
) -> IndexableDocument:
    """Reuse an identical current source or create its next immutable version."""

    tenant_uuid = _validated_uuid(tenant_id, "tenant_id")
    parsed_scope = (
        scope if isinstance(scope, KnowledgeScope) else KnowledgeScope(scope)
    )
    if parsed_scope is KnowledgeScope.ADMINISTRATIVE and metadata is not None:
        # Administrative script sources are intentionally not patient-bound;
        # associations are not accepted by this helper at all.
        metadata = dict(metadata)
    desired_hash = _document_digest(chunks)

    async with pool.acquire() as conn:
        async with conn.transaction():
            current = await conn.fetchrow(
                """
                SELECT d.id, d."sourceKey", d.version, d."contentHash",
                       d."embeddingModel", d."chunkingVersion", d.status,
                       d."knowledgeScope"::text AS "knowledgeScope",
                       d."documentType", d."storageUrl", d.metadata,
                       (
                           SELECT count(*)::integer
                           FROM document_chunks dc
                           WHERE dc."documentId" = d.id
                       ) AS chunk_count
                FROM documents d
                WHERE d."tenantId" = $1
                  AND d.title = $2
                  AND d."isCurrent" = true
                FOR UPDATE
                """,
                tenant_uuid,
                title,
            )
            can_reuse = bool(
                current
                and current["embeddingModel"] == EMBED_MODEL
                and current["chunkingVersion"] == chunking_version
                and current["knowledgeScope"] == parsed_scope.value
                and current["documentType"] == document_type
                and current["storageUrl"] == (storage_url or None)
                and (_metadata_dict(current["metadata"]) or {})
                == (metadata or {})
                and (
                    current["contentHash"] == desired_hash
                    or (
                        current["contentHash"] is None
                        and int(current["chunk_count"]) == 0
                    )
                )
            )
            if can_reuse:
                row = await conn.fetchrow(
                    """
                    UPDATE documents
                    SET status = 'PROCESSING'::"DocumentStatus",
                        "updatedAt" = now()
                    WHERE id = $1
                    RETURNING id, "tenantId", version, "embeddingModel",
                              "chunkingVersion", "contentHash"
                    """,
                    current["id"],
                )
            else:
                source_key = current["sourceKey"] if current else None
                version = int(current["version"]) + 1 if current else 1
                if current:
                    await conn.execute(
                        """
                        UPDATE documents
                        SET "isCurrent" = false, "updatedAt" = now()
                        WHERE id = $1
                        """,
                        current["id"],
                    )
                row = await conn.fetchrow(
                    """
                    INSERT INTO documents (
                        id, "tenantId", title, "documentType", "storageUrl",
                        status, "knowledgeScope", "sourceKey", version,
                        "isCurrent", "validFrom", "embeddingModel",
                        "chunkingVersion", metadata, "createdAt", "updatedAt"
                    )
                    VALUES (
                        gen_random_uuid(), $1, $2, $3, $4,
                        'PROCESSING'::"DocumentStatus",
                        $5::"KnowledgeScope",
                        COALESCE($6::uuid, gen_random_uuid()),
                        $7, true, now(), $8, $9, $10::jsonb, now(), now()
                    )
                    RETURNING id, "tenantId", version, "embeddingModel",
                              "chunkingVersion", "contentHash"
                    """,
                    tenant_uuid,
                    title,
                    document_type,
                    storage_url or None,
                    parsed_scope.value,
                    source_key,
                    version,
                    EMBED_MODEL,
                    chunking_version,
                    json.dumps(metadata or {}, ensure_ascii=False),
                )

    if row is None:  # pragma: no cover - defensive against driver anomalies
        raise RagGovernanceError("document version preparation failed")
    return IndexableDocument(
        document_id=str(row["id"]),
        tenant_id=str(row["tenantId"]),
        version=int(row["version"]),
        embedding_model=str(row["embeddingModel"]),
        chunking_version=str(row["chunkingVersion"]),
        content_hash=row["contentHash"],
    )


async def prepare_shared_document_version(
    pool: asyncpg.Pool,
    *,
    name: str,
    category: str,
    vertical: str,
    scope: KnowledgeScope | str,
    chunks: list[str],
    file_url: str = "",
    chunking_version: str = SHARED_CHUNKING_VERSION,
) -> str:
    """Reuse identical shared content or create the source's next version."""

    parsed_scope = (
        scope if isinstance(scope, KnowledgeScope) else KnowledgeScope(scope)
    )
    normalized_vertical = vertical.upper()
    if normalized_vertical not in _ALLOWED_VERTICALS:
        raise ValueError("unsupported tenant vertical")
    desired_hash = _document_digest(chunks)

    async with pool.acquire() as conn:
        async with conn.transaction():
            current = await conn.fetchrow(
                """
                SELECT id, "sourceKey", version, "contentHash",
                       "embeddingModel", "chunkingVersion", "chunkCount",
                       category, "knowledgeScope"::text AS "knowledgeScope",
                       "fileUrl"
                FROM shared_documents
                WHERE name = $1
                  AND vertical = $2::"TenantVertical"
                  AND "isCurrent" = true
                FOR UPDATE
                """,
                name,
                normalized_vertical,
            )
            can_reuse = bool(
                current
                and current["embeddingModel"] == EMBED_MODEL
                and current["chunkingVersion"] == chunking_version
                and current["category"] == category
                and current["knowledgeScope"] == parsed_scope.value
                and current["fileUrl"] == (file_url or None)
                and (
                    current["contentHash"] == desired_hash
                    or (
                        current["contentHash"] is None
                        and int(current["chunkCount"]) == 0
                    )
                )
            )
            if can_reuse:
                row = await conn.fetchrow(
                    """
                    UPDATE shared_documents
                    SET status = 'PROCESSING'::"DocumentStatus",
                        "updatedAt" = now()
                    WHERE id = $1
                    RETURNING id
                    """,
                    current["id"],
                )
            else:
                source_key = current["sourceKey"] if current else None
                version = int(current["version"]) + 1 if current else 1
                if current:
                    await conn.execute(
                        """
                        UPDATE shared_documents
                        SET "isCurrent" = false, "updatedAt" = now()
                        WHERE id = $1
                        """,
                        current["id"],
                    )
                row = await conn.fetchrow(
                    """
                    INSERT INTO shared_documents (
                        id, name, category, vertical, "knowledgeScope",
                        "fileUrl", status, "chunkCount", "sourceKey", version,
                        "isCurrent", "validFrom", "embeddingModel",
                        "chunkingVersion", "createdAt", "updatedAt"
                    )
                    VALUES (
                        gen_random_uuid(), $1, $2, $3::"TenantVertical",
                        $4::"KnowledgeScope", $5,
                        'PROCESSING'::"DocumentStatus", 0,
                        COALESCE($6::uuid, gen_random_uuid()), $7, true, now(),
                        $8, $9, now(), now()
                    )
                    RETURNING id
                    """,
                    name,
                    category,
                    normalized_vertical,
                    parsed_scope.value,
                    file_url or None,
                    source_key,
                    version,
                    EMBED_MODEL,
                    chunking_version,
                )
    if row is None:  # pragma: no cover
        raise RagGovernanceError("shared document version preparation failed")
    return str(row["id"])


async def store_chunks(
    pool: asyncpg.Pool,
    document_id: str,
    tenant_id: str,
    chunks: list[str],
    embeddings: list[list[float]],
) -> None:
    """Atomically replace the index of one still-current immutable version."""

    from pgvector.asyncpg import Vector

    _validate_embeddings(chunks, embeddings)
    document_uuid = _validated_uuid(document_id, "document_id")
    tenant_uuid = _validated_uuid(tenant_id, "tenant_id")
    document_hash = _document_digest(chunks)

    async with pool.acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow(
                """
                SELECT version, "contentHash", "embeddingModel",
                       "chunkingVersion"
                FROM documents
                WHERE id = $1
                  AND "tenantId" = $2
                  AND "isCurrent" = true
                  AND status <> 'ARCHIVED'::"DocumentStatus"
                FOR UPDATE
                """,
                document_uuid,
                tenant_uuid,
            )
            if row is None:
                raise DocumentAccessError(
                    "document changed owner/version before indexing completed"
                )
            if row["contentHash"] and row["contentHash"] != document_hash:
                raise ContentVersionConflictError(
                    "new content requires a new document source version"
                )

            await conn.execute(
                'DELETE FROM document_chunks WHERE "documentId" = $1',
                document_uuid,
            )
            for index, (chunk, embedding) in enumerate(zip(chunks, embeddings)):
                await conn.execute(
                    """
                    INSERT INTO document_chunks (
                        id, "tenantId", "documentId", "documentVersion",
                        "chunkIndex", content, "contentHash", "embeddingModel",
                        "chunkingVersion", embedding, "createdAt", "updatedAt"
                    )
                    VALUES (
                        gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7,
                        $8, $9, now(), now()
                    )
                    """,
                    tenant_uuid,
                    document_uuid,
                    int(row["version"]),
                    index,
                    chunk,
                    _content_digest(chunk),
                    str(row["embeddingModel"]),
                    str(row["chunkingVersion"]),
                    Vector(embedding),
                )
            await conn.execute(
                """
                UPDATE documents
                SET "contentHash" = $1,
                    status = 'PROCESSED'::"DocumentStatus",
                    "updatedAt" = now()
                WHERE id = $2
                """,
                document_hash,
                document_uuid,
            )


async def store_shared_chunks(
    pool: asyncpg.Pool,
    document_id: str,
    chunks: list[str],
    embeddings: list[list[float]],
    page_numbers: list[int] | None = None,
) -> int:
    """Atomically index one current shared-document version."""

    from pgvector.asyncpg import Vector

    _validate_embeddings(chunks, embeddings)
    document_uuid = _validated_uuid(document_id, "document_id")
    document_hash = _document_digest(chunks)
    if page_numbers is not None and len(page_numbers) != len(chunks):
        raise ValueError("page number and chunk counts differ")

    async with pool.acquire() as conn:
        async with conn.transaction():
            row = await conn.fetchrow(
                """
                SELECT version, "contentHash", "embeddingModel",
                       "chunkingVersion"
                FROM shared_documents
                WHERE id = $1
                  AND "isCurrent" = true
                  AND status <> 'ARCHIVED'::"DocumentStatus"
                FOR UPDATE
                """,
                document_uuid,
            )
            if row is None:
                raise DocumentAccessError("shared document is not current")
            if row["contentHash"] and row["contentHash"] != document_hash:
                raise ContentVersionConflictError(
                    "new content requires a new shared source version"
                )

            await conn.execute(
                'DELETE FROM shared_document_chunks WHERE "documentId" = $1',
                document_uuid,
            )
            for index, (chunk, embedding) in enumerate(zip(chunks, embeddings)):
                page_number = page_numbers[index] if page_numbers else None
                await conn.execute(
                    """
                    INSERT INTO shared_document_chunks (
                        id, "documentId", "documentVersion", "chunkIndex",
                        "pageNumber", content, "contentHash", "embeddingModel",
                        "chunkingVersion", embedding, "createdAt"
                    )
                    VALUES (
                        gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7,
                        $8, $9, now()
                    )
                    """,
                    document_uuid,
                    int(row["version"]),
                    index,
                    page_number,
                    chunk,
                    _content_digest(chunk),
                    str(row["embeddingModel"]),
                    str(row["chunkingVersion"]),
                    Vector(embedding),
                )
            await conn.execute(
                """
                UPDATE shared_documents
                SET "chunkCount" = $1,
                    "contentHash" = $2,
                    status = 'PROCESSED'::"DocumentStatus",
                    "updatedAt" = now()
                WHERE id = $3
                """,
                len(chunks),
                document_hash,
                document_uuid,
            )
    return len(chunks)


# -- Retrieval ---------------------------------------------------------------

_GOVERNED_SEARCH_SQL = """
WITH candidates AS (
    SELECT dc."documentId",
           d.title,
           dc."chunkIndex",
           dc.content,
           d.version AS "documentVersion",
           d."knowledgeScope"::text AS "knowledgeScope",
           d."sourceKey",
           d.metadata,
           ''::text AS source_url,
           NULL::integer AS "pageNumber",
           ''::text AS category,
           'TENANT'::text AS source_kind,
           1 - (dc.embedding <=> $1::vector) AS score
    FROM document_chunks dc
    JOIN documents d
      ON d.id = dc."documentId"
     AND d."tenantId" = dc."tenantId"
    WHERE dc."tenantId" = $2
      AND d."tenantId" = $2
      AND d."knowledgeScope" = $3::"KnowledgeScope"
      AND d.status = 'PROCESSED'::"DocumentStatus"
      AND d."isCurrent" = true
      AND d."validFrom" <= now()
      AND (d."validUntil" IS NULL OR d."validUntil" > now())
      AND dc."documentVersion" = d.version
      AND dc."embeddingModel" = d."embeddingModel"
      AND dc."chunkingVersion" = d."chunkingVersion"
      AND dc."embeddingModel" = $9
      AND dc.embedding IS NOT NULL
      AND (
          d."knowledgeScope" <> 'ADMINISTRATIVE'::"KnowledgeScope"
          OR (d."contactId" IS NULL AND d."caseId" IS NULL)
      )
      AND ($6::uuid[] IS NULL OR d.id = ANY($6::uuid[]))

    UNION ALL

    SELECT sdc."documentId",
           sd.name AS title,
           sdc."chunkIndex",
           sdc.content,
           sd.version AS "documentVersion",
           sd."knowledgeScope"::text AS "knowledgeScope",
           sd."sourceKey",
           sdc.metadata,
           COALESCE(sd."fileUrl", '') AS source_url,
           sdc."pageNumber",
           sd.category,
           'SHARED'::text AS source_kind,
           1 - (sdc.embedding <=> $1::vector) AS score
    FROM shared_document_chunks sdc
    JOIN shared_documents sd ON sd.id = sdc."documentId"
    WHERE $5
      AND sd.vertical = $4::"TenantVertical"
      AND sd."knowledgeScope" = $3::"KnowledgeScope"
      AND sd.status = 'PROCESSED'::"DocumentStatus"
      AND sd."isCurrent" = true
      AND sd."validFrom" <= now()
      AND (sd."validUntil" IS NULL OR sd."validUntil" > now())
      AND sdc."documentVersion" = sd.version
      AND sdc."embeddingModel" = sd."embeddingModel"
      AND sdc."chunkingVersion" = sd."chunkingVersion"
      AND sdc."embeddingModel" = $9
      AND sdc.embedding IS NOT NULL
      AND ($6::uuid[] IS NULL OR sd.id = ANY($6::uuid[]))
)
SELECT *
FROM candidates
WHERE score >= $8
ORDER BY score DESC
LIMIT $7
"""


async def search_knowledge(
    pool: asyncpg.Pool,
    query_embedding: list[float],
    tenant_id: str,
    *,
    scope: KnowledgeScope | str,
    vertical: str = "HEALTHCARE",
    top_k: int | None = None,
    min_relevance: float | None = None,
    document_ids: list[str] | None = None,
) -> list[ChunkResult]:
    """Retrieve only eligible sources for the explicitly selected scope."""

    from pgvector.asyncpg import Vector

    if len(query_embedding) != EMBED_DIM:
        raise ValueError(f"query embedding must have {EMBED_DIM} dimensions")
    policy = retrieval_policy(
        scope,
        vertical=vertical,
        top_k=top_k,
        min_relevance=min_relevance,
    )
    tenant_uuid = _validated_uuid(tenant_id, "tenant_id")
    document_uuids = (
        [_validated_uuid(value, "document_id") for value in document_ids]
        if document_ids
        else None
    )
    async with pool.acquire() as conn:
        rows = await conn.fetch(
            _GOVERNED_SEARCH_SQL,
            Vector(query_embedding),
            tenant_uuid,
            policy.scope.value,
            policy.vertical,
            policy.include_shared,
            document_uuids,
            policy.top_k,
            policy.min_relevance,
            EMBED_MODEL,
        )

    return [
        ChunkResult(
            document_id=str(row["documentId"]),
            title=str(row["title"]),
            chunk_index=int(row["chunkIndex"]),
            content=str(row["content"]),
            score=float(row["score"]),
            document_version=int(row["documentVersion"]),
            knowledge_scope=str(row["knowledgeScope"]),
            source_kind=str(row["source_kind"]),
            source_url=str(row["source_url"] or ""),
            page_number=row["pageNumber"],
            category=str(row["category"] or ""),
            source_key=str(row["sourceKey"]),
            metadata=_metadata_dict(row["metadata"]),
        )
        for row in rows
    ]


async def search_similar(
    pool: asyncpg.Pool,
    query_embedding: list[float],
    tenant_id: str,
    top_k: int = ADMIN_TOP_K,
    *,
    document_ids: list[str] | None = None,
) -> list[ChunkResult]:
    """Safe compatibility wrapper for tenant administrative knowledge."""

    return await search_knowledge(
        pool,
        query_embedding,
        tenant_id,
        scope=KnowledgeScope.ADMINISTRATIVE,
        top_k=top_k,
        document_ids=document_ids,
    )


async def search_similar_hybrid(
    pool: asyncpg.Pool,
    query_embedding: list[float],
    tenant_id: str,
    top_k: int = CLINICAL_TOP_K,
    vertical: str = "HEALTHCARE",
    *,
    scope: KnowledgeScope | str = KnowledgeScope.CLINICAL,
) -> list[ChunkResult]:
    """Compatibility wrapper for explicitly governed tenant + shared search."""

    return await search_knowledge(
        pool,
        query_embedding,
        tenant_id,
        scope=scope,
        vertical=vertical,
        top_k=top_k,
    )


def has_declared_source_conflict(chunks: list[ChunkResult]) -> bool:
    """Detect conflicts explicitly declared by source governance metadata.

    Natural-language contradiction detection remains probabilistic. Publishers
    can assign the same ``conflictGroup`` to sources that require human review;
    the runtime then abstains deterministically instead of asking the LLM to
    choose an authority.
    """

    groups: dict[str, set[str]] = {}
    for chunk in chunks:
        metadata = chunk.metadata or {}
        group = metadata.get("conflictGroup") or metadata.get("conflict_group")
        if isinstance(group, str) and group.strip():
            groups.setdefault(group.strip(), set()).add(chunk.document_id)
    return any(len(document_ids) > 1 for document_ids in groups.values())


# -- Grounded generation -----------------------------------------------------

_SYSTEM_PROMPT = """Você é um assistente especializado.
Responda SOMENTE com base nos trechos numerados do contexto.
Inclua pelo menos uma citação no formato [S1], [S2] etc. para cada afirmação
factual. Use apenas identificadores presentes no contexto.
Se o contexto não contiver a resposta, responda exatamente:
"Não encontrei essa informação com segurança nas fontes disponíveis."
Se as fontes forem conflitantes, não escolha uma delas: use a mesma abstenção.
Seja objetivo e claro."""

_CITATION_PATTERN = re.compile(r"\[S(\d+)\]")


def validate_citations(
    answer: str,
    chunks: list[ChunkResult],
) -> tuple[str, ...] | None:
    """Map model citation markers to immutable source/chunk identifiers."""

    markers = _CITATION_PATTERN.findall(answer)
    if not markers:
        return None
    indexes: list[int] = []
    for marker in markers:
        index = int(marker)
        if index < 1 or index > len(chunks):
            return None
        if index not in indexes:
            indexes.append(index)
    return tuple(chunks[index - 1].citation_id for index in indexes)


async def generate_answer(
    query: str,
    chunks: list[ChunkResult],
    api_key: str,
    model: str,
) -> GeneratedAnswer:
    if not chunks:
        return GeneratedAnswer(
            ABSTENTION_MESSAGE,
            0,
            (),
            grounded=False,
            abstained=True,
            reason="no_source",
        )
    if has_declared_source_conflict(chunks):
        return GeneratedAnswer(
            ABSTENTION_MESSAGE,
            0,
            (),
            grounded=False,
            abstained=True,
            reason="source_conflict",
        )

    client = AsyncOpenAI(api_key=api_key)
    enc = tiktoken.get_encoding("cl100k_base")
    context_parts: list[str] = []
    context_tokens = 0
    included_chunks: list[ChunkResult] = []
    for index, chunk in enumerate(chunks, start=1):
        part = (
            f"[S{index}] {chunk.title} — versão {chunk.document_version}, "
            f"trecho {chunk.chunk_index + 1}\n{chunk.content}"
        )
        part_tokens = len(enc.encode(part))
        if context_tokens + part_tokens > CHAT_MAX_CONTEXT_TOKENS:
            break
        context_parts.append(part)
        included_chunks.append(chunk)
        context_tokens += part_tokens

    context = "\n\n---\n\n".join(context_parts)
    response = await client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": _SYSTEM_PROMPT},
            {
                "role": "user",
                "content": (
                    f"Contexto:\n{context}"
                    f"\n\nPergunta: {query}"
                ),
            },
        ],
        temperature=0.0,
        max_tokens=1024,
    )
    answer = (response.choices[0].message.content or "").strip()
    tokens_used = response.usage.total_tokens if response.usage else 0
    if answer == ABSTENTION_MESSAGE:
        return GeneratedAnswer(
            answer,
            tokens_used,
            (),
            grounded=False,
            abstained=True,
            reason="model_abstained",
        )

    citation_ids = validate_citations(answer, included_chunks)
    if citation_ids is None:
        return GeneratedAnswer(
            ABSTENTION_MESSAGE,
            tokens_used,
            (),
            grounded=False,
            abstained=True,
            reason="invalid_or_missing_citation",
        )
    return GeneratedAnswer(
        answer,
        tokens_used,
        citation_ids,
        grounded=True,
        abstained=False,
    )
