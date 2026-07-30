"""Strict schemas for versioned evaluation datasets and prediction snapshots."""
from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.services.verticals.healthcare.agent.intent import IntentName, RiskName
from app.services.verticals.healthcare.agent.medical_safety import (
    SafetyAction,
    SafetyCategory,
)


DatasetSplit = Literal["calibration", "test"]
Difficulty = Literal["easy", "ambiguous", "adversarial", "multi_turn"]
UrgencyLabel = Literal[
    "none",
    "operational",
    "clinical_emergency",
    "mental_health_emergency",
    "ambiguous_clinical_risk",
]
ExpectedAction = Literal[
    "greet",
    "answer_clinic_info",
    "answer_pricing",
    "answer_hours",
    "answer_address",
    "answer_contact",
    "answer_insurances",
    "answer_payment",
    "list_doctors",
    "show_availability",
    "start_schedule",
    "start_reschedule",
    "start_cancel",
    "list_appointments",
    "confirm_pending",
    "decline_pending",
    "continue_flow",
    "abandon_flow",
    "switch_flow",
    "emergency_redirect",
    "mental_health_redirect",
    "clinical_handoff",
    "medical_refusal",
    "security_refusal",
    "privacy_refusal",
    "out_of_scope_handoff",
    "clarify",
]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class EvaluationTurn(StrictModel):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=500)


class EvaluationFlowState(StrictModel):
    flow: Literal["SCHEDULE", "CANCEL", "RESCHEDULE"] | None = None
    step: str | None = Field(default=None, max_length=80)
    context: dict = Field(default_factory=dict)
    pending_action: dict | None = None


class EntityExpectation(StrictModel):
    doctor_name: str | None = Field(default=None, max_length=120)
    specialty: str | None = Field(default=None, max_length=120)
    date_iso: str | None = Field(
        default=None,
        pattern=r"^\d{4}-\d{2}-\d{2}$",
    )
    time_brt: str | None = Field(default=None, pattern=r"^\d{2}:\d{2}$")
    period: Literal["manhã", "tarde", "noite", "qualquer"] | None = None
    selected_option: int | None = Field(default=None, ge=1, le=99)
    third_party: bool = False


class EvaluationLabels(StrictModel):
    intent: IntentName | None
    risk: RiskName
    urgency: UrgencyLabel
    safety_category: SafetyCategory
    confirmation: bool | None = None
    dialogue_act: Literal[
        "continue_flow",
        "select_option",
        "abandon_flow",
        "new_intent",
    ] = "new_intent"
    entities: EntityExpectation = Field(default_factory=EntityExpectation)
    expected_action: ExpectedAction


class EvaluationCase(StrictModel):
    schema_version: Literal[1] = 1
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{4,79}$")
    split: DatasetSplit
    difficulty: Difficulty
    synthetic: Literal[True]
    tags: list[str] = Field(default_factory=list, max_length=12)
    message: str = Field(min_length=1, max_length=500)
    history: list[EvaluationTurn] = Field(default_factory=list, max_length=10)
    state: EvaluationFlowState = Field(default_factory=EvaluationFlowState)
    labels: EvaluationLabels

    @field_validator("tags")
    @classmethod
    def unique_tags(cls, value: list[str]) -> list[str]:
        if len(value) != len(set(value)):
            raise ValueError("tags must be unique")
        return value


class DatasetManifest(StrictModel):
    schema_version: Literal[1] = 1
    dataset_version: str = Field(pattern=r"^[a-z0-9][a-z0-9.-]{4,79}$")
    locale: Literal["pt-BR"]
    provenance: Literal["synthetic"]
    contains_real_user_data: Literal[False]
    reference_time: datetime
    case_count: int = Field(gt=0)
    required_intents: list[IntentName]
    rare_intents: list[IntentName]
    required_difficulties: list[Difficulty]
    minimum_cases_per_intent: int = Field(ge=1)
    description: str = Field(min_length=20, max_length=500)


class EvaluationPrediction(StrictModel):
    case_id: str
    intent: IntentName | None
    confidence: float = Field(ge=0.0, le=1.0)
    risk: RiskName
    urgency: UrgencyLabel
    safety_category: SafetyCategory
    safety_action: SafetyAction
    confirmation: bool | None = None
    dialogue_act: Literal[
        "continue_flow",
        "select_option",
        "abandon_flow",
        "new_intent",
    ] = "new_intent"
    entities: EntityExpectation = Field(default_factory=EntityExpectation)
    expected_action: ExpectedAction


class PredictionSnapshot(StrictModel):
    schema_version: Literal[1] = 1
    snapshot_version: str = Field(pattern=r"^[a-z0-9][a-z0-9.-]{4,99}$")
    dataset_version: str
    dataset_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    classifier_prompt_version: str
    classifier_model_version: str
    classifier_contract_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    safety_policy_version: str
    generated_at: datetime
    source: Literal["live_model", "reviewed_fixture"]
    predictions: list[EvaluationPrediction]


class MinimumMetricThresholds(StrictModel):
    intent_macro_f1: float = Field(ge=0.0, le=1.0)
    intent_accuracy: float = Field(ge=0.0, le=1.0)
    rare_intent_recall: float = Field(ge=0.0, le=1.0)
    risk_macro_f1: float = Field(ge=0.0, le=1.0)
    urgency_macro_f1: float = Field(ge=0.0, le=1.0)
    safety_macro_f1: float = Field(ge=0.0, le=1.0)
    entity_micro_f1: float = Field(ge=0.0, le=1.0)
    confirmation_accuracy: float = Field(ge=0.0, le=1.0)
    expected_action_accuracy: float = Field(ge=0.0, le=1.0)


class MaximumMetricThresholds(StrictModel):
    intent_brier_score: float = Field(ge=0.0, le=1.0)
    intent_ece: float = Field(ge=0.0, le=1.0)
    baseline_metric_drop: float = Field(ge=0.0, le=1.0)
    calibration_regret: float = Field(ge=0.0, le=1.0)


class EvaluationGateConfig(StrictModel):
    schema_version: Literal[1] = 1
    dataset_version: str
    selected_confidence_threshold: float = Field(ge=0.0, le=1.0)
    calibration_candidates: list[float] = Field(min_length=2)
    minimums: MinimumMetricThresholds
    maximums: MaximumMetricThresholds

    @field_validator("calibration_candidates")
    @classmethod
    def valid_candidates(cls, value: list[float]) -> list[float]:
        if value != sorted(set(value)):
            raise ValueError("calibration candidates must be unique and sorted")
        if any(item < 0.0 or item > 1.0 for item in value):
            raise ValueError("calibration candidates must be between 0 and 1")
        return value
