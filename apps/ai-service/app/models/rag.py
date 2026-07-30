from typing import Literal

from pydantic import BaseModel, Field

KnowledgeScopeValue = Literal["ADMINISTRATIVE", "CLINICAL", "EDUCATIONAL"]
TenantVerticalValue = Literal[
    "GENERIC",
    "HEALTHCARE",
    "LEGAL",
    "ACCOUNTING",
    "REAL_ESTATE",
    "EDUCATION",
    "LOGISTICS",
]


class RagQueryRequest(BaseModel):
    query: str = Field(..., min_length=1, max_length=2000)
    tenant_id: str
    document_ids: list[str] | None = None
    knowledge_scope: KnowledgeScopeValue = "ADMINISTRATIVE"
    vertical: TenantVerticalValue = "HEALTHCARE"
    top_k: int | None = Field(default=None, ge=1, le=20)
    min_relevance: float | None = Field(default=None, ge=0.0, le=1.0)


class RagSource(BaseModel):
    document_id: str
    title: str
    chunk_index: int
    snippet: str
    score: float
    document_version: int
    knowledge_scope: KnowledgeScopeValue
    source_kind: Literal["TENANT", "SHARED"]
    citation_id: str
    cited: bool
    source_url: str = ""
    page_number: int | None = None
    category: str = ""


class RagQueryResponse(BaseModel):
    answer: str
    sources: list[RagSource]
    model: str
    tokens_used: int
    grounded: bool
    abstained: bool
    handoff_required: bool
    handoff_reason: str | None = None
    safety_decision: dict[str, str] | None = None
