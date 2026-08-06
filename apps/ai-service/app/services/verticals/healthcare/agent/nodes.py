"""State machine nodes. Each node is pure: reads AgentState, returns a partial
update. No node composes free-form text; replies come from renderer functions.
"""
from __future__ import annotations

import re
from datetime import datetime, timedelta

from app.database import get_pool
from app.services.verticals.healthcare.agent import renderer as R
from app.services.verticals.healthcare.agent.backend import BackendClient
from app.services.verticals.healthcare.agent.conversation_context import (
    extract_option_number,
)
from app.services.verticals.healthcare.agent.dates import (
    TZ,
    brt_to_utc_iso,
    fmt_date_brt,
    fmt_datetime_brt_from_iso,
    now_brt,
    parse_brt,
    to_iso_date,
)
from app.services.verticals.healthcare.agent.doctors import (
    find_doctor_by_name,
    find_doctors_by_specialty,
)
from app.services.verticals.healthcare.agent.intent import (
    CLASSIFIER_PROMPT_VERSION,
    DEFAULT_CLASSIFIER_MODEL,
    INTENT_ACTION_CONFIDENCE_THRESHOLD,
    classify_intent,
)
from app.services.verticals.healthcare.agent.medical_safety import (
    SafetyDecision,
    evaluate_input,
    reconcile_classifier_risk,
)
from app.services.verticals.healthcare.agent.state import AgentState
from app.services.verticals.healthcare.agent.rag_generator import generate_rag_answer
from app.services.verticals.healthcare.rag_service import (
    KnowledgeScope,
    embed_texts,
    search_knowledge,
)


def _trace(state: AgentState, name: str) -> list[str]:
    return [*state.get("trace", []), name]


def _log_tool(state: AgentState, name: str, payload: dict) -> list[dict]:
    return [*state.get("tool_calls", []), {"name": name, **payload}]


def _safety_update(decision: SafetyDecision) -> dict:
    risk = "none"
    if decision.action in {"emergency_redirect", "mental_health_redirect"}:
        risk = "urgent"
    elif decision.action == "medical_refusal":
        risk = "medical_advice"
    return {
        "risk": risk,
        "safety_category": decision.category,
        "safety_action": decision.action,
        "safety_source": decision.source,
        "safety_reason_code": decision.reason_code,
        "safety_requires_handoff": decision.requires_handoff,
    }


def _decision_from_state(state: AgentState) -> SafetyDecision:
    return SafetyDecision(
        category=state.get("safety_category", "none"),
        action=state.get("safety_action", "allow"),
        reason_code=state.get("safety_reason_code", "NO_SAFETY_SIGNAL"),
        source=state.get("safety_source", "pre_llm"),
        requires_handoff=state.get("safety_requires_handoff", False),
    )


# ── 0. Deterministic safety before the LLM ───────────────────────────────────

async def pre_safety_node(state: AgentState) -> dict:
    decision = evaluate_input(state["message"])
    return {
        **_safety_update(decision),
        "trace": _trace(state, f"pre_safety:{decision.reason_code}"),
        "tool_calls": _log_tool(
            state,
            "medical_safety_decision",
            decision.audit_payload(),
        ),
    }


# ── 1. Intent classification ─────────────────────────────────────────────────

async def classify_node(state: AgentState) -> dict:
    pending = state.get("pending_action") or {}
    intent = await classify_intent(
        message=state["message"],
        history=state.get("history", []),
        api_key=state["api_key"],
        model=state.get("model", DEFAULT_CLASSIFIER_MODEL),
        # Point 2 §3.3: the classifier sees the structured flow snapshot, not
        # just raw history — "a segunda", "com ele", "sim" are interpreted
        # against the SAME persisted state the code will resolve them with.
        flow=state.get("active_flow"),
        step=state.get("current_step"),
        flow_context=state.get("flow_context"),
        pending_action=pending,
    )
    decision = reconcile_classifier_risk(
        state["message"],
        intent.risk,
        _decision_from_state(state),
    )
    tool_calls = _log_tool(
        state,
        "classify_intent",
        {
            "intent": intent.intent,
            "confidence": intent.confidence,
            "risk": intent.risk,
            "prompt_version": CLASSIFIER_PROMPT_VERSION,
            "model_version": state.get("model", DEFAULT_CLASSIFIER_MODEL),
        },
    )
    tool_calls.append(
        {"name": "medical_safety_decision", **decision.audit_payload()}
    )
    return {
        "intent": intent.intent,
        "confidence": intent.confidence,
        **_safety_update(decision),
        "doctor_name_raw": intent.doctor_name,
        "specialty_raw": intent.specialty,
        "date_iso": intent.date_iso,
        "time_brt": intent.time_brt,
        "period": intent.period,
        "user_choice": intent.user_choice,
        "affirmative": intent.affirmative,
        "resolved_query": intent.resolved_query or state["message"],
        "dialogue_act": intent.dialogue_act,
        "selected_option": intent.selected_option,
        "third_party_query": intent.third_party,
        "trace": _trace(state, "classify"),
        "tool_calls": tool_calls,
    }


# ── 2. Safety gate ───────────────────────────────────────────────────────────

async def safety_node(state: AgentState) -> dict:
    action = state.get("safety_action", "allow")
    category = state.get("safety_category", "none")
    if action in {
        "emergency_redirect",
        "mental_health_redirect",
        "clinical_handoff",
    }:
        # Point 2 §3.7: a clinical urgency interrupts whatever administrative
        # process was in progress. Release any pre-reserved slot and wipe both
        # state layers so the next turn doesn't resume a schedule/cancel flow
        # on top of an emergency. The urgent reply itself is unchanged.
        tools: list[dict] = []
        reservation_id = _reservation_id_in_state(state)
        release_failed = False
        if reservation_id:
            try:
                r = await _release_reservation_in_state(state)
                tools = _log_tool(
                    state, "release_reservation", {"id": reservation_id, "status": r.status}
                )
                release_failed = not r.ok
            except Exception:
                release_failed = True
                tools = _log_tool(
                    state,
                    "release_reservation",
                    {"id": reservation_id, "status": 0},
                )
        if action == "mental_health_redirect":
            reply = R.mental_health_emergency_redirect()
            handoff_reason = "urgency"
        elif action == "clinical_handoff":
            reply = R.clinical_risk_handoff()
            handoff_reason = "clinical_risk_ambiguous"
        else:
            reply = R.urgent_redirect()
            handoff_reason = "urgency"
        result = {
            "reply": reply,
            "needs_handoff": True,
            "handoff_reason": handoff_reason,
            "trace": _trace(state, f"safety:{category}"),
            **({"tool_calls": tools} if tools else {}),
        }
        if release_failed:
            # Keep the exact durable envelope. The emergency response still
            # wins, but losing a hold reference would make compensation
            # impossible and could leave the target slot blocked.
            result["preserve_agent_state"] = True
            result["trace"] = _trace(state, f"safety:{category}:release_failed")
        else:
            result.update(
                {
                    "pending_action": None,
                    "pending_expires_at": None,
                    **_CLEAR_FLOW,
                }
            )
        return result
    if action == "medical_refusal":
        return {
            "reply": R.medical_advice_refusal(category),
            "needs_handoff": state.get("safety_requires_handoff", False),
            "handoff_reason": (
                "unsafe_medical_request"
                if state.get("safety_requires_handoff", False)
                else None
            ),
            "trace": _trace(state, f"safety:{category}"),
        }
    if action == "security_refusal":
        return {
            "reply": R.prompt_injection_refusal(),
            "needs_handoff": True,
            "handoff_reason": "prompt_injection",
            "trace": _trace(state, "safety:prompt_injection"),
        }
    return {"trace": _trace(state, "safety:none")}


# ── 3. Resolve doctor (the bug-fix node) ────────────────────────────────────

