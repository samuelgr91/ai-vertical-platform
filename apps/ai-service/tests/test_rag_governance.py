from __future__ import annotations

import asyncio
from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.models.rag import RagQueryRequest
from app.routers import rag as rag_router
from app.services.verticals.healthcare import rag_service
from app.services.verticals.healthcare.agent import rag_generator


def _embedding(axis: int = 0) -> list[float]:
    value = [0.0] * rag_service.EMBED_DIM
    value[axis] = 1.0
    return value


def _chunk(
    *,
    document_id: str = "10000000-0000-0000-0000-000000000001",
    title: str = "FAQ da clínica",
    metadata: dict | None = None,
) -> rag_service.ChunkResult:
    return rag_service.ChunkResult(
        document_id=document_id,
        title=title,
        chunk_index=0,
        content="A recepção funciona de segunda a sexta.",
        score=0.9,
        document_version=2,
        knowledge_scope="ADMINISTRATIVE",
        source_kind="TENANT",
        source_key="20000000-0000-0000-0000-000000000001",
        metadata=metadata,
    )


def test_semantic_chunking_is_deterministic_and_preserves_paragraphs():
    text = (
        "Primeiro parágrafo com uma política administrativa curta.\n\n"
        "Segundo parágrafo com outra informação independente.\n\n"
        "Terceiro parágrafo para completar o documento."
    )
    first = rag_service.chunk_text(text, chunk_tokens=30, overlap=4)
    second = rag_service.chunk_text(text, chunk_tokens=30, overlap=4)

    assert first == second
    assert first
    assert all(chunk.strip() for chunk in first)
    assert all(
        len(rag_service.tiktoken.get_encoding("cl100k_base").encode(chunk)) <= 30
        for chunk in first
    )


def test_long_semantic_units_do_not_emit_overlap_only_chunks():
    enc = rag_service.tiktoken.get_encoding("cl100k_base")
    text = " ".join(f"termo-{index:03d}" for index in range(80))
    tokens = enc.encode(text)
    expected: list[str] = []
    start = 0
    while start < len(tokens):
        end = min(start + 20, len(tokens))
        expected.append(enc.decode(tokens[start:end]).strip())
        if end == len(tokens):
            break
        start = end - 5

    chunks = rag_service.chunk_text(
        text,
        chunk_tokens=20,
        overlap=5,
    )

    assert chunks == expected


@pytest.mark.parametrize(
    ("chunk_tokens", "overlap"),
    [(0, 0), (10, -1), (10, 10), (10, 11)],
)
def test_chunking_rejects_invalid_windows(chunk_tokens: int, overlap: int):
    with pytest.raises(ValueError):
        rag_service.chunk_text(
            "conteúdo",
            chunk_tokens=chunk_tokens,
            overlap=overlap,
        )


def test_administrative_policy_is_tenant_only_and_calibrated():
    policy = rag_service.retrieval_policy(
        rag_service.KnowledgeScope.ADMINISTRATIVE
    )

    assert policy.include_shared is False
    assert policy.top_k == rag_service.ADMIN_TOP_K == 4
    assert policy.min_relevance == rag_service.ADMIN_MIN_RELEVANCE == 0.45


class _FakeAcquire:
    def __init__(self, connection):
        self.connection = connection

    async def __aenter__(self):
        return self.connection

    async def __aexit__(self, *_):
        return False


class _FakeConnection:
    def __init__(self):
        self.sql = ""
        self.arguments = ()

    async def fetch(self, sql, *arguments):
        self.sql = sql
        self.arguments = arguments
        return []


class _FakePool:
    def __init__(self):
        self.connection = _FakeConnection()

    def acquire(self):
        return _FakeAcquire(self.connection)


def test_search_contract_filters_tenant_scope_status_version_and_validity():
    pool = _FakePool()
    tenant_id = str(uuid4())

    result = asyncio.run(
        rag_service.search_knowledge(
            pool,
            _embedding(),
            tenant_id,
            scope=rag_service.KnowledgeScope.ADMINISTRATIVE,
        )
    )

    assert result == []
    sql = pool.connection.sql
    assert 'd."tenantId" = $2' in sql
    assert 'd."knowledgeScope" = $3::"KnowledgeScope"' in sql
    assert "d.status = 'PROCESSED'" in sql
    assert 'd."isCurrent" = true' in sql
    assert 'd."validUntil" > now()' in sql
    assert 'dc."documentVersion" = d.version' in sql
    assert 'dc."embeddingModel" = d."embeddingModel"' in sql
    assert 'd."contactId" IS NULL' in sql
    assert pool.connection.arguments[4] is False


