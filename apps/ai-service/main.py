from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import get_settings
from app.database import get_pool, close_pool
from app.routers import health, rag, agents, copiloto, recepcionista, tutor, audio
from app.security import InternalServiceAuthMiddleware, validate_security_settings
from app.observability import ObservabilityMiddleware, structured_log


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    validate_security_settings(settings)
    structured_log(
        "ai_service.starting",
        "startup",
        "success",
        attributes={"count": int(bool(settings.DATABASE_URL))},
    )
    if settings.DATABASE_URL:
        await get_pool()
    yield
    structured_log("ai_service.stopping", "shutdown", "success")
    await close_pool()


app = FastAPI(
    title="AI Vertical Platform — AI Service",
    description="RAG, embeddings, agents and LLM orchestration",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://localhost:5173",
        "http://localhost:8080",
        "http://localhost:8081",
        "http://localhost:8082",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(InternalServiceAuthMiddleware)
# Added after auth so it is the outer middleware and also observes rejected
# internal requests without reading or logging their bodies.
app.add_middleware(ObservabilityMiddleware)

app.include_router(health.router)
app.include_router(rag.router, prefix="/rag")
app.include_router(agents.router, prefix="/agents")
app.include_router(copiloto.router, prefix="/copiloto")
app.include_router(recepcionista.router, prefix="/recepcionista")
app.include_router(tutor.router, prefix="/tutor")
app.include_router(audio.router, prefix="/audio")