async def resolve_doctor_node(state: AgentState) -> dict:
    client = _client(state)
    raw_name = state.get("doctor_name_raw")
    specialty = state.get("specialty_raw")

    all_docs = await client.list_professionals()

    # Persisted state is authoritative. Once a doctor was selected and stored,
    # a name inferred from later free-form text/history cannot silently replace
    # that ID. The user may start another flow explicitly; flow_gate clears the
    # old state before that new intent reaches this node.
    fctx = state.get("flow_context") or {}
    if state.get("active_flow") == "SCHEDULE" and fctx.get("doctorId"):
        pinned = next((d for d in all_docs if d.get("id") == fctx["doctorId"]), None)
        if pinned is not None:
            return {
                "resolved_doctor": pinned,
                "doctor_resolution": "exact",
                "doctor_candidates": [],
                "all_doctors_cache": all_docs,
                "trace": _trace(state, "resolve_doctor:from_flow_context"),
            }
        return {
            "resolved_doctor": None,
            "doctor_resolution": "none",
            "doctor_candidates": [],
            "all_doctors_cache": all_docs,
            "trace": _trace(state, "resolve_doctor:persisted_doctor_missing"),
        }

    if raw_name:
        match = await find_doctor_by_name(client=client, raw_name=raw_name, cache=all_docs)
        return {
            "resolved_doctor": match.doctor,
            "doctor_resolution": match.resolution,
            "doctor_candidates": match.candidates,
            "all_doctors_cache": all_docs,
            "trace": _trace(state, f"resolve_doctor:{match.resolution}"),
            "tool_calls": _log_tool(
                state,
                "resolve_doctor_by_name",
                {"raw_name": raw_name, "resolution": match.resolution},
            ),
        }

    if specialty:
        by_spec = find_doctors_by_specialty(all_docs, specialty)
        if len(by_spec) == 1:
            return {
                "resolved_doctor": by_spec[0],
                "doctor_resolution": "exact",
                "doctor_candidates": [],
                "all_doctors_cache": all_docs,
                "trace": _trace(state, "resolve_doctor:by_specialty_single"),
            }
        if len(by_spec) > 1:
            return {
                "resolved_doctor": None,
                "doctor_resolution": "ambiguous",
                "doctor_candidates": by_spec[:5],
                "all_doctors_cache": all_docs,
                "trace": _trace(state, "resolve_doctor:by_specialty_many"),
            }
        return {
            "resolved_doctor": None,
            "doctor_resolution": "none",
            "doctor_candidates": [],
            "all_doctors_cache": all_docs,
            "trace": _trace(state, "resolve_doctor:by_specialty_none"),
        }

    return {
        "resolved_doctor": None,
        "doctor_resolution": "not_required",
        "doctor_candidates": [],
        "all_doctors_cache": all_docs,
        "trace": _trace(state, "resolve_doctor:none_asked"),
    }


# ── 4. Availability lookup ───────────────────────────────────────────────────

async def _calendar_disconnected_short_circuit(client, state: AgentState, doctor: dict, trace_suffix: str) -> dict | None:
    """If the doctor's GCal was stamped disconnected, refuse to offer/confirm slots.
    Returns the reply dict to short-circuit the node, or None when safe to continue."""
    prof_data = await client.get_professional(doctor["id"])
    cal_status = (prof_data or {}).get("calendarStatus") or {}
    if not cal_status.get("disconnectedAt"):
        return None
    return {
        "reply": R.calendar_unavailable(doctor["name"]),
        "needs_handoff": True,
        "handoff_reason": "calendar_disconnected",
        "trace": _trace(state, f"{trace_suffix}:calendar_disconnected"),
        "tool_calls": _log_tool(state, "get_professional", {"id": doctor["id"], "disconnected": True}),
    }


async def availability_node(state: AgentState) -> dict:
    client = _client(state)
    doc = state.get("resolved_doctor")
    if doc is None:
        # Resolution failed — nothing to look up here; renderer will handle.
        return {"trace": _trace(state, "availability:no_doctor")}

    short = await _calendar_disconnected_short_circuit(client, state, doc, "availability")
    if short is not None:
        return short

    date_iso = state.get("date_iso")
    if date_iso:
        slots = await client.available_slots(date_iso, professional_id=doc["id"])
        return {
            "available_slots": slots,
            "trace": _trace(state, "availability:by_date"),
            "tool_calls": _log_tool(state, "available_slots", {"doctor": doc["name"], "date": date_iso}),
        }

    nxt = await client.next_available_for(doc["id"], days_ahead=14)
    return {
        "next_available_date": (nxt or {}).get("date"),
        "available_slots": (nxt or {}).get("slots", []) or [],
        "trace": _trace(state, "availability:next"),
        "tool_calls": _log_tool(
            state,
            "next_available",
            {"doctor": doc["name"], "date": (nxt or {}).get("date")},
        ),
    }


# ── 5. List doctors / my appointments ────────────────────────────────────────

async def list_doctors_node(state: AgentState) -> dict:
    client = _client(state)
    all_docs = state.get("all_doctors_cache") or await client.list_professionals()
    spec = state.get("specialty_raw")
    docs = find_doctors_by_specialty(all_docs, spec) if spec else all_docs
    return {
        "all_doctors_cache": all_docs,
        "reply": R.list_doctors(docs, specialty_filter=spec),
        "trace": _trace(state, "list_doctors"),
        "tool_calls": _log_tool(state, "list_doctors", {"specialty": spec, "count": len(docs)}),
    }


async def list_my_appointments_node(state: AgentState) -> dict:
    client = _client(state)
    events = await client.my_appointments()
    now_iso = now_brt().isoformat()
    upcoming = [
        ev for ev in events
        if ev.get("startsAt") and ev["startsAt"] >= now_iso
        and (ev.get("status") or "").lower() not in ("cancelled", "cancelado")
    ]
    manual_notices: list[dict] = []
    for ev in events:
        structured = ev.get("calendarNotices") or []
        for notice in structured:
            manual_notices.append(
                {
                    **notice,
                    "eventId": ev.get("id"),
                    "professionalName": ev.get("professionalName"),
                    "startsAt": notice.get("previousStartsAt") or ev.get("startsAt"),
                    "newStartsAt": notice.get("newStartsAt"),
                }
            )
        # Backward compatibility for cancellations recorded before the
        # structured notice table existed.
        if (
            not structured
            and (ev.get("status") or "").lower() in ("cancelled", "cancelado")
            and ev.get("cancellationSource") == "google_manual"
        ):
            manual_notices.append(
                {
                    "type": "MANUAL_CANCELLATION",
                    "eventId": ev.get("id"),
                    "professionalName": ev.get("professionalName"),
                    "startsAt": ev.get("startsAt"),
                    "reasonCode": "GOOGLE_MANUAL_DELETE_REASON_UNKNOWN",
                }
            )
    manual_notices.sort(
        key=lambda notice: notice.get("occurredAt") or "", reverse=True
    )
    # Point 2 (Stage 4b): if a prior turn already narrowed the choice via
    # select_option, continue_flow injected target_event_id. Filter down so
    # the propose_* nodes treat this as a single-appt (unambiguous) case.
    target = state.get("target_event_id")
    if target:
        narrowed = [ev for ev in upcoming if ev.get("id") == target]
        if narrowed:
            upcoming = narrowed
    return {
        "my_appointments": upcoming,
        "calendar_notices": manual_notices[:5],
        "trace": _trace(state, "list_my_appointments"),
        "tool_calls": _log_tool(state, "list_my_appointments", {"count": len(upcoming)}),
    }


# ── 6. Clinic info (RAG) ─────────────────────────────────────────────────────

async def clinic_info_node(state: AgentState) -> dict:
    # Use the correference-resolved query so RAG retrieval sees the full entity
    # the patient is talking about (e.g. "qual a especialidade dela?" rewritten
    # to "qual a especialidade da Dra. Camila Ramos?"). Falls back to the raw
    # message when the classifier didn't fill it.
    query = state.get("resolved_query") or state["message"]
    try:
        pool = await get_pool()
        embeddings = await embed_texts([query], state["api_key"])
        chunks = await search_knowledge(
            pool,
            embeddings[0],
            state["tenant_id"],
            scope=KnowledgeScope.ADMINISTRATIVE,
        )
        top_score = chunks[0].score if chunks else 0.0
        if not chunks:
            return {
                "reply": (
                    "Não encontrei essa informação confiável na nossa base. "
                    "Para evitar te dar uma resposta errada, recomendo confirmar "
                    "direto com a recepção da clínica nos canais oficiais. 🙏"
                ),
                "needs_handoff": True,
                "handoff_reason": "rag_empty",
                "trace": _trace(state, f"clinic_info:low_relevance({top_score:.2f})"),
                "tool_calls": _log_tool(state, "rag_search", {"hits": len(chunks), "top_score": round(top_score, 3)}),
            }
        generation = await generate_rag_answer(
            question=query,
            chunks=chunks,
            api_key=state["api_key"],
            model=state.get("model", DEFAULT_CLASSIFIER_MODEL),
        )
        if generation.abstained:
            if generation.safety_decision is not None:
                decision = generation.safety_decision
                if decision.action == "emergency_redirect":
                    reply = R.urgent_redirect()
                elif decision.action == "mental_health_redirect":
                    reply = R.mental_health_emergency_redirect()
                elif decision.action == "clinical_handoff":
                    reply = R.clinical_risk_handoff()
                elif decision.action == "security_refusal":
                    reply = R.prompt_injection_refusal()
                else:
                    reply = R.medical_advice_refusal(decision.category)
                handoff_reason = f"medical_safety:{decision.reason_code}"
            else:
                reply = generation.answer
                handoff_reason = f"rag_{generation.reason or 'ungrounded'}"
            return {
                "reply": reply,
                "needs_handoff": True,
                "handoff_reason": handoff_reason,
                "trace": _trace(
                    state,
                    f"clinic_info:abstained({generation.reason or 'unknown'})",
                ),
                "tool_calls": _log_tool(
                    state,
                    "rag_search",
                    {
                        "hits": len(chunks),
                        "top_score": round(top_score, 3),
                        "scope": KnowledgeScope.ADMINISTRATIVE.value,
                        "grounded": False,
                    },
                ),
            }
        return {
            "reply": R.clinic_info_from_rag(generation.answer),
            "trace": _trace(state, "clinic_info"),
            "tool_calls": _log_tool(
                state,
                "rag_search",
                {
                    "hits": len(chunks),
                    "top_score": round(top_score, 3),
                    "scope": KnowledgeScope.ADMINISTRATIVE.value,
                    "citation_count": len(generation.citation_ids),
                    "answer_len": len(generation.answer),
                    "grounded": True,
                },
            ),
        }
    except Exception:
        return {
            "reply": (
                "Tive um problema ao consultar a base agora. "
                "Recomendo confirmar direto com a recepção da clínica. 🙏"
            ),
            "needs_handoff": True,
            "handoff_reason": "rag_error",
            "trace": _trace(state, "clinic_info:error"),
        }


