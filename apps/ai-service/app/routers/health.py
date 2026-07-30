import asyncio
from datetime import datetime, timezone
from fastapi import APIRouter, Response
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest
from app.config import get_settings
from app.database import get_pool
from app.observability import set_dependency_ready

router = APIRouter(tags=["Health"])


async def _database_ready() -> None:
    pool = await get_pool()
    async with pool.acquire() as conn:
        await conn.fetchval("SELECT 1")


@router.get("/health")
async def health():
    settings = get_settings()
    return {
        "status": "ok",
        "service": "ai-service",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "models": {
            "chat": settings.OPENAI_CHAT_MODEL,
            "embedding": settings.OPENAI_EMBEDDING_MODEL,
        },
        "openai_configured": bool(settings.OPENAI_API_KEY),
        "database_configured": bool(settings.DATABASE_URL),
    }


@router.get("/health/live")
async def health_live():
    return {
        "status": "ok",
        "service": "ai-service",
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/health/ready")
async def health_ready(response: Response):
    settings = get_settings()
    checks = {
        "database": {"status": "unavailable"},
        "openai_configuration": {
            "status": "ready" if bool(settings.OPENAI_API_KEY) else "unavailable"
        },
    }
    try:
        if not settings.DATABASE_URL:
            raise RuntimeError("database not configured")
        await asyncio.wait_for(
            _database_ready(),
            timeout=settings.READINESS_TIMEOUT_MS / 1000,
        )
        checks["database"] = {"status": "ready"}
    except Exception:
        checks["database"] = {"status": "unavailable"}
    set_dependency_ready("database", checks["database"]["status"] == "ready")
    set_dependency_ready(
        "openai_configuration",
        checks["openai_configuration"]["status"] == "ready",
    )
    ready = all(check["status"] == "ready" for check in checks.values())
    if not ready:
        response.status_code = 503
    return {
        "status": "ready" if ready else "not_ready",
        "service": "ai-service",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "checks": checks,
    }


@router.get("/metrics")
async def metrics():
    return Response(
        content=generate_latest(),
        media_type=CONTENT_TYPE_LATEST,
        headers={"Cache-Control": "no-store"},
    )


@router.get("/health/rag")
async def health_rag():
    """Check RAG database counts."""
    try:
        pool = await get_pool()
        async with pool.acquire() as conn:
            shared_docs = await conn.fetchval('SELECT COUNT(*) FROM shared_documents')
            shared_chunks = await conn.fetchval('SELECT COUNT(*) FROM shared_document_chunks')
            shared_chunks_with_emb = await conn.fetchval(
                'SELECT COUNT(*) FROM shared_document_chunks WHERE embedding IS NOT NULL'
            )
            tenant_chunks = await conn.fetchval('SELECT COUNT(*) FROM document_chunks')
        return {
            "shared_documents": shared_docs,
            "shared_chunks_total": shared_chunks,
            "shared_chunks_with_embedding": shared_chunks_with_emb,
            "tenant_chunks": tenant_chunks,
        }
    except Exception:
        return {"error": "RAG health check failed"}
