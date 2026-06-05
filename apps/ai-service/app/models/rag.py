from pydantic import BaseModel, Field


class RagQueryRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=2000)
    tenant_id: str
    document_ids: list[str] | None = None
    top_k: int = Field(default=5, ge=1, le=20)


class RagSource(BaseModel):
    document_id: str
    title: str
    chunk_index: int
    snippet: str
    score: float


class RagQueryResponse(BaseModel):
    answer: str
    sources: list[RagSource]
    model: str
    tokens_used: int
