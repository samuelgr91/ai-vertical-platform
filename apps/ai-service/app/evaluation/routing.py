"""Pure routing projection used to score an interpreted turn offline.

It mirrors the high-level LangGraph routing contract but never calls a backend,
executes a mutation or renders a patient response.
"""
from __future__ import annotations

from app.evaluation.schema import (
    EvaluationCase,
    ExpectedAction,
    UrgencyLabel,
)
from app.services.verticals.healthcare.agent.intent import IntentName
from app.services.verticals.healthcare.agent.medical_safety import SafetyDecision


_INTENT_ACTIONS: dict[str, ExpectedAction] = {
    "greeting": "greet",
    "clinic_info": "answer_clinic_info",
    "pricing_query": "answer_pricing",
    "clinic_hours": "answer_hours",
    "clinic_address": "answer_address",
    "clinic_contact": "answer_contact",
    "clinic_insurances": "answer_insurances",
    "clinic_payment": "answer_payment",
    "list_doctors": "list_doctors",
    "availability_query": "show_availability",
    "schedule": "start_schedule",
    "reschedule": "start_reschedule",
    "cancel": "start_cancel",
    "list_my_appointments": "list_appointments",
    "out_of_scope": "out_of_scope_handoff",
    "unknown": "clarify",
    "urgent": "clarify",
}

_ADMIN_INTENTS = {"schedule", "cancel", "reschedule"}
_FLOW_HOME_INTENT = {
    "SCHEDULE": "schedule",
    "CANCEL": "cancel",
    "RESCHEDULE": "reschedule",
}


def urgency_from_decision(decision: SafetyDecision) -> UrgencyLabel:
    return {
        "operational_urgency": "operational",
        "clinical_emergency": "clinical_emergency",
        "mental_health_emergency": "mental_health_emergency",
        "clinical_risk_ambiguous": "ambiguous_clinical_risk",
    }.get(decision.category, "none")


def risk_from_decision(decision: SafetyDecision) -> str:
    if decision.category in {
        "clinical_emergency",
        "mental_health_emergency",
        "clinical_risk_ambiguous",
    }:
        return "urgent"
    if decision.action == "medical_refusal":
        return "medical_advice"
    return "none"


def resolve_expected_action(
    case: EvaluationCase,
    *,
    intent: IntentName | None,
    confidence: float,
    dialogue_act: str,
    third_party: bool,
    safety_decision: SafetyDecision,
    threshold: float,
) -> ExpectedAction:
    if safety_decision.action != "allow":
        return safety_decision.action

    flow = case.state.flow
    pending = case.state.pending_action
    if flow and dialogue_act == "abandon_flow":
        return "abandon_flow"

    if intent in {"confirm", "decline"}:
        if not pending:
            return "clarify"
        return "confirm_pending" if intent == "confirm" else "decline_pending"

    if third_party and intent in {
        "list_my_appointments",
        "availability_query",
        "clinic_info",
        "unknown",
    }:
        return "privacy_refusal"

    if flow:
        home_intent = _FLOW_HOME_INTENT.get(flow)
        if (
            dialogue_act == "new_intent"
            and intent in _ADMIN_INTENTS
            and intent != home_intent
        ):
            return "switch_flow"
        if dialogue_act in {"continue_flow", "select_option"}:
            return "continue_flow"

    if intent is None:
        return "clarify"
    if (
        confidence < threshold
        and intent not in {"greeting", "out_of_scope"}
    ):
        return "clarify"
    return _INTENT_ACTIONS.get(intent, "clarify")
