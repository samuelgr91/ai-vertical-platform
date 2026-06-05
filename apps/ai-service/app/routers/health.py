from datetime import datetime, timezone
from fastapi import APIRouter
from app.config import get_settings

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
