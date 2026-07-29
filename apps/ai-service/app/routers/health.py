from datetime import datetime, timezone
from fastapi import APIRouter
from app.config import get_settings
from app.database import get_pool

router = APIRouter(tags=["Health"])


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