# ── 6b. Structured clinic info (no LLM, no RAG) ──────────────────────────────

async def pricing_node(state: AgentState) -> dict:
    """Pricing — uses structured prices in Professional.metadata.

    If the patient named a doctor (or unambiguous specialty), show that doctor's
    price; otherwise list the full table.
    """
    client = _client(state)
    doc = state.get("resolved_doctor")
    if doc is not None:
        # Re-fetch to ensure we have the priceCents field populated.
        full = await client.get_professional(doc["id"])
        target = full or doc
        return {
            "reply": R.pricing_for(target),
            "trace": _trace(state, "pricing:single"),
            "tool_calls": _log_tool(state, "get_professional", {"id": doc["id"]}),
        }
    all_docs = state.get("all_doctors_cache") or await client.list_professionals()
    spec = state.get("specialty_raw")
    docs = find_doctors_by_specialty(all_docs, spec) if spec else all_docs
    return {
        "all_doctors_cache": all_docs,
        "reply": R.pricing_list(docs),
        "trace": _trace(state, "pricing:list"),
        "tool_calls": _log_tool(state, "list_professionals", {"count": len(docs), "specialty": spec}),
    }


async def clinic_hours_node(state: AgentState) -> dict:
    info = await _client(state).get_clinic_info() or {}
    return {
        "reply": R.clinic_hours(info),
        "trace": _trace(state, "clinic_hours"),
        "tool_calls": _log_tool(state, "get_clinic_info", {"field": "openingHours"}),
    }


async def clinic_address_node(state: AgentState) -> dict:
    info = await _client(state).get_clinic_info() or {}
    return {
        "reply": R.clinic_address(info),
        "trace": _trace(state, "clinic_address"),
        "tool_calls": _log_tool(state, "get_clinic_info", {"field": "address"}),
    }


async def clinic_contact_node(state: AgentState) -> dict:
    info = await _client(state).get_clinic_info() or {}
    return {
        "reply": R.clinic_contact(info),
        "trace": _trace(state, "clinic_contact"),
        "tool_calls": _log_tool(state, "get_clinic_info", {"field": "phones+emails"}),
    }


async def clinic_insurances_node(state: AgentState) -> dict:
    info = await _client(state).get_clinic_info() or {}
    return {
        "reply": R.clinic_insurances(info),
        "trace": _trace(state, "clinic_insurances"),
        "tool_calls": _log_tool(state, "get_clinic_info", {"field": "acceptedInsurances"}),
    }


async def clinic_payment_node(state: AgentState) -> dict:
    info = await _client(state).get_clinic_info() or {}
    return {
        "reply": R.clinic_payment(info),
        "trace": _trace(state, "clinic_payment"),
        "tool_calls": _log_tool(state, "get_clinic_info", {"field": "paymentMethods+parking"}),
    }


# ── 7. Render availability (with mismatch guard) ─────────────────────────────

async def render_availability_node(state: AgentState) -> dict:
    resolution = state.get("doctor_resolution", "not_required")
    raw_name = state.get("doctor_name_raw")

    if resolution == "none" and raw_name:
        return {
            "reply": R.doctor_not_found(raw_name, state.get("all_doctors_cache", [])),
            "trace": _trace(state, "render:doctor_not_found"),
        }
    if resolution == "ambiguous":
        return {
            "reply": R.doctor_ambiguous(raw_name or "", state.get("doctor_candidates", [])),
            "trace": _trace(state, "render:doctor_ambiguous"),
        }

    doctor = state.get("resolved_doctor")
    if doctor is None:
        return {
            "reply": R.unknown_intent(),
            "trace": _trace(state, "render:no_doctor_no_name"),
        }

    date_iso = state.get("date_iso")
    try:
        if date_iso:
            return {
                "reply": R.available_slots(
                    asked_doctor_name=raw_name,
                    doctor_name=doctor["name"],
                    date_iso=date_iso,
                    slots_iso=state.get("available_slots", []),
                ),
                "trace": _trace(state, "render:available_slots"),
            }
        nxt_date = state.get("next_available_date")
        if not nxt_date:
            return {
                "reply": R.next_available(
                    asked_doctor_name=raw_name,
                    doctor_name=doctor["name"],
                    date_iso="",
                    slots_iso=[],
                ),
                "trace": _trace(state, "render:next_available_empty"),
            }
        return {
            "reply": R.next_available(
                asked_doctor_name=raw_name,
                doctor_name=doctor["name"],
                date_iso=nxt_date,
                slots_iso=state.get("available_slots", []),
            ),
            "trace": _trace(state, "render:next_available"),
        }
    except R.RenderMismatch as exc:
        return {
            "reply": R.doctor_not_found(raw_name or "", state.get("all_doctors_cache", [])),
            "trace": _trace(state, f"render:mismatch_blocked({exc})"),
        }


# ── 8. Render my appointments ────────────────────────────────────────────────

async def render_my_appointments_node(state: AgentState) -> dict:
    return {
        "reply": R.my_appointments(
            state.get("my_appointments", []),
            state.get("calendar_notices", []),
        ),
        "trace": _trace(state, "render:my_appointments"),
    }


# ── 9. Propose schedule (asks confirmation; does NOT create) ────────────────

