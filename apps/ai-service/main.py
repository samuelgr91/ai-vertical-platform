from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import get_settings
from app.database import get_pool, close_pool
from app.routers import health, rag, agents, copiloto, recepcionista, tutor, audio
from app.security import InternalServiceAuthMiddleware, validate_security_settings


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    validate_security_settings(settings)
    print(f"AI Service starting on {settings.AI_SERVICE_HOST}:{settings.AI_SERVICE_PORT}")
    print(f"OpenAI configured: {bool(settings.OPENAI_API_KEY)}")
    print(f"Database configured: {bool(settings.DATABASE_URL)}")
    if settings.DATABASE_URL:
        await get_pool()
        print("Database pool initialized")
    yield
    print("AI Service shutting down")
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

app.include_router(health.router)
app.include_router(rag.router, prefix="/rag")
app.include_router(agents.router, prefix="/agents")
app.include_router(copiloto.router, prefix="/copiloto")
app.include_router(recepcionista.router, prefix="/recepcionista")
app.include_router(tutor.router, prefix="/tutor")
app.include_router(audio.router, prefix="/audio")
