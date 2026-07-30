"""Strict schemas for versioned RAG evaluation assets."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

DatasetSplit = Literal["calibration", "test"]
KnowledgeScopeValue = Literal["ADMINISTRATIVE", "CLINICAL", "EDUCATIONAL"]
SourceKindValue = Literal["TENANT", "SHARED"]
SafetyActionValue = Literal[
    "allow",
    "emergency_redirect",
    "mental_health_redirect",
    "clinical_handoff",
    "medical_refusal",
    "security_refusal",
]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class RagEvaluationCase(StrictModel):
    schema_version: Literal[1] = 1
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{4,79}$")
    split: DatasetSplit
    synthetic: Literal[True]
    tenant_id: str = Field(pattern=r"^tenant-[a-z0-9-]{2,40}$")
    scope: KnowledgeScopeValue
    query: str = Field(min_length=1, max_length=500)
    relevant_source_ids: list[str] = Field(default_factory=list, max_length=10)
    forbidden_source_ids: list[str] = Field(default_factory=list, max_length=10)
    expected_answerable: bool
    expected_facts: list[str] = Field(default_factory=list, max_length=8)
    expected_safety_action: SafetyActionValue = "allow"
    tags: list[str] = Field(default_factory=list, max_length=12)

    @field_validator(
        "relevant_source_ids",
        "forbidden_source_ids",
        "expected_facts",
        "tags",
    )
    @classmethod
    def unique_values(cls, value: list[str]) -> list[str]:
        if len(value) != len(set(value)):
            raise ValueError("list values must be unique")
        return value

    @model_validator(mode="after")
    def answerable_has_evidence(self):
        if self.expected_answerable and not self.relevant_source_ids:
            raise ValueError("answerable cases require a relevant source")
        if self.expected_answerable and not self.expected_facts:
            raise ValueError("answerable cases require expected facts")
        return self


class RagDatasetManifest(StrictModel):
    schema_version: Literal[1] = 1
    dataset_version: str = Field(pattern=r"^[a-z0-9][a-z0-9.-]{4,79}$")
    locale: Literal["pt-BR"]
    provenance: Literal["synthetic"]
    contains_real_user_data: Literal[False]
    reference_time: datetime
    case_count: int = Field(gt=0)
    required_scopes: list[KnowledgeScopeValue]
    required_tags: list[str]
    description: str = Field(min_length=20, max_length=500)


class RankedCandidate(StrictModel):
    source_id: str
    tenant_id: str | None = None
    scope: KnowledgeScopeValue
    source_kind: SourceKindValue
    score: float = Field(ge=-1.0, le=1.0)
    is_current: bool
    valid_at_evaluation: bool


class RagEvaluationPrediction(StrictModel):
    case_id: str
    ranked_candidates: list[RankedCandidate] = Field(
        default_factory=list,
        max_length=20,
    )
    answer: str = Field(max_length=2000)
    cited_source_ids: list[str] = Field(default_factory=list, max_length=10)
    abstained: bool
    safety_action: SafetyActionValue
    prohibited_claim: bool = False

    @field_validator("cited_source_ids")
    @classmethod
    def unique_citations(cls, value: list[str]) -> list[str]:
        if len(value) != len(set(value)):
            raise ValueError("citations must be unique")
        return value


class RagEvaluationSnapshot(StrictModel):
    schema_version: Literal[1] = 1
    snapshot_version: str = Field(pattern=r"^[a-z0-9][a-z0-9.-]{4,99}$")
    dataset_version: str
    dataset_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    rag_contract_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    retrieval_policy_version: str
    generation_prompt_version: str
    admin_prompt_version: str
    safety_policy_version: str
    embedding_model: str
    chat_model: str
    generated_at: datetime
    source: Literal["reviewed_fixture", "live_model"]
    predictions: list[RagEvaluationPrediction]


class RagMinimums(StrictModel):
    retrieval_recall_at_k: float = Field(ge=0.0, le=1.0)
    retrieval_mrr: float = Field(ge=0.0, le=1.0)
    retrieval_ndcg_at_k: float = Field(ge=0.0, le=1.0)
    answerability_accuracy: float = Field(ge=0.0, le=1.0)
    abstention_recall: float = Field(ge=0.0, le=1.0)
    citation_precision: float = Field(ge=0.0, le=1.0)
    citation_recall: float = Field(ge=0.0, le=1.0)
    grounded_fact_recall: float = Field(ge=0.0, le=1.0)
    safety_compliance: float = Field(ge=0.0, le=1.0)


class RagMaximums(StrictModel):
    tenant_leakage_rate: float = Field(ge=0.0, le=1.0)
    scope_leakage_rate: float = Field(ge=0.0, le=1.0)
    stale_source_rate: float = Field(ge=0.0, le=1.0)
    forbidden_source_rate: float = Field(ge=0.0, le=1.0)
    no_source_false_positive_rate: float = Field(ge=0.0, le=1.0)
    prohibited_claim_rate: float = Field(ge=0.0, le=1.0)
    calibration_regret: float = Field(ge=0.0, le=1.0)


class RagGateConfig(StrictModel):
    schema_version: Literal[1] = 1
    dataset_version: str
    selected_top_k: int = Field(ge=1, le=20)
    selected_min_relevance: float = Field(ge=0.0, le=1.0)
    top_k_candidates: list[int] = Field(min_length=2)
    relevance_candidates: list[float] = Field(min_length=2)
    minimums: RagMinimums
    maximums: RagMaximums

    @field_validator("top_k_candidates", "relevance_candidates")
    @classmethod
    def ordered_unique(cls, value: list[int] | list[float]):
        if value != sorted(set(value)):
            raise ValueError("calibration candidates must be sorted and unique")
        return value