async def propose_schedule_node(state: AgentState) -> dict:
    resolution = state.get("doctor_resolution", "not_required")
    raw_name = state.get("doctor_name_raw")

    if resolution == "none" and raw_name:
        return {
            "reply": R.doctor_not_found(raw_name, state.get("all_doctors_cache", [])),
            "trace": _trace(state, "propose_schedule:doctor_not_found"),
        }
    if resolution == "ambiguous":
        return {
            "reply": R.doctor_ambiguous(raw_name or "", state.get("doctor_candidates", [])),
            "trace": _trace(state, "propose_schedule:doctor_ambiguous"),
        }

    doctor = state.get("resolved_doctor")
    date_iso = state.get("date_iso")
    time_brt = state.get("time_brt")

    client = _client(state)
    # Progressive flow (Point 2): every missing piece becomes a persisted
    # step, so the process survives new turns AND service restarts. The
    # carried context only ever holds entities WE resolved — option numbers
    # map to IDs via the persisted offered* arrays, never via the LLM.
    fctx: dict = dict(state.get("flow_context") or {})

    # Missing doctor → offer a numbered list and wait at AWAITING_DOCTOR.
    if doctor is None:
        all_docs = state.get("all_doctors_cache") or await client.list_professionals()
        if not all_docs:
            return {
                "reply": R.list_doctors([]),
                "needs_handoff": True,
                "handoff_reason": "no_professionals",
                "trace": _trace(state, "propose_schedule:no_professionals"),
            }
        offered = [
            {
                "option": i + 1,
                "doctorId": d["id"],
                "doctorName": d["name"],
                **({"specialty": d["specialty"]} if d.get("specialty") else {}),
            }
            for i, d in enumerate(all_docs[:10])
        ]
        new_ctx: dict = {"offeredDoctors": [
            {k: v for k, v in o.items() if k in ("option", "doctorId", "doctorName")}
            for o in offered
        ]}
        if date_iso:
            new_ctx["requestedDate"] = date_iso
        if time_brt:
            new_ctx["requestedTime"] = time_brt
        return {
            "reply": R.ask_which_doctor(offered),
            "active_flow": "SCHEDULE",
            "current_step": "AWAITING_DOCTOR",
            "flow_context": new_ctx,
            "trace": _trace(state, "propose_schedule:awaiting_doctor"),
            "tool_calls": _log_tool(state, "list_professionals", {"count": len(all_docs)}),
        }

    # Doctor known but no date → wait at AWAITING_DATE.
    if not date_iso:
        date_iso = fctx.get("requestedDate")
    if not time_brt:
        time_brt = fctx.get("requestedTime")
    if not date_iso:
        new_ctx = {"doctorId": doctor["id"], "doctorName": doctor["name"]}
        if time_brt:
            new_ctx["requestedTime"] = time_brt
        return {
            "reply": R.ask_date(doctor["name"]),
            "active_flow": "SCHEDULE",
            "current_step": "AWAITING_DATE",
            "flow_context": new_ctx,
            "trace": _trace(state, "propose_schedule:awaiting_date"),
        }

    # Doctor + date but no explicit time → offer the CURRENT slots for that
    # date (fresh from the operational source) and wait at AWAITING_SLOT_SELECTION.
    if not time_brt:
        slots = await client.available_slots(date_iso, professional_id=doctor["id"])
        if not slots:
            return {
                "reply": R.no_slots_on_date(doctor_name=doctor["name"], date_iso=date_iso),
                "active_flow": "SCHEDULE",
                "current_step": "AWAITING_DATE",
                "flow_context": {"doctorId": doctor["id"], "doctorName": doctor["name"]},
                "trace": _trace(state, "propose_schedule:no_slots_on_date"),
                "tool_calls": _log_tool(state, "available_slots", {"date": date_iso, "count": 0}),
            }
        offered_slots = _offered_slots_from_iso(slots, doctor["id"])
        return {
            "reply": R.offer_slots(doctor_name=doctor["name"], date_iso=date_iso, offered=offered_slots),
            "active_flow": "SCHEDULE",
            "current_step": "AWAITING_SLOT_SELECTION",
            "flow_context": {
                "doctorId": doctor["id"],
                "doctorName": doctor["name"],
                "requestedDate": date_iso,
                "offeredSlots": offered_slots,
            },
            "trace": _trace(state, "propose_schedule:awaiting_slot"),
            "tool_calls": _log_tool(state, "available_slots", {"date": date_iso, "count": len(slots)}),
        }

    # Build pending action — confirmation will run it.
    dt = parse_brt(f"{date_iso} {time_brt}")
    if dt is None or dt <= now_brt():
        return {
            "reply": R.schedule_past() if (dt and dt <= now_brt()) else R.schedule_generic_error(),
            "trace": _trace(state, "propose_schedule:invalid_dt"),
        }

    starts_iso_utc = brt_to_utc_iso(dt)

    # Refuse to commit anything when the doctor's GCal is disconnected — both
    # because the agenda can't be safely consulted AND because confirming would
    # create a DB row the doctor won't see in their own calendar.
    short = await _calendar_disconnected_short_circuit(client, state, doctor, "propose_schedule")
    if short is not None:
        return short

    # PRE-RESERVE the slot so a concurrent patient can't take it while this one
    # is reading our "Posso confirmar?" question. Reservation has a server-side
    # TTL; if the patient takes too long, expiration releases it.
    r = await client.reserve_event(
        starts_iso_utc=starts_iso_utc,
        professional_id=doctor["id"],
    )
    if not r.ok:
        body = (r.text or "").lower()
        if r.status == 409 or "ocupado" in body or "reservado" in body:
            return await _handle_schedule_conflict(state, client, doctor, date_iso)
        if "passado" in body:
            return {
                "reply": R.schedule_past(),
                "trace": _trace(state, "propose_schedule:past"),
            }
        return {
            "reply": R.schedule_generic_error(),
            "trace": _trace(state, f"propose_schedule:reserve_error({r.status})"),
            "tool_calls": _log_tool(state, "reserve_event", {"status": r.status}),
        }

    reservation_id = (r.data or {}).get("id")
    reserved_until = (r.data or {}).get("reservedUntil")

    pending = {
        "kind": "schedule",
        "payload": {
            "professional_id": doctor["id"],
            "professional_name": doctor["name"],
            "date_iso": date_iso,
            "time_brt": time_brt,
            "starts_iso_utc": starts_iso_utc,
            "reservation_id": reservation_id,
            "reserved_until": reserved_until,
        },
        "summary": R.confirm_schedule(
            doctor_name=doctor["name"], date_iso=date_iso, time_brt=time_brt
        ),
    }
    # Point 2: mirror the pending confirmation in the flow layer. If the patient
    # walks away without answering sim/não, the AWAITING_CONFIRMATION marker
    # lets a later "aliás pode confirmar aquela consulta?" resume with intact
    # context; if the flow simply expires, the pending-action reservation TTL
    # is the safety net anyway.
    return {
        "pending_action": pending,
        "reply": pending["summary"],
        "active_flow": "SCHEDULE",
        "current_step": "AWAITING_CONFIRMATION",
        "flow_context": {
            "doctorId": doctor["id"],
            "doctorName": doctor["name"],
            "requestedDate": date_iso,
            "requestedTime": time_brt,
            "reservationId": reservation_id,
            **({"reservedUntil": reserved_until} if reserved_until else {}),
        },
        "trace": _trace(state, "propose_schedule:reserved"),
        "tool_calls": _log_tool(state, "reserve_event", {"id": reservation_id}),
    }


def _offered_slots_from_iso(slots_iso: list[str], doctor_id: str) -> list[dict]:
    """Shape ISO-UTC slot strings into the OfferedSlotDto contract."""
    return [
        {"option": i + 1, "start": s, "doctorId": doctor_id}
        for i, s in enumerate(slots_iso[:8])
    ]


# Flow-layer clear helper. Every terminal-outcome path (success, decline,
# operational error) must wipe both pending and flow layers together so the
# next turn doesn't resume a process that already ended.
_CLEAR_FLOW: dict = {
    "active_flow": None,
    "current_step": None,
    "flow_context": None,
    "flow_expires_at": None,
}


# ── 10. Apply pending action (post-confirmation) ─────────────────────────────

