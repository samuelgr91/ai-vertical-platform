"""Real PostgreSQL/pgvector proof for Point 11 retrieval governance.

Run only against the disposable integration database after Prisma migrations:

    python -m pytest -q integration/test_rag_pgvector.py

The fixture uses one transaction and always rolls it back. No OpenAI, Google,
Meta or tenant production data is involved.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from uuid import UUID

import asyncpg
from pgvector.asyncpg import Vector, register_vector

from app.config import get_settings
from app.database import _clean_db_url
from app.services.verticals.healthcare import rag_service


class _BorrowedConnection:
    def __init__(self, connection: asyncpg.Connection):
        self.connection = connection

    async def __aenter__(self):
        return self.connection

    async def __aexit__(self, *_):
        return False


class _SingleConnectionPool:
    def __init__(self, connection: asyncpg.Connection):
        self.connection = connection

    def acquire(self):
        return _BorrowedConnection(self.connection)


def _vector(axis: int) -> Vector:
    values = [0.0] * rag_service.EMBED_DIM
    values[axis] = 1.0
    return Vector(values)


def _query_embedding(axis: int) -> list[float]:
    values = [0.0] * rag_service.EMBED_DIM
    values[axis] = 1.0
    return values


async def _insert_document(
    conn: asyncpg.Connection,
    *,
    document_id: UUID,
    tenant_id: UUID,
    source_key: UUID,
    title: str,
    scope: str,
    version: int = 1,
    is_current: bool = True,
    valid_from: datetime,
    valid_until: datetime | None = None,
    chunk_version: int | None = None,
) -> None:
    await conn.execute(
        """
        INSERT INTO documents (
            id, "tenantId", title, "documentType", status,
            "knowledgeScope", "sourceKey", version, "isCurrent",
            "validFrom", "validUntil", "embeddingModel", "chunkingVersion",
            metadata, "createdAt", "updatedAt"
        )
        VALUES (
            $1, $2, $3, 'txt', 'PROCESSED'::"DocumentStatus",
            $4::"KnowledgeScope", $5, $6, $7, $8, $9,
            $10, $11, '{}'::jsonb, now(), now()
        )
        """,
        document_id,
        tenant_id,
        title,
        scope,
        source_key,
        version,
        is_current,
        valid_from,
        valid_until,
        rag_service.EMBED_MODEL,
        rag_service.CHUNKING_VERSION,
    )
    await conn.execute(
        """
        INSERT INTO document_chunks (
            id, "tenantId", "documentId", "documentVersion", "chunkIndex",
            content, "contentHash", "embeddingModel", "chunkingVersion",
            embedding, "createdAt", "updatedAt"
        )
        VALUES (
            gen_random_uuid(), $1, $2, $3, 0, $4, repeat('a', 64),
            $5, $6, $7, now(), now()
        )
        """,
        tenant_id,
        document_id,
        chunk_version if chunk_version is not None else version,
        f"conteúdo sintético {title}",
        rag_service.EMBED_MODEL,
        rag_service.CHUNKING_VERSION,
        _vector(0),
    )


async def _exercise_real_database() -> None:
    settings = get_settings()
    assert settings.DATABASE_URL, "DATABASE_URL is required for integration"
    pool = await asyncpg.create_pool(
        _clean_db_url(settings.DATABASE_URL),
        min_size=1,
        max_size=1,
        init=register_vector,
    )
    tenant_a = UUID("71000000-0000-0000-0000-000000000001")
    tenant_b = UUID("71000000-0000-0000-0000-000000000002")
    admin_current = UUID("72000000-0000-0000-0000-000000000001")
    clinical_current = UUID("72000000-0000-0000-0000-000000000002")
    shared_current = UUID("73000000-0000-0000-0000-000000000001")
    # Prisma DateTime maps to PostgreSQL TIMESTAMP WITHOUT TIME ZONE.
    now = datetime.utcnow()

    try:
        async with pool.acquire() as conn:
            transaction = conn.transaction()
            await transaction.start()
            try:
                for tenant_id, slug in (
                    (tenant_a, "rag-integration-a"),
                    (tenant_b, "rag-integration-b"),
                ):
                    await conn.execute(
                        """
                        INSERT INTO tenants (
                            id, name, slug, vertical, status, plan,
                            "createdAt", "updatedAt"
                        )
                        VALUES (
                            $1, $2, $3, 'HEALTHCARE'::"TenantVertical",
                            'ACTIVE'::"TenantStatus", 'CLINIC'::"Plan",
                            now(), now()
                        )
                        """,
                        tenant_id,
                        f"Tenant sintético {slug}",
                        slug,
                    )

                await _insert_document(
                    conn,
                    document_id=admin_current,
                    tenant_id=tenant_a,
                    source_key=UUID(
                        "74000000-0000-0000-0000-000000000001"
                    ),
                    title="FAQ administrativa atual",
                    scope="ADMINISTRATIVE",
                    version=2,
                    valid_from=now - timedelta(days=1),
                )
                await _insert_document(
                    conn,
                    document_id=UUID(
                        "72000000-0000-0000-0000-000000000003"
                    ),
                    tenant_id=tenant_b,
                    source_key=UUID(
                        "74000000-0000-0000-0000-000000000003"
                    ),
                    title="FAQ de outro tenant",
                    scope="ADMINISTRATIVE",
                    valid_from=now - timedelta(days=1),
                )
                await _insert_document(
                    conn,
                    document_id=UUID(
                        "72000000-0000-0000-0000-000000000004"
                    ),
                    tenant_id=tenant_a,
                    source_key=UUID(
                        "74000000-0000-0000-0000-000000000004"
                    ),
                    title="FAQ não corrente",
                    scope="ADMINISTRATIVE",
                    is_current=False,
                    valid_from=now - timedelta(days=2),
                )
                await _insert_document(
                    conn,
                    document_id=UUID(
                        "72000000-0000-0000-0000-000000000005"
                    ),
                    tenant_id=tenant_a,
                    source_key=UUID(
                        "74000000-0000-0000-0000-000000000005"
                    ),
                    title="FAQ expirada",
                    scope="ADMINISTRATIVE",
                    valid_from=now - timedelta(days=2),
                    valid_until=now - timedelta(days=1),
                )
                await _insert_document(
                    conn,
                    document_id=UUID(
                        "72000000-0000-0000-0000-000000000006"
                    ),
                    tenant_id=tenant_a,
                    source_key=UUID(
                        "74000000-0000-0000-0000-000000000006"
                    ),
                    title="Chunk de versão antiga",
                    scope="ADMINISTRATIVE",
                    version=2,
                    chunk_version=1,
                    valid_from=now - timedelta(days=1),
                )
                await _insert_document(
                    conn,
                    document_id=clinical_current,
                    tenant_id=tenant_a,
                    source_key=UUID(
                        "74000000-0000-0000-0000-000000000002"
                    ),
                    title="Protocolo clínico do tenant",
                    scope="CLINICAL",
                    valid_from=now - timedelta(days=1),
                )
                await conn.execute(
                    """
                    INSERT INTO shared_documents (
                        id, name, category, vertical, "knowledgeScope",
                        status, "chunkCount", "sourceKey", version,
                        "isCurrent", "validFrom", "embeddingModel",
                        "chunkingVersion", "createdAt", "updatedAt"
                    )
                    VALUES (
                        $1, 'Diretriz clínica sintética', 'TEST',
                        'HEALTHCARE'::"TenantVertical",
                        'CLINICAL'::"KnowledgeScope",
                        'PROCESSED'::"DocumentStatus", 1, $2, 3, true,
                        $3, $4, $5, now(), now()
                    )
                    """,
                    shared_current,
                    UUID("75000000-0000-0000-0000-000000000001"),
                    now - timedelta(days=1),
                    rag_service.EMBED_MODEL,
                    rag_service.SHARED_CHUNKING_VERSION,
                )
                await conn.execute(
                    """
                    INSERT INTO shared_document_chunks (
                        id, "documentId", "documentVersion", "chunkIndex",
                        content, "contentHash", "embeddingModel",
                        "chunkingVersion", embedding, "createdAt"
                    )
                    VALUES (
                        gen_random_uuid(), $1, 3, 0, 'diretriz sintética',
                        repeat('b', 64), $2, $3, $4, now()
                    )
                    """,
                    shared_current,
                    rag_service.EMBED_MODEL,
                    rag_service.SHARED_CHUNKING_VERSION,
                    _vector(0),
                )

                borrowed_pool = _SingleConnectionPool(conn)
                administrative = await rag_service.search_knowledge(
                    borrowed_pool,
                    _query_embedding(0),
                    str(tenant_a),
                    scope=rag_service.KnowledgeScope.ADMINISTRATIVE,
                    top_k=10,
                    min_relevance=0.5,
                )
                assert [item.document_id for item in administrative] == [
                    str(admin_current)
                ]
                assert all(
                    item.source_kind == "TENANT"
                    and item.knowledge_scope == "ADMINISTRATIVE"
                    for item in administrative
                )

                clinical = await rag_service.search_knowledge(
                    borrowed_pool,
                    _query_embedding(0),
                    str(tenant_a),
                    scope=rag_service.KnowledgeScope.CLINICAL,
                    top_k=10,
                    min_relevance=0.5,
                )
                assert {item.document_id for item in clinical} == {
                    str(clinical_current),
                    str(shared_current),
                }
                assert {item.source_kind for item in clinical} == {
                    "TENANT",
                    "SHARED",
                }

                governed_v1 = await rag_service.prepare_tenant_document_version(
                    borrowed_pool,
                    tenant_id=str(tenant_a),
                    title="Fonte administrativa versionada",
                    document_type="txt",
                    scope=rag_service.KnowledgeScope.ADMINISTRATIVE,
                    chunks=["conteúdo administrativo sintético"],
                    metadata={"policy": "v1"},
                )
                identical_retry = (
                    await rag_service.prepare_tenant_document_version(
                        borrowed_pool,
                        tenant_id=str(tenant_a),
                        title="Fonte administrativa versionada",
                        document_type="txt",
                        scope=rag_service.KnowledgeScope.ADMINISTRATIVE,
                        chunks=["conteúdo administrativo sintético"],
                        metadata={"policy": "v1"},
                    )
                )
                governed_v2 = await rag_service.prepare_tenant_document_version(
                    borrowed_pool,
                    tenant_id=str(tenant_a),
                    title="Fonte administrativa versionada",
                    document_type="txt",
                    scope=rag_service.KnowledgeScope.ADMINISTRATIVE,
                    chunks=["conteúdo administrativo sintético"],
                    metadata={"policy": "v2"},
                )

                assert identical_retry.document_id == governed_v1.document_id
                assert identical_retry.version == governed_v1.version == 1
                assert governed_v2.document_id != governed_v1.document_id
                assert governed_v2.version == 2
                version_rows = await conn.fetch(
                    """
                    SELECT version, "isCurrent", metadata
                    FROM documents
                    WHERE "tenantId" = $1
                      AND "sourceKey" = (
                          SELECT "sourceKey"
                          FROM documents
                          WHERE id = $2
                      )
                    ORDER BY version
                    """,
                    tenant_a,
                    UUID(governed_v1.document_id),
                )
                assert [
                    (row["version"], row["isCurrent"])
                    for row in version_rows
                ] == [(1, False), (2, True)]
                assert [
                    rag_service._metadata_dict(row["metadata"])
                    for row in version_rows
                ] == [{"policy": "v1"}, {"policy": "v2"}]
            finally:
                await transaction.rollback()
    finally:
        await pool.close()


def test_real_postgresql_pgvector_enforces_rag_governance():
    asyncio.run(_exercise_real_database())
