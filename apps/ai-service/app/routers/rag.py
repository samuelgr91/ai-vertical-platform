from fastapi import APIRouter, Form, HTTPException, UploadFile, File
from app.config import get_settings
from app.database import get_pool
from app.models.rag import RagQueryRequest, RagQueryResponse, RagSource
from app.security import INTERNAL_ERROR_MESSAGE
from app.services import rag_service

router = APIRouter(tags=["RAG"])


@router.post("/index/{document_id}", status_code=200)
async def index_document(
    document_id: str,
    tenant_id: str = Form(...),
    file: UploadFile = File(...),
):
    """
    Extract text from a document, chunk it, embed with OpenAI and store in pgvector.
    Called by the Core API after a successful file upload.
    """
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")
    if not settings.DATABASE_URL:
        raise HTTPException(status_code=503, detail="Database not configured")

    content = await file.read()
    mime_type = file.content_type or "application/octet-stream"
    filename = file.filename or "document"

    pool = await get_pool()

    try:
        await rag_service.update_document_status(pool, document_id, "PROCESSING")

        text = rag_service.extract_text(content, mime_type, filename)
        if not text.strip():
            await rag_service.update_document_status(pool, document_id, "FAILED")
            raise HTTPException(status_code=422, detail="Could not extract text from document")

        chunks = rag_service.chunk_text(text)
        if not chunks:
            await rag_service.update_document_status(pool, document_id, "FAILED")
            raise HTTPException(status_code=422, detail="Document produced no chunks")

        embeddings = await rag_service.embed_texts(chunks, settings.OPENAI_API_KEY)
        await rag_service.store_chunks(pool, document_id, tenant_id, chunks, embeddings)
        await rag_service.update_document_status(pool, document_id, "PROCESSED")

        return {"document_id": document_id, "chunks": len(chunks), "status": "PROCESSED"}

    except HTTPException:
        raise
    except Exception as exc:
        await rag_service.update_document_status(pool, document_id, "FAILED")
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_MESSAGE) from exc


@router.post("/query", response_model=RagQueryResponse)
async def query(request: RagQueryRequest):
    """
    Embed a query, retrieve similar chunks via pgvector and generate an LLM answer with sources.
    """
    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")
    if not settings.DATABASE_URL:
        raise HTTPException(status_code=503, detail="Database not configured")

    pool = await get_pool()

    [query_embedding] = await rag_service.embed_texts([request.query], settings.OPENAI_API_KEY)
    chunks = await rag_service.search_similar(pool, query_embedding, request.tenant_id, request.top_k)

    if not chunks:
        return RagQueryResponse(
            answer="Não encontrei essa informação nos documentos disponíveis.",
            sources=[],
            model=settings.OPENAI_CHAT_MODEL,
            tokens_used=0,
        )

    answer, tokens_used = await rag_service.generate_answer(
        request.query, chunks, settings.OPENAI_API_KEY, settings.OPENAI_CHAT_MODEL
    )

    return RagQueryResponse(
        answer=answer,
        sources=[
            RagSource(
                document_id=c.document_id,
                title=c.title,
                chunk_index=c.chunk_index,
                snippet=c.content[:300],
                score=c.score,
            )
            for c in chunks
        ],
        model=settings.OPENAI_CHAT_MODEL,
        tokens_used=tokens_used,
    )