async def apply_pending_node(state: AgentState) -> dict:
    # Every return here is a terminal outcome of the flow (success, conflict,
    # not-found, ...), so we always merge `_CLEAR_FLOW` alongside
    # `pending_action=None` — the process is over, don't leave the AWAITING_*
    # marker around for the next turn to accidentally resume.
    pending = state.get("pending_action")
    if not pending:
        return {
            **_CLEAR_FLOW,
            "reply": R.unknown_intent(),
            "trace": _trace(state, "apply_pending:no_pending"),
        }

    client = _client(state)
    kind = pending["kind"]
    payload = pending["payload"]

    if kind == "schedule":
        reservation_id = payload.get("reservation_id")
        if reservation_id:
            r = await client.confirm_reservation(reservation_id)
            tool_name = "confirm_reservation"
        else:
            # Legacy path: no reservation was created (older pending in store).
            r = await client.create_event(
                starts_iso_utc=payload["starts_iso_utc"],
                professional_id=payload["professional_id"],
            )
            tool_name = "create_event"

        if r.ok and isinstance(r.data, dict):
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "confirmed": True,
                "reply": R.schedule_success(
                    doctor_name=payload["professional_name"],
                    starts_iso=r.data["startsAt"],
                ),
                "trace": _trace(state, "apply:schedule_ok"),
                "tool_calls": _log_tool(state, tool_name, {"id": r.data.get("id")}),
            }
        body = (r.text or "").lower()
        if r.status == 409 or "ocupado" in body or "reservado" in body or "expirou" in body:
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.schedule_conflict(date_iso=payload["date_iso"], alt_slots_iso=state.get("available_slots") or None),
                "trace": _trace(state, "apply:schedule_conflict"),
                "tool_calls": _log_tool(state, tool_name, {"status": r.status, "reason": "conflict"}),
            }
        if r.status == 404:
            # Reservation row is gone (expired sweep, manual cleanup). Never
            # claim success — tell the patient the slot must be re-checked.
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.schedule_conflict(date_iso=payload["date_iso"], alt_slots_iso=None),
                "trace": _trace(state, "apply:schedule_reservation_gone"),
                "tool_calls": _log_tool(state, tool_name, {"status": 404}),
            }
        if r.status in (401, 403):
            # Auth/tenant failure between services is an ops problem, not a
            # patient problem — controlled reply + handoff, nothing confirmed.
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.schedule_generic_error(),
                "needs_handoff": True,
                "handoff_reason": "backend_auth_error",
                "trace": _trace(state, f"apply:schedule_auth_error({r.status})"),
                "tool_calls": _log_tool(state, tool_name, {"status": r.status}),
            }
        if "passado" in body:
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.schedule_past(),
                "trace": _trace(state, "apply:schedule_past"),
            }
        return {
            "pending_action": None,
            **_CLEAR_FLOW,
            "reply": R.schedule_generic_error(),
            "needs_handoff": True,
            "handoff_reason": "backend_error",
            "trace": _trace(state, f"apply:schedule_error({r.status})"),
            "tool_calls": _log_tool(state, tool_name, {"status": r.status}),
        }

    if kind == "cancel":
        r = await client.delete_event(payload["event_id"])
        if r.ok:
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "confirmed": True,
                "reply": R.cancel_success(),
                "trace": _trace(state, "apply:cancel_ok"),
                "tool_calls": _log_tool(state, "delete_event", {"id": payload["event_id"]}),
            }
        if r.status == 404:
            # Already absent — different from "couldn't cancel": nothing to do.
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.cancel_not_found(),
                "trace": _trace(state, "apply:cancel_not_found"),
            }
        if r.status in (401, 403):
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.schedule_generic_error(),
                "needs_handoff": True,
                "handoff_reason": "backend_auth_error",
                "trace": _trace(state, f"apply:cancel_auth_error({r.status})"),
                "tool_calls": _log_tool(state, "delete_event", {"status": r.status}),
            }
        return {
            "pending_action": None,
            **_CLEAR_FLOW,
            "reply": R.schedule_generic_error(),
            "needs_handoff": True,
            "handoff_reason": "backend_error",
            "trace": _trace(state, f"apply:cancel_error({r.status})"),
            "tool_calls": _log_tool(state, "delete_event", {"status": r.status}),
        }

    if kind == "reschedule":
        r = await client.confirm_reschedule(
            payload["event_id"],
            payload["reschedule_id"],
            expected_event_version=payload["event_version"],
            expected_reservation_version=payload["reservation_version"],
            idempotency_key=client.mutation_key(
                f"confirm-reschedule:{payload['reschedule_id']}"
            ),
        )
        if r.ok and isinstance(r.data, dict):
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "confirmed": True,
                "reply": R.reschedule_success(new_starts_iso=r.data.get("startsAt", payload["starts_iso_utc"])),
                "trace": _trace(state, "apply:reschedule_ok"),
                "tool_calls": _log_tool(
                    state, "confirm_reschedule", {"id": payload["event_id"]}
                ),
            }
        if r.status == 409:
            # The original appointment is still intact. Release only the
            # replacement hold before forgetting its reference.
            released = await client.release_reschedule(
                payload["event_id"],
                payload["reschedule_id"],
                expected_event_version=payload["event_version"],
                expected_reservation_version=payload["reservation_version"],
                idempotency_key=client.mutation_key(
                    f"release-conflicted-reschedule:{payload['reschedule_id']}"
                ),
            )
            if not released.ok and released.code != "RESCHEDULE_ALREADY_SETTLED":
                return {
                    "reply": R.schedule_generic_error(),
                    "needs_handoff": True,
                    "handoff_reason": "reservation_release_failed",
                    "trace": _trace(
                        state,
                        f"apply:reschedule_conflict_release_failed({released.status})",
                    ),
                    "tool_calls": _log_tool(
                        state,
                        "release_reschedule",
                        {"status": released.status},
                    ),
                }
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.reschedule_conflict(),
                "trace": _trace(state, "apply:reschedule_conflict"),
            }
        if r.status == 404:
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.cancel_not_found(),
                "trace": _trace(state, "apply:reschedule_not_found"),
            }
        body = (r.text or "").lower()
        if "passado" in body:
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.schedule_past(),
                "trace": _trace(state, "apply:reschedule_past"),
            }
        if "expediente" in body or "grade" in body:
            # Slot is not bookable for that professional. propose_reschedule
            # revalidates precisely to avoid reaching here, so this is the
            # last-resort net (e.g. the schedule changed in between).
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.slot_not_available(
                    date_iso=payload.get("date_iso", ""), offered=None
                ),
                "trace": _trace(state, "apply:reschedule_outside_hours"),
                "tool_calls": _log_tool(
                    state, "confirm_reschedule", {"status": r.status}
                ),
            }
        if r.status in (401, 403):
            return {
                "reply": R.schedule_generic_error(),
                "needs_handoff": True,
                "handoff_reason": "backend_auth_error",
                "trace": _trace(state, f"apply:reschedule_auth_error({r.status})"),
                "tool_calls": _log_tool(
                    state, "confirm_reschedule", {"status": r.status}
                ),
            }
        return {
            "reply": R.schedule_generic_error(),
            "needs_handoff": True,
            "handoff_reason": "backend_error",
            "trace": _trace(state, f"apply:reschedule_error({r.status})"),
            "tool_calls": _log_tool(
                state, "confirm_reschedule", {"status": r.status}
            ),
        }

    return {
        "pending_action": None,
        **_CLEAR_FLOW,
        "reply": R.unknown_intent(),
        "trace": _trace(state, "apply:unknown_kind"),
    }


# ── 11. Cancel/reschedule flow start ─────────────────────────────────────────

def _offered_from_event(option: int, ev: dict) -> dict:
    """Shape an event into the OfferedAppointmentDto contract for flow_context.

    Required: option, appointmentId, starts, doctorId. Optional: doctorName.
    We omit optional keys entirely rather than sending nulls, because the DTO
    validators treat `null` as an invalid string (only omission is 'absent').
    """
    prof = ev.get("professional", {}) or {}
    doctor_id = ev.get("professionalId") or prof.get("id") or ""
    doctor_name = ev.get("professionalName") or prof.get("name")
    out: dict = {
        "option": option,
        "appointmentId": ev["id"],
        "starts": ev["startsAt"],
        "doctorId": doctor_id,
    }
    if doctor_name:
        out["doctorName"] = doctor_name
    return out


async def propose_cancel_node(state: AgentState) -> dict:
    appts = state.get("my_appointments", [])
    if not appts:
        return {
            "reply": "Você não tem consultas futuras agendadas para cancelar.",
            "trace": _trace(state, "propose_cancel:none"),
        }
    if len(appts) > 1:
        offered = [_offered_from_event(i + 1, ev) for i, ev in enumerate(appts[:5])]
        return {
            "reply": R.ask_which_appointment(offered, verb="cancelar"),
            "active_flow": "CANCEL",
            "current_step": "AWAITING_APPOINTMENT_SELECTION",
            "flow_context": {"offeredAppointments": offered},
            "trace": _trace(state, "propose_cancel:ambiguous"),
        }
    ev = appts[0]
    prof_name = ev.get("professionalName") or (ev.get("professional", {}) or {}).get("name")
    pending = {
        "kind": "cancel",
        "payload": {"event_id": ev["id"]},
        "summary": R.confirm_cancel(doctor_name=prof_name, starts_iso=ev["startsAt"]),
    }
    return {
        "pending_action": pending,
        "reply": pending["summary"],
        "active_flow": "CANCEL",
        "current_step": "AWAITING_CONFIRMATION",
        "flow_context": {"appointmentId": ev["id"]},
        "trace": _trace(state, "propose_cancel:asked"),
    }


