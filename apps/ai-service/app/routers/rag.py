from fastapi import APIRouter, File, Form, HTTPException, UploadFile

from app.config import get_settings
from app.database import get_pool
from app.models.rag import RagQueryRequest, RagQueryResponse, RagSource
from app.security import INTERNAL_ERROR_MESSAGE
from app.services import rag_service
from app.services.verticals.healthcare.agent import renderer as R
from app.services.verticals.healthcare.agent.medical_safety import (
    SafetyDecision,
    evaluate_input,
    evaluate_output,
)

router = APIRouter(tags=["RAG"])


def _safety_reply(decision: SafetyDecision) -> str:
    if decision.action == "mental_health_redirect":
        return R.mental_health_emergency_redirect()
    if decision.action == "emergency_redirect":
        return R.urgent_redirect()
    if decision.action == "clinical_handoff":
        return R.clinical_risk_handoff()
    if decision.action == "security_refusal":
        return R.prompt_injection_refusal()
    return R.medical_advice_refusal(decision.category)


async def _mark_failed_if_owned(
    document_id: str,
    tenant_id: str,
) -> None:
    try:
        pool = await get_pool()
        await rag_service.update_document_status(
            pool,
            document_id,
            tenant_id,
            "FAILED",
        )
    except (rag_service.RagGovernanceError, ValueError):
        # The original error is reported by the caller. A tenant mismatch must
        # never become a second write or disclose document existence.
        pass


@router.post("/index/{document_id}", status_code=200)
async def index_document(
    document_id: str,
    tenant_id: str = Form(...),
    file: UploadFile = File(...),
):
    """Index one current source version after validating tenant ownership."""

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
        document = await rag_service.load_document_for_indexing(
            pool,
            document_id,
            tenant_id,
        )
        await rag_service.update_document_status(
            pool,
            document_id,
            tenant_id,
            "PROCESSING",
        )
        text = rag_service.extract_text(content, mime_type, filename)
        if not text.strip():
            await _mark_failed_if_owned(document_id, tenant_id)
            raise HTTPException(
                status_code=422,
                detail="Could not extract text from document",
            )

        chunks = rag_service.chunk_text(text)
        if not chunks:
            await _mark_failed_if_owned(document_id, tenant_id)
            raise HTTPException(
                status_code=422,
                detail="Document produced no chunks",
            )

        embeddings = await rag_service.embed_texts(
            chunks,
            settings.OPENAI_API_KEY,
            document.embedding_model,
        )
        await rag_service.store_chunks(
            pool,
            document_id,
            tenant_id,
            chunks,
            embeddings,
        )
        return {
            "document_id": document_id,
            "document_version": document.version,
            "chunks": len(chunks),
            "embedding_model": document.embedding_model,
            "chunking_version": document.chunking_version,
            "status": "PROCESSED",
        }
    except HTTPException:
        raise
    except rag_service.DocumentAccessError as exc:
        raise HTTPException(status_code=404, detail="Document not found") from exc
    except rag_service.ContentVersionConflictError as exc:
        await rag_service.update_document_status(
            pool,
            document_id,
            tenant_id,
            "PROCESSED",
        )
        raise HTTPException(
            status_code=409,
            detail="Content changed; create a new document version",
        ) from exc
    except Exception as exc:
        await _mark_failed_if_owned(document_id, tenant_id)
        raise HTTPException(status_code=500, detail=INTERNAL_ERROR_MESSAGE) from exc


@router.post("/query", response_model=RagQueryResponse)
async def query(request: RagQueryRequest):
    """Retrieve and generate with scope, grounding and safety enforcement."""

    settings = get_settings()
    if not settings.OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OpenAI API key not configured")
    if not settings.DATABASE_URL:
        raise HTTPException(status_code=503, detail="Database not configured")

    pre_decision = evaluate_input(request.query)
    if pre_decision.blocks_processing:
        return RagQueryResponse(
            answer=_safety_reply(pre_decision),
            sources=[],
            model="deterministic-medical-safety",
            tokens_used=0,
            grounded=False,
            abstained=True,
            handoff_required=True,
            handoff_reason=f"medical_safety:{pre_decision.reason_code}",
            safety_decision=pre_decision.audit_payload(),
        )

    pool = await get_pool()
    [query_embedding] = await rag_service.embed_texts(
        [request.query],
        settings.OPENAI_API_KEY,
        rag_service.EMBED_MODEL,
    )
    chunks = await rag_service.search_knowledge(
        pool,
        query_embedding,
        request.tenant_id,
        scope=request.knowledge_scope,
        vertical=request.vertical,
        top_k=request.top_k,
        min_relevance=request.min_relevance,
        document_ids=request.document_ids,
    )
    if not chunks:
        return RagQueryResponse(
            answer=rag_service.ABSTENTION_MESSAGE,
            sources=[],
            model=settings.OPENAI_CHAT_MODEL,
            tokens_used=0,
            grounded=False,
            abstained=True,
            handoff_required=True,
            handoff_reason="rag_no_source",
        )

    generation = await rag_service.generate_answer(
        request.query,
        chunks,
        settings.OPENAI_API_KEY,
        settings.OPENAI_CHAT_MODEL,
    )
    output_decision = evaluate_output(generation.answer)
    if output_decision is not None:
        return RagQueryResponse(
            answer=_safety_reply(output_decision),
            sources=[],
            model="deterministic-medical-safety",
            tokens_used=generation.tokens_used,
            grounded=False,
            abstained=True,
            handoff_required=True,
            handoff_reason=f"medical_safety:{output_decision.reason_code}",
            safety_decision=output_decision.audit_payload(),
        )

    cited = set(generation.citation_ids)
    return RagQueryResponse(
        answer=generation.answer,
        sources=[
            RagSource(
                document_id=chunk.document_id,
                title=chunk.title,
                chunk_index=chunk.chunk_index,
                snippet=chunk.content[:300],
                score=chunk.score,
                document_version=chunk.document_version,
                knowledge_scope=chunk.knowledge_scope,
                source_kind=chunk.source_kind,
                citation_id=chunk.citation_id,
                cited=chunk.citation_id in cited,
                source_url=chunk.source_url,
                page_number=chunk.page_number,
                category=chunk.category,
            )
            for chunk in chunks
        ],
        model=settings.OPENAI_CHAT_MODEL,
        tokens_used=generation.tokens_used,
        grounded=generation.grounded,
        abstained=generation.abstained,
        handoff_required=generation.abstained,
        handoff_reason=(
            f"rag_{generation.reason}" if generation.abstained else None
        ),
    )