def test_search_rejects_invalid_tenant_without_touching_database():
    pool = _FakePool()
    with pytest.raises(ValueError, match="tenant_id"):
        asyncio.run(
            rag_service.search_knowledge(
                pool,
                _embedding(),
                "not-a-uuid",
                scope=rag_service.KnowledgeScope.ADMINISTRATIVE,
            )
        )
    assert pool.connection.sql == ""


def test_query_embedding_uses_the_governed_model(monkeypatch):
    captured: dict[str, str] = {}

    async def fake_embed(_texts, _api_key, model):
        captured["model"] = model
        return [_embedding()]

    async def fake_pool():
        return object()

    async def fake_search(*_args, **_kwargs):
        return []

    monkeypatch.setattr(
        rag_router,
        "get_settings",
        lambda: SimpleNamespace(
            OPENAI_API_KEY="test-key",
            DATABASE_URL="test-database",
            OPENAI_CHAT_MODEL="test-chat-model",
        ),
    )
    monkeypatch.setattr(rag_router, "get_pool", fake_pool)
    monkeypatch.setattr(rag_router.rag_service, "embed_texts", fake_embed)
    monkeypatch.setattr(rag_router.rag_service, "search_knowledge", fake_search)

    response = asyncio.run(
        rag_router.query(
            RagQueryRequest(
                query="Qual é o horário da recepção?",
                tenant_id=str(uuid4()),
            )
        )
    )

    assert captured["model"] == rag_service.EMBED_MODEL
    assert response.abstained is True
    assert response.handoff_reason == "rag_no_source"


def test_citation_validation_maps_only_known_markers():
    chunks = [_chunk(), replace(_chunk(), document_id=str(uuid4()))]

    assert rag_service.validate_citations("Resposta [S2] e [S1].", chunks) == (
        chunks[1].citation_id,
        chunks[0].citation_id,
    )
    assert rag_service.validate_citations("Sem citação.", chunks) is None
    assert rag_service.validate_citations("Inventada [S3].", chunks) is None


def test_declared_conflict_forces_abstention_without_calling_model():
    chunks = [
        _chunk(metadata={"conflictGroup": "clinic-hours"}),
        replace(
            _chunk(metadata={"conflictGroup": "clinic-hours"}),
            document_id=str(uuid4()),
        ),
    ]
    result = asyncio.run(
        rag_generator.generate_rag_answer(
            question="Abre sábado?",
            chunks=chunks,
            api_key="unused",
        )
    )

    assert result.abstained is True
    assert result.reason == "source_conflict"
    assert result.citation_ids == ()


def test_medical_question_is_blocked_before_rag_generation():
    result = asyncio.run(
        rag_generator.generate_rag_answer(
            question="Essa mancha significa que eu tenho câncer?",
            chunks=[_chunk()],
            api_key="unused",
        )
    )

    assert result.abstained is True
    assert result.reason == "medical_safety_input"
    assert result.safety_decision is not None
    assert result.safety_decision.action == "medical_refusal"


def test_admin_generator_rejects_missing_or_fabricated_citation(monkeypatch):
    class _FakeChat:
        def __init__(self, **_):
            pass

        async def ainvoke(self, _messages):
            return SimpleNamespace(content="A clínica abre às 8h [S9].")

    monkeypatch.setattr(rag_generator, "ChatOpenAI", _FakeChat)
    result = asyncio.run(
        rag_generator.generate_rag_answer(
            question="Que horas abre?",
            chunks=[_chunk()],
            api_key="unused",
        )
    )

    assert result.abstained is True
    assert result.reason == "invalid_or_missing_citation"


def test_admin_generator_renders_only_validated_source_metadata(monkeypatch):
    class _FakeChat:
        def __init__(self, **_):
            pass

        async def ainvoke(self, _messages):
            return SimpleNamespace(
                content="A recepção funciona de segunda a sexta [S1]."
            )

    monkeypatch.setattr(rag_generator, "ChatOpenAI", _FakeChat)
    chunk = _chunk(title="[CLÍNICA] FAQ administrativa")
    result = asyncio.run(
        rag_generator.generate_rag_answer(
            question="Quando funciona a recepção?",
            chunks=[chunk],
            api_key="unused",
        )
    )

    assert result.grounded is True
    assert result.abstained is False
    assert result.citation_ids == (chunk.citation_id,)
    assert "[Fonte: FAQ administrativa, v2]" in result.answer
    assert "[S1]" not in result.answer


def test_store_rejects_partial_embedding_batch_before_database_write():
    with pytest.raises(ValueError, match="counts differ"):
        asyncio.run(
            rag_service.store_chunks(
                _FakePool(),
                str(uuid4()),
                str(uuid4()),
                ["um", "dois"],
                [_embedding()],
            )
        )