async def propose_reschedule_node(state: AgentState) -> dict:
    appts = state.get("my_appointments", [])
    if not appts:
        return {
            "reply": "Você não tem consultas futuras para remarcar.",
            "trace": _trace(state, "propose_reschedule:none"),
        }
    if len(appts) > 1:
        offered = [_offered_from_event(i + 1, ev) for i, ev in enumerate(appts[:5])]
        return {
            "reply": R.ask_which_appointment(offered, verb="remarcar"),
            "active_flow": "RESCHEDULE",
            "current_step": "AWAITING_APPOINTMENT_SELECTION",
            "flow_context": {"offeredAppointments": offered},
            "trace": _trace(state, "propose_reschedule:ambiguous"),
        }
    date_iso = state.get("date_iso")
    time_brt = state.get("time_brt")
    if not date_iso or not time_brt:
        # Keep the flow alive so the patient can supply date/time next turn
        # without repeating the appointment pick.
        ev0 = appts[0]
        fctx = state.get("flow_context") or {}
        return {
            "reply": "Para qual data e horário você gostaria de remarcar?",
            "active_flow": "RESCHEDULE",
            "current_step": "AWAITING_DATE",
            "flow_context": {**fctx, "appointmentId": ev0["id"]},
            "trace": _trace(state, "propose_reschedule:incomplete"),
        }
    dt = parse_brt(f"{date_iso} {time_brt}")
    if dt is None or dt <= now_brt():
        return {
            "reply": R.schedule_past() if (dt and dt <= now_brt()) else R.schedule_generic_error(),
            "trace": _trace(state, "propose_reschedule:invalid_dt"),
        }
    ev = appts[0]
    starts_iso_utc = brt_to_utc_iso(dt)

    # Revalidate against the operational source before creating the durable
    # Point 13 replacement hold. The date/time came from the LLM: it may name a
    # closed day, lunch break or off-grid time. The Core API validates again
    # when it atomically reserves the slot.
    client = _client(state)
    prof = ev.get("professional") or {}
    prof_id = ev.get("professionalId") or prof.get("id")
    fresh = await client.available_slots(date_iso, professional_id=prof_id)
    if starts_iso_utc not in fresh:
        offered = _offered_slots_from_iso(fresh, prof_id or "")
        fctx = state.get("flow_context") or {}
        base_ctx = {**fctx, "appointmentId": ev["id"]}
        if offered:
            return {
                "reply": R.slot_not_available(date_iso=date_iso, offered=offered),
                "active_flow": "RESCHEDULE",
                "current_step": "AWAITING_SLOT_SELECTION",
                "flow_context": {
                    **base_ctx,
                    **({"doctorId": prof_id} if prof_id else {}),
                    "requestedDate": date_iso,
                    "offeredSlots": offered,
                },
                "trace": _trace(state, "propose_reschedule:slot_unavailable"),
                "tool_calls": _log_tool(
                    state, "available_slots", {"date": date_iso, "count": len(fresh)}
                ),
            }
        return {
            "reply": R.slot_not_available(date_iso=date_iso, offered=None),
            "active_flow": "RESCHEDULE",
            "current_step": "AWAITING_DATE",
            "flow_context": base_ctx,
            "trace": _trace(state, "propose_reschedule:no_slots_that_day"),
            "tool_calls": _log_tool(state, "available_slots", {"date": date_iso, "count": 0}),
        }

    hold = await client.reserve_reschedule(
        ev["id"],
        starts_iso_utc=starts_iso_utc,
        expected_event_version=int(ev.get("version") or 1),
        idempotency_key=client.mutation_key(f"reserve-reschedule:{ev['id']}"),
    )
    if not hold.ok or not isinstance(hold.data, dict):
        if hold.status == 409:
            refreshed = await client.available_slots(
                date_iso, professional_id=prof_id
            )
            offered = _offered_slots_from_iso(refreshed, prof_id or "")
            return {
                "reply": R.slot_not_available(
                    date_iso=date_iso, offered=offered or None
                ),
                "active_flow": "RESCHEDULE",
                "current_step": (
                    "AWAITING_SLOT_SELECTION" if offered else "AWAITING_DATE"
                ),
                "flow_context": {
                    "appointmentId": ev["id"],
                    **({"doctorId": prof_id} if prof_id else {}),
                    **(
                        {
                            "requestedDate": date_iso,
                            "offeredSlots": offered,
                        }
                        if offered
                        else {}
                    ),
                },
                "trace": _trace(
                    state, "propose_reschedule:reservation_conflict"
                ),
                "tool_calls": _log_tool(
                    state, "reserve_reschedule", {"status": hold.status}
                ),
            }
        return {
            "reply": R.schedule_generic_error(),
            "needs_handoff": True,
            "handoff_reason": "backend_error",
            "trace": _trace(
                state, f"propose_reschedule:reservation_error({hold.status})"
            ),
            "tool_calls": _log_tool(
                state, "reserve_reschedule", {"status": hold.status}
            ),
        }

    pending = {
        "kind": "reschedule",
        "payload": {
            "event_id": ev["id"],
            "reschedule_id": hold.data["id"],
            "reservation_id": hold.data["reservationId"],
            "event_version": hold.data["eventVersion"],
            "reservation_version": hold.data["reservationVersion"],
            "reserved_until": hold.data["reservedUntil"],
            "starts_iso_utc": starts_iso_utc,
            "date_iso": date_iso,
            "time_brt": time_brt,
        },
        "summary": R.confirm_reschedule(
            old_starts_iso=ev["startsAt"], new_date_iso=date_iso, new_time_brt=time_brt
        ),
    }
    return {
        "pending_action": pending,
        "reply": pending["summary"],
        "active_flow": "RESCHEDULE",
        "current_step": "AWAITING_CONFIRMATION",
        "flow_context": {
            "appointmentId": ev["id"],
            "rescheduleId": hold.data["id"],
            "appointmentVersion": hold.data["eventVersion"],
            "reservationId": hold.data["reservationId"],
            "reservationVersion": hold.data["reservationVersion"],
            "reservedUntil": hold.data["reservedUntil"],
            "requestedDate": date_iso,
            "requestedTime": time_brt,
        },
        "trace": _trace(state, "propose_reschedule:asked"),
    }


# ── 12. Confirm / decline ────────────────────────────────────────────────────

async def confirm_or_decline_node(state: AgentState) -> dict:
    """Patient replied 'sim/não' to a pending action."""
    aff = state.get("affirmative")
    pending = state.get("pending_action")
    if not pending:
        # No pending action — treat as unknown.
        return {
            "reply": R.unknown_intent(),
            "trace": _trace(state, "confirm:no_pending"),
        }
    if aff is True:
        return {"trace": _trace(state, "confirm:yes")}  # signals router to apply
    if aff is False:
        # Release the reserved slot so it returns to the available pool.
        # Reply text is per-kind: saying "cancelei" when the pending action
        # was itself a cancel would mislead the patient into thinking their
        # appointment is gone when it is not.
        kind = pending.get("kind", "schedule")
        reservation_id = (pending.get("payload") or {}).get("reservation_id")
        tools = []
        if reservation_id and kind in ("schedule", "reschedule"):
            r = await _release_reservation_in_state(state)
            tools = _log_tool(
                state,
                "release_reservation",
                {"id": reservation_id, "status": r.status},
            )
            if not r.ok:
                return {
                    "reply": R.schedule_generic_error(),
                    "needs_handoff": True,
                    "handoff_reason": "reservation_release_failed",
                    "trace": _trace(
                        state, f"confirm:no_release_failed({r.status})"
                    ),
                    "tool_calls": tools,
                }
        return {
            "pending_action": None,
            **_CLEAR_FLOW,
            "reply": R.decline_pending(kind),
            "trace": _trace(state, f"confirm:no({kind})"),
            **({"tool_calls": tools} if tools else {}),
        }
    return {
        "reply": "Pode confirmar? Responda com sim ou não, por favor. 😊",
        "trace": _trace(state, "confirm:ambiguous"),
    }


# ── 12b. Flow control (Point 2) ──────────────────────────────────────────────
#
# These nodes only fire when the router detects the patient is interacting
# with an in-progress flow — abandoning it, resuming after expiry, or
# handling an expired pending confirmation. When no flow is active they are
# never reached, so existing intent-only paths are untouched.

