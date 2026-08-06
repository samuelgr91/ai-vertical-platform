"""Operational state for the receptionist state machine.

Every node reads/writes this dict explicitly. No hidden context, no LLM
free-form memory — the machine's progress is fully inspectable.
"""
from __future__ import annotations

from typing import Any, Literal, TypedDict

from app.services.verticals.healthcare.agent.medical_safety import (
    SafetyAction,
    SafetyCategory,
    SafetySource,
)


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

# ── Point 2 — incomplete-flow layer ──────────────────────────────────────────
# Names mirror the NestJS enums (AGENT_FLOWS / AGENT_STEPS in
# conversation-agent-state.service.ts). Kept as Literals so mypy catches
# typos before we PUT them to the API.
Flow = Literal["SCHEDULE", "CANCEL", "RESCHEDULE"]
# No AWAITING_TIME: with a date in hand the agent offers concrete slots
# (AWAITING_SLOT_SELECTION) rather than asking for a free-form time, so the
# step was never written. Mirrors AGENT_STEPS in the NestJS service.
Step = Literal[
    "AWAITING_DOCTOR",
    "AWAITING_DATE",
    "AWAITING_SLOT_SELECTION",
    "AWAITING_APPOINTMENT_SELECTION",
    "AWAITING_CONFIRMATION",
]


class FlowContext(TypedDict, total=False):
    """Structured slot values we carry between turns.

    The LLM extracts entities, code puts them here. Nothing else may live in
    context — no free-form chat memory, no clinical notes. If a new field is
    needed, add it here AND to the NestJS AgentFlowContext / DTO.
    """
    doctorId: str
    doctorName: str
    specialtyId: str
    requestedDate: str          # YYYY-MM-DD
    requestedTime: str          # HH:MM (BRT wall clock)
    requestedPeriod: Literal["manhã", "tarde", "noite", "qualquer"]
    appointmentId: str
    offeredDoctors: list[dict]        # [{option:int, doctorId, doctorName}]
    offeredAppointments: list[dict]   # [{option, appointmentId, starts, doctorId, doctorName?}]
    offeredSlots: list[dict]          # [{option, start, end?, doctorId}]
    selectedOption: int
    rescheduleId: str
    appointmentVersion: int
    reservationId: str
    reservationVersion: int
    reservedUntil: str          # ISO UTC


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
    request_id: str
    lock_token: str | None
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
    # How the current turn relates to any in-progress flow. Only steers the
    # graph when active_flow is set — otherwise the intent router runs as
    # before. See intent.IntentResult for the field's semantics.
    dialogue_act: Literal["continue_flow", "select_option", "abandon_flow", "new_intent"]
    selected_option: int | None        # 1-based, only meaningful with dialogue_act=select_option
    third_party_query: bool            # asking about ANOTHER person's data → privacy refusal

    # ── Resolved doctor (set by resolve_doctor node)
    resolved_doctor: dict | None       # {id, name, specialty, crm}
    doctor_resolution: DoctorResolution
    doctor_candidates: list[dict]      # for clarify/disambiguation
    all_doctors_cache: list[dict]      # to avoid refetching within a turn

    # ── Tool outputs (set by data-fetching nodes)
    available_slots: list[str]         # ISO UTC strings
    next_available_date: str | None
    my_appointments: list[dict]
    calendar_notices: list[dict]

    # ── Confirmation flow (pending-action layer, Point 1)
    pending_action: PendingAction | None
    pending_expires_at: str | None     # ISO UTC, mirrors DB expiresAt
    confirmed: bool

    # ── Incomplete-flow layer (Point 2)
    #
    # These four fields are what allows a multi-turn process (schedule,
    # cancel, reschedule) to resume across messages without relying on the
    # LLM re-reading the whole history each turn. Loaded from the API
    # envelope at run_receptionist() entry; persisted at exit.
    active_flow: Flow | None
    current_step: Step | None
    flow_context: FlowContext | None
    flow_expires_at: str | None        # ISO UTC, mirrors DB flowExpiresAt

    # True when the API just told us it cleared an expired layer on this
    # read. Nodes use this to render an "seu processo anterior expirou"
    # reply instead of silently reinterpreting the message in the wrong
    # context. Two booleans so pending vs flow expiries are addressable.
    pending_expired_just_now: bool
    flow_expired_just_now: bool

    # ── Output (set by render/handoff nodes)
    reply: str
    needs_handoff: bool
    handoff_reason: str | None
    # A compensation failed after loading durable state. The service must
    # return the controlled reply/handoff without overwriting that state and
    # losing the reservation reference needed by the worker's next attempt.
    preserve_agent_state: bool

    # ── Point 6 safety decision (codes only; never raw clinical content)
    safety_category: SafetyCategory
    safety_action: SafetyAction
    safety_source: SafetySource
    safety_reason_code: str
    safety_requires_handoff: bool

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
    request_id: str = "direct-call",
    lock_token: str | None = None,
) -> AgentState:
    return AgentState(
        message=message,
        history=history,
        contact_id=contact_id,
        tenant_id=tenant_id,
        conversation_id=conversation_id,
        request_id=request_id,
        lock_token=lock_token,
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
        dialogue_act="new_intent",
        selected_option=None,
        third_party_query=False,
        resolved_doctor=None,
        doctor_resolution="not_required",
        doctor_candidates=[],
        all_doctors_cache=[],
        available_slots=[],
        next_available_date=None,
        my_appointments=[],
        calendar_notices=[],
        pending_action=None,
        pending_expires_at=None,
        confirmed=False,
        active_flow=None,
        current_step=None,
        flow_context=None,
        flow_expires_at=None,
        pending_expired_just_now=False,
        flow_expired_just_now=False,
        reply="",
        needs_handoff=False,
        handoff_reason=None,
        preserve_agent_state=False,
        safety_category="none",
        safety_action="allow",
        safety_source="pre_llm",
        safety_reason_code="NO_SAFETY_SIGNAL",
        safety_requires_handoff=False,
        tool_calls=[],
        trace=[],
    )
