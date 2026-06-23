"""Operational state for the receptionist state machine.

Every node reads/writes this dict explicitly. No hidden context, no LLM
free-form memory — the machine's progress is fully inspectable.
"""
from __future__ import annotations

from typing import Any, Literal, TypedDict


Intent = Literal[
    "greeting",
    "clinic_info",
    "pricing_query",
    "clinic_hours",
    "clinic_address",
    "clinic_contact",
    "clinic_insurances",
    "clinic_payment",
    "list_doctors",
    "availability_query",
    "schedule",
    "reschedule",
    "cancel",
    "list_my_appointments",
    "confirm",
    "decline",
    "urgent",
    "out_of_scope",
    "unknown",
]

Risk = Literal["none", "urgent", "medical_advice"]

DoctorResolution = Literal["exact", "ambiguous", "none", "by_specialty", "not_required"]


class PendingAction(TypedDict, total=False):
    kind: Literal["schedule", "cancel", "reschedule"]
    payload: dict[str, Any]
    summary: str  # what we showed the patient when asking for confirmation


class AgentState(TypedDict, total=False):
    # ── Input
    message: str
    history: list[dict]
    contact_id: str
    tenant_id: str
    conversation_id: str | None
    api_key: str
    model: str

    # ── Intent / entities (set by classify_intent node)
    intent: Intent
    confidence: float
    risk: Risk
    doctor_name_raw: str | None        # what the patient typed
    specialty_raw: str | None
    date_iso: str | None               # YYYY-MM-DD
    time_brt: str | None               # HH:MM
    period: Literal["manhã", "tarde", "noite", "qualquer", None]
    target_event_id: str | None        # for cancel/reschedule disambiguation
    user_choice: str | None            # patient's pick when we offered options
    affirmative: bool | None           # for confirm/decline replies
    resolved_query: str | None         # message rewritten with pronouns resolved

    # ── Resolved doctor (set by resolve_doctor node)
    resolved_doctor: dict | None       # {id, name, specialty, crm}
    doctor_resolution: DoctorResolution
    doctor_candidates: list[dict]      # for clarify/disambiguation
    all_doctors_cache: list[dict]      # to avoid refetching within a turn

    # ── Tool outputs (set by data-fetching nodes)
    available_slots: list[str]         # ISO UTC strings
    next_available_date: str | None
    my_appointments: list[dict]

    # ── Confirmation flow
    pending_action: PendingAction | None
    confirmed: bool

    # ── Output (set by render/handoff nodes)
    reply: str
    needs_handoff: bool
    handoff_reason: str | None

    # ── Audit
    tool_calls: list[dict]
    trace: list[str]                   # node names visited, in order


def initial_state(
    *,
    message: str,
    history: list[dict],
    contact_id: str,
    tenant_id: str,
    conversation_id: str | None,
    api_key: str,
    model: str,
) -> AgentState:
    return AgentState(
        message=message,
        history=history,
        contact_id=contact_id,
        tenant_id=tenant_id,
        conversation_id=conversation_id,
        api_key=api_key,
        model=model,
        intent="unknown",
        confidence=0.0,
        risk="none",
        doctor_name_raw=None,
        specialty_raw=None,
        date_iso=None,
        time_brt=None,
        period=None,
        target_event_id=None,
        user_choice=None,
        affirmative=None,
        resolved_query=None,
        resolved_doctor=None,
        doctor_resolution="not_required",
        doctor_candidates=[],
        all_doctors_cache=[],
        available_slots=[],
        next_available_date=None,
        my_appointments=[],
        pending_action=None,
        confirmed=False,
        reply="",
        needs_handoff=False,
        handoff_reason=None,
        tool_calls=[],
        trace=[],
    )