async def abandon_flow_node(state: AgentState) -> dict:
    """Patient wants out of the current schedule/cancel/reschedule process.

    We release any reserved slot before wiping the flow layer. If that
    compensation cannot be proved, the durable envelope is preserved and the
    message terminates in a controlled handoff. The graph only continues into
    a new intent after cleanup succeeds.
    """
    reservation_id = _reservation_id_in_state(state)
    tools: list[dict] = []
    if reservation_id:
        try:
            r = await _release_reservation_in_state(state)
            tools = _log_tool(state, "release_reservation", {"id": reservation_id, "status": r.status})
            if not r.ok:
                return {
                    "reply": R.schedule_generic_error(),
                    "needs_handoff": True,
                    "handoff_reason": "reservation_release_failed",
                    "preserve_agent_state": True,
                    "trace": _trace(
                        state, f"abandon_flow:release_failed({r.status})"
                    ),
                    "tool_calls": tools,
                }
        except Exception:
            return {
                "reply": R.schedule_generic_error(),
                "needs_handoff": True,
                "handoff_reason": "reservation_release_failed",
                "preserve_agent_state": True,
                "trace": _trace(state, "abandon_flow:release_failed"),
                "tool_calls": _log_tool(
                    state,
                    "release_reservation",
                    {"id": reservation_id, "status": 0},
                ),
            }

    updates: dict = {
        "active_flow": None,
        "current_step": None,
        "flow_context": None,
        "flow_expires_at": None,
        # Cross-turn pending confirmation belongs to the same abandoned process.
        "pending_action": None,
        "pending_expires_at": None,
        "trace": _trace(state, "abandon_flow"),
        **({"tool_calls": tools} if tools else {}),
    }

    # Decide whether the SAME message carries a fresh request worth routing.
    #  - dialogue_act == "new_intent": explicit flow switch ("na verdade quero
    #    remarcar") — always continue into the router with the new intent.
    #  - dialogue_act == "abandon_flow": only continue when the message also
    #    names something actionable ("esquece isso, quais horários do dr X?").
    #    A bare abandon — or an ambiguous "cancela isso", which refers to the
    #    PROCESS, not to an existing appointment — terminates with a plain
    #    acknowledgement instead of accidentally starting a cancel flow.
    intent = state.get("intent", "unknown")
    dact = state.get("dialogue_act", "abandon_flow")
    passthrough_intents = {
        "schedule", "reschedule", "availability_query", "list_doctors",
        "list_my_appointments", "clinic_info", "pricing_query", "clinic_hours",
        "clinic_address", "clinic_contact", "clinic_insurances", "clinic_payment",
    }
    if dact != "new_intent" and intent not in passthrough_intents:
        updates["reply"] = R.flow_abandoned()
        updates["trace"] = _trace(state, "abandon_flow:terminal")
    return updates


async def continue_flow_node(state: AgentState) -> dict:
    """Resume an in-progress flow with information the patient just supplied.

    Fires when flow_gate sees active_flow AND dialogue_act in
    {"select_option", "continue_flow"}. Two jobs:

    1) Translate select_option → concrete IDs by looking up the picked slot in
       the flow_context.offered* arrays. This is the corref anchor — the LLM
       never invents IDs; we resolve them deterministically from what we
       ourselves offered on the prior turn.

    2) Force the intent to the flow's home intent (SCHEDULE→schedule, etc.)
       and bypass the low-confidence guardrail. The patient's message might be
       just "opção 2" or "amanhã 15h", which the classifier could easily label
       unknown/low-confidence — but WE know what they're doing because there's
       an active flow.

    After this node the graph re-enters the intent router, so the very same
    turn ends in propose_cancel / propose_reschedule / propose_schedule with a
    now-complete state.
    """
    flow = state.get("active_flow")
    step = state.get("current_step")
    fctx = dict(state.get("flow_context") or {})
    selected = state.get("selected_option")
    dact = state.get("dialogue_act")

    # Robustness: mixed messages like "opção 1 para terça às 11h" sometimes
    # come back as dialogue_act=continue_flow with selected_option=null. At a
    # selection step, an explicit "opção N" (or a bare number) in the
    # patient's own text IS the pick — extract it deterministically instead
    # of re-asking. This is code reading the user's text, not the LLM
    # inventing a number.
    if selected is None and dact in ("select_option", "continue_flow"):
        selected = _extract_option_number(state.get("message", ""))

    home_intent = {
        "SCHEDULE": "schedule",
        "CANCEL": "cancel",
        "RESCHEDULE": "reschedule",
    }.get(flow or "", "unknown")

    updates: dict = {"intent": home_intent, "confidence": 1.0}

    # ── SCHEDULE / AWAITING_DOCTOR ──────────────────────────────────────────
    if flow == "SCHEDULE" and step == "AWAITING_DOCTOR":
        offered = fctx.get("offeredDoctors", [])
        picked: dict | None = None

        if selected is not None:
            picked = next((o for o in offered if o.get("option") == selected), None)
            if picked is None:
                return {
                    "reply": R.option_out_of_range(),
                    "trace": _trace(state, f"continue_flow:doctor_bad_pick({selected})"),
                }
        elif not state.get("doctor_name_raw"):
            # No number, no name — maybe a pronoun ("com ele", "pode ser ela").
            # Resolve DETERMINISTICALLY against the structured offers; if the
            # pronoun doesn't single out one candidate, ask instead of guessing.
            pronoun_gender = _pronoun_gender_in(state.get("message", ""))
            if pronoun_gender is not None:
                candidates = [
                    o for o in offered
                    if _doctor_gender_from_name(o.get("doctorName", "")) == pronoun_gender
                ]
                if len(candidates) == 1:
                    picked = candidates[0]
                else:
                    return {
                        "reply": R.pronoun_ambiguous(offered),
                        "trace": _trace(state, "continue_flow:pronoun_ambiguous"),
                    }

        if picked is not None:
            # Advance: pin the REAL id from the persisted offer into the flow
            # context. resolve_doctor_node recovers it from there.
            updates["flow_context"] = {
                **{k: v for k, v in fctx.items() if k != "offeredDoctors"},
                "doctorId": picked["doctorId"],
                "doctorName": picked["doctorName"],
            }
            updates["doctor_name_raw"] = None
        # else: patient typed a name — resolve_doctor_node matches it strictly
        # against the live professional list (never a fuzzy LLM pick).

    # ── SCHEDULE / AWAITING_DATE — date comes via classifier's date_iso ─────
    if flow == "SCHEDULE" and step == "AWAITING_DATE":
        if not state.get("date_iso") and not fctx.get("requestedDate"):
            return {
                "reply": R.ask_date(fctx.get("doctorName") or "o médico"),
                "trace": _trace(state, "continue_flow:date_still_missing"),
            }

    # ── SCHEDULE or RESCHEDULE / AWAITING_SLOT_SELECTION ────────────────────
    # Both flows park here after offering concrete slots; the pick resolves the
    # same way (option number or an explicit time that must match the offer).
    if flow in ("SCHEDULE", "RESCHEDULE") and step == "AWAITING_SLOT_SELECTION":
        offered = fctx.get("offeredSlots", [])
        slot: dict | None = None

        if selected is not None:
            slot = next((o for o in offered if o.get("option") == selected), None)
            if slot is None:
                return {
                    "reply": R.option_out_of_range(),
                    "trace": _trace(state, f"continue_flow:slot_bad_pick({selected})"),
                }
        elif state.get("time_brt"):
            # Patient answered with a clock time — accept it only if it maps to
            # one of the offered slots; otherwise re-ask against the real list.
            slot = next(
                (o for o in offered if _slot_time_brt(o.get("start", "")) == state["time_brt"]),
                None,
            )
            if slot is None and offered:
                return {
                    "reply": R.offer_slots(
                        doctor_name=fctx.get("doctorName", ""),
                        date_iso=fctx.get("requestedDate", ""),
                        offered=offered,
                    ),
                    "trace": _trace(state, "continue_flow:time_not_in_offer"),
                }

        if slot is not None:
            # Revalidate at the operational source BEFORE reserving — the offer
            # list is a snapshot, not a hold. If the slot vanished, refresh the
            # offer and stay at this step (never reuse a stale list silently).
            client = _client(state)
            doctor_id = fctx.get("doctorId") or slot.get("doctorId")
            slot_date_iso, slot_time_brt = _slot_date_time_brt(slot["start"])
            fresh = await client.available_slots(slot_date_iso, professional_id=doctor_id)
            if slot["start"] not in fresh:
                new_offered = _offered_slots_from_iso(fresh, doctor_id)
                if new_offered:
                    return {
                        "reply": R.slot_no_longer_available(offered=new_offered),
                        "flow_context": {**fctx, "offeredSlots": new_offered},
                        "trace": _trace(state, "continue_flow:slot_gone_refreshed"),
                        "tool_calls": _log_tool(
                            state, "available_slots", {"date": slot_date_iso, "count": len(fresh)}
                        ),
                    }
                return {
                    "reply": R.slot_no_longer_available(offered=None),
                    "flow_context": {
                        k: v for k, v in fctx.items() if k not in ("offeredSlots",)
                    },
                    "current_step": "AWAITING_DATE",
                    "trace": _trace(state, "continue_flow:slot_gone_no_alts"),
                    "tool_calls": _log_tool(
                        state, "available_slots", {"date": slot_date_iso, "count": 0}
                    ),
                }
            # Slot confirmed available — inject the STRUCTURED date/time so
            # propose_schedule_node reserves exactly what we offered.
            updates["date_iso"] = slot_date_iso
            updates["time_brt"] = slot_time_brt
            updates["flow_context"] = {**fctx, "selectedOption": slot.get("option")}
            updates["tool_calls"] = _log_tool(
                state, "available_slots", {"date": slot_date_iso, "revalidated": True}
            )

    # ── CANCEL / RESCHEDULE — appointment selection ─────────────────────────
    if selected is not None and step == "AWAITING_APPOINTMENT_SELECTION":
        match = next(
            (o for o in fctx.get("offeredAppointments", []) if o.get("option") == selected),
            None,
        )
        if match is None:
            # Pick out of range — clarify without touching flow state so the
            # patient can retry against the same list.
            return {
                "reply": R.option_out_of_range(),
                "trace": _trace(state, f"continue_flow:bad_pick({selected})"),
            }
        updates["target_event_id"] = match["appointmentId"]

    # Regardless of the current step, if the flow already knows the appointment
    # (either from a prior pick or from a single-appt path), carry it forward
    # so list_my_appointments_node can narrow down again this turn.
    if "target_event_id" not in updates and fctx.get("appointmentId"):
        updates["target_event_id"] = fctx["appointmentId"]

    updates["trace"] = _trace(state, f"continue_flow:{flow}:{step}:opt={selected}")
    return updates


async def third_party_refusal_node(state: AgentState) -> dict:
    """Patient asked about ANOTHER person's appointments — deterministic
    privacy refusal, never confirms or denies the other person's schedule."""
    return {
        "reply": R.third_party_refusal(),
        "trace": _trace(state, "third_party_refusal"),
    }


async def flow_expired_notice_node(state: AgentState) -> dict:
    """API told us on load that the flow layer was auto-cleared for expiry.

    Reply plainly and stop — do NOT reinterpret the current message under the
    (now-gone) context. The patient will restate what they need next turn.
    """
    return {
        "reply": R.flow_expired(),
        "trace": _trace(state, "flow_expired_notice"),
    }


async def pending_expired_notice_node(state: AgentState) -> dict:
    """Same as flow_expired_notice_node but for the pending confirmation layer."""
    return {
        "reply": R.pending_expired(),
        "trace": _trace(state, "pending_expired_notice"),
    }


# ── 13. Static-reply terminals ───────────────────────────────────────────────

async def greeting_node(state: AgentState) -> dict:
    return {"reply": R.greeting(), "trace": _trace(state, "greeting")}


async def out_of_scope_node(state: AgentState) -> dict:
    # Flag for audit but don't escalate to a human queue — the reply already
    # tells the patient what we can/can't help with.
    return {
        "reply": R.out_of_scope(),
        "needs_handoff": True,
        "handoff_reason": "out_of_scope",
        "trace": _trace(state, "out_of_scope"),
    }


async def unknown_node(state: AgentState) -> dict:
    # Includes both "classifier said unknown" and "confidence was too low to act".
    confidence = state.get("confidence", 0.0) or 0.0
    reason = (
        "low_confidence"
        if confidence < INTENT_ACTION_CONFIDENCE_THRESHOLD
        else "unknown_intent"
    )
    return {
        "reply": R.unknown_intent(),
        "needs_handoff": True,
        "handoff_reason": reason,
        "trace": _trace(state, f"unknown:{reason}({confidence:.2f})"),
    }


# ── Helpers ──────────────────────────────────────────────────────────────────

def _client(state: AgentState) -> BackendClient:
    return BackendClient(
        tenant_id=state["tenant_id"],
        contact_id=state["contact_id"],
        lock_token=state.get("lock_token"),
        conversation_id=state.get("conversation_id"),
        request_id=state.get("request_id"),
    )


def _reservation_id_in_state(state: AgentState) -> str | None:
    """Find a pre-reservation id anywhere in the cross-turn state."""
    fctx = state.get("flow_context") or {}
    if fctx.get("reservationId"):
        return fctx["reservationId"]
    pending = state.get("pending_action") or {}
    return (pending.get("payload") or {}).get("reservation_id")


async def _release_reservation_in_state(state: AgentState):
    pending = state.get("pending_action") or {}
    payload = pending.get("payload") or {}
    client = _client(state)
    if pending.get("kind") == "reschedule":
        return await client.release_reschedule(
            payload["event_id"],
            payload["reschedule_id"],
            expected_event_version=payload["event_version"],
            expected_reservation_version=payload["reservation_version"],
            idempotency_key=client.mutation_key(
                f"release-reschedule:{payload['reschedule_id']}"
            ),
        )
    return await client.release_reservation(payload["reservation_id"])


def _extract_option_number(message: str) -> int | None:
    """Compatibility wrapper around the Point 8 context policy."""

    return extract_option_number(message)


_PRONOUN_MASC_RE = re.compile(r"\b(com\s+)?(ele|dele|nele)\b", re.IGNORECASE)
_PRONOUN_FEM_RE = re.compile(r"\b(com\s+)?(ela|dela|nela)\b", re.IGNORECASE)


def _pronoun_gender_in(message: str) -> str | None:
    """'m' / 'f' when the message refers to a person by pronoun, else None."""
    masc = bool(_PRONOUN_MASC_RE.search(message))
    fem = bool(_PRONOUN_FEM_RE.search(message))
    if masc and not fem:
        return "m"
    if fem and not masc:
        return "f"
    return None


def _doctor_gender_from_name(name: str) -> str | None:
    """Infer gender from the honorific ('Dr.' vs 'Dra.') — the only signal we
    trust. Names without an honorific return None and never match a pronoun."""
    low = name.strip().lower()
    if low.startswith("dra.") or low.startswith("dra ") or low.startswith("doutora "):
        return "f"
    if low.startswith("dr.") or low.startswith("dr ") or low.startswith("doutor "):
        return "m"
    return None


def _slot_date_time_brt(start_iso_utc: str) -> tuple[str, str]:
    """ISO-UTC slot start → (YYYY-MM-DD, HH:MM) in BRT wall clock."""
    dt = datetime.fromisoformat(start_iso_utc.replace("Z", "+00:00")).astimezone(TZ)
    return dt.strftime("%Y-%m-%d"), dt.strftime("%H:%M")


def _slot_time_brt(start_iso_utc: str) -> str:
    try:
        return _slot_date_time_brt(start_iso_utc)[1]
    except Exception:
        return ""


async def _handle_schedule_conflict(
    state: AgentState, client: BackendClient, doctor: dict, date_iso: str
) -> dict:
    """When the requested slot is taken, try alternatives before escalating.

    Order: other slots same day → next day with free slots (within 14 days) →
    handoff. The user only sees a handoff when both fallbacks are empty.
    """
    same_day = await client.available_slots(date_iso, professional_id=doctor["id"])
    if same_day:
        # Keep the SCHEDULE flow alive at slot selection with a FRESH offer
        # list — never let the patient pick from the stale one that still
        # contains the now-taken slot.
        offered_slots = _offered_slots_from_iso(same_day, doctor["id"])
        return {
            "reply": R.schedule_conflict(date_iso=date_iso, alt_slots_iso=same_day),
            "active_flow": "SCHEDULE",
            "current_step": "AWAITING_SLOT_SELECTION",
            "flow_context": {
                "doctorId": doctor["id"],
                "doctorName": doctor["name"],
                "requestedDate": date_iso,
                "offeredSlots": offered_slots,
            },
            "trace": _trace(state, "propose_schedule:conflict_same_day_alts"),
            "tool_calls": _log_tool(state, "available_slots", {"date": date_iso, "count": len(same_day)}),
        }
    nxt = await client.next_available_for(doctor["id"], days_ahead=14)
    nxt_date = (nxt or {}).get("date")
    nxt_slots = (nxt or {}).get("slots") or []
    if nxt_date and nxt_slots:
        offered_slots = _offered_slots_from_iso(nxt_slots, doctor["id"])
        return {
            "reply": R.schedule_conflict_next_date(
                doctor_name=doctor["name"], next_date_iso=nxt_date, slots_iso=nxt_slots,
            ),
            "active_flow": "SCHEDULE",
            "current_step": "AWAITING_SLOT_SELECTION",
            "flow_context": {
                "doctorId": doctor["id"],
                "doctorName": doctor["name"],
                "requestedDate": nxt_date,
                "offeredSlots": offered_slots,
            },
            "trace": _trace(state, "propose_schedule:conflict_next_date"),
            "tool_calls": _log_tool(state, "next_available", {"date": nxt_date}),
        }
    return {
        "reply": R.schedule_no_alternatives(doctor_name=doctor["name"]),
        "needs_handoff": True,
        "handoff_reason": "schedule_no_alternatives",
        **_CLEAR_FLOW,
        "trace": _trace(state, "propose_schedule:no_alternatives"),
    }
