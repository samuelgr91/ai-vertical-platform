"""State machine nodes. Each node is pure: reads AgentState, returns a partial
update. No node composes free-form text; replies come from renderer functions.
"""
from __future__ import annotations

from datetime import datetime, timedelta

from app.database import get_pool
from app.services.verticals.healthcare.agent import renderer as R
from app.services.verticals.healthcare.agent.backend import BackendClient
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
from app.services.verticals.healthcare.agent.intent import classify_intent
from app.services.verticals.healthcare.agent.state import AgentState
from app.services.verticals.healthcare.agent.rag_generator import generate_rag_answer
from app.services.verticals.healthcare.rag_service import (
    embed_texts,
    search_similar_hybrid,
)


def _trace(state: AgentState, name: str) -> list[str]:
    return [*state.get("trace", []), name]


def _log_tool(state: AgentState, name: str, payload: dict) -> list[dict]:
    return [*state.get("tool_calls", []), {"name": name, **payload}]


# ── 1. Intent classification ─────────────────────────────────────────────────

async def classify_node(state: AgentState) -> dict:
    intent = await classify_intent(
        message=state["message"],
        history=state.get("history", []),
        api_key=state["api_key"],
        model=state.get("model", "gpt-4o-mini"),
    )
    return {
        "intent": intent.intent,
        "confidence": intent.confidence,
        "risk": intent.risk,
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
        "trace": _trace(state, "classify"),
        "tool_calls": _log_tool(
            state,
            "classify_intent",
            {"intent": intent.intent, "confidence": intent.confidence, "risk": intent.risk},
        ),
    }


# ── 2. Safety gate ───────────────────────────────────────────────────────────

async def safety_node(state: AgentState) -> dict:
    risk = state.get("risk", "none")
    if risk == "urgent":
        return {
            "reply": R.urgent_redirect(),
            "needs_handoff": True,
            "handoff_reason": "urgency",
            "trace": _trace(state, "safety:urgent"),
        }
    if risk == "medical_advice":
        return {
            "reply": R.medical_advice_refusal(),
            "trace": _trace(state, "safety:medical_advice"),
        }
    return {"trace": _trace(state, "safety:none")}


# ── 3. Resolve doctor (the bug-fix node) ────────────────────────────────────

async def resolve_doctor_node(state: AgentState) -> dict:
    client = _client(state)
    raw_name = state.get("doctor_name_raw")
    specialty = state.get("specialty_raw")

    all_docs = await client.list_professionals()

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
        "trace": _trace(state, "list_my_appointments"),
        "tool_calls": _log_tool(state, "list_my_appointments", {"count": len(upcoming)}),
    }


# ── 6. Clinic info (RAG) ─────────────────────────────────────────────────────

async def clinic_info_node(state: AgentState) -> dict:
    # Cosine similarity (1 - distance). Below this the top hit is more likely
    # off-topic noise than a real answer; bail out and ask the patient to
    # contact the clinic directly rather than fabricate an answer.
    MIN_RELEVANCE = 0.45
    # Use the correference-resolved query so RAG retrieval sees the full entity
    # the patient is talking about (e.g. "qual a especialidade dela?" rewritten
    # to "qual a especialidade da Dra. Camila Ramos?"). Falls back to the raw
    # message when the classifier didn't fill it.
    query = state.get("resolved_query") or state["message"]
    try:
        pool = await get_pool()
        embeddings = await embed_texts([query], state["api_key"])
        chunks = await search_similar_hybrid(pool, embeddings[0], state["tenant_id"], top_k=4)
        top_score = chunks[0].score if chunks else 0.0
        if not chunks or top_score < MIN_RELEVANCE:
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
        answer = await generate_rag_answer(
            question=query,
            chunks=chunks[:3],
            api_key=state["api_key"],
            model=state.get("model", "gpt-4o-mini"),
        )
        return {
            "reply": R.clinic_info_from_rag(answer),
            "trace": _trace(state, "clinic_info"),
            "tool_calls": _log_tool(
                state,
                "rag_search",
                {"hits": len(chunks), "top_score": round(top_score, 3), "answer_len": len(answer)},
            ),
        }
    except Exception as exc:
        return {
            "reply": (
                "Tive um problema ao consultar a base agora. "
                "Recomendo confirmar direto com a recepção da clínica. 🙏"
            ),
            "needs_handoff": True,
            "handoff_reason": "rag_error",
            "trace": _trace(state, f"clinic_info:error({exc})"),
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
        "reply": R.my_appointments(state.get("my_appointments", [])),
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

    # Missing pieces — ask, don't guess.
    if doctor is None:
        return {
            "reply": (
                "Com qual médico você quer agendar? Posso listar os disponíveis. 😊"
            ),
            "trace": _trace(state, "propose_schedule:no_doctor"),
        }
    if not date_iso or not time_brt:
        return {
            "reply": (
                f"Para agendar com {doctor['name']} preciso da data e do horário. "
                "Quer que eu liste os horários disponíveis para alguma data?"
            ),
            "trace": _trace(state, "propose_schedule:incomplete"),
        }

    # Build pending action — confirmation will run it.
    dt = parse_brt(f"{date_iso} {time_brt}")
    if dt is None or dt <= now_brt():
        return {
            "reply": R.schedule_past() if (dt and dt <= now_brt()) else R.schedule_generic_error(),
            "trace": _trace(state, "propose_schedule:invalid_dt"),
        }

    starts_iso_utc = brt_to_utc_iso(dt)

    client = _client(state)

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
            "reservedUntil": reserved_until,
        },
        "trace": _trace(state, "propose_schedule:reserved"),
        "tool_calls": _log_tool(state, "reserve_event", {"id": reservation_id}),
    }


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
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.cancel_not_found(),
                "trace": _trace(state, "apply:cancel_not_found"),
            }
        return {
            "pending_action": None,
            **_CLEAR_FLOW,
            "reply": R.schedule_generic_error(),
            "trace": _trace(state, f"apply:cancel_error({r.status})"),
        }

    if kind == "reschedule":
        r = await client.update_event_start(
            payload["event_id"], starts_iso_utc=payload["starts_iso_utc"]
        )
        if r.ok and isinstance(r.data, dict):
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "confirmed": True,
                "reply": R.reschedule_success(new_starts_iso=r.data.get("startsAt", payload["starts_iso_utc"])),
                "trace": _trace(state, "apply:reschedule_ok"),
                "tool_calls": _log_tool(state, "update_event", {"id": payload["event_id"]}),
            }
        if r.status == 409:
            return {
                "pending_action": None,
                **_CLEAR_FLOW,
                "reply": R.reschedule_conflict(),
                "trace": _trace(state, "apply:reschedule_conflict"),
            }
        return {
            "pending_action": None,
            **_CLEAR_FLOW,
            "reply": R.schedule_generic_error(),
            "trace": _trace(state, f"apply:reschedule_error({r.status})"),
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
    pending = {
        "kind": "reschedule",
        "payload": {
            "event_id": ev["id"],
            "starts_iso_utc": brt_to_utc_iso(dt),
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
        if reservation_id and kind == "schedule":
            client = _client(state)
            r = await client.release_reservation(reservation_id)
            tools = _log_tool(state, "release_reservation", {"id": reservation_id, "status": r.status})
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

    We release any reserved slot from the flow context (best-effort — same
    contract as confirm_or_decline_node) and wipe the flow layer. The graph
    then continues into the intent router so the SAME message can be
    interpreted as a fresh request ("esquece isso, quais horários com dr X?"
    should not require a second turn).
    """
    fctx = state.get("flow_context") or {}
    reservation_id = fctx.get("reservationId")
    tools: list[dict] = []
    if reservation_id:
        try:
            r = await _client(state).release_reservation(reservation_id)
            tools = _log_tool(state, "release_reservation", {"id": reservation_id, "status": r.status})
        except Exception:
            # Best-effort: the reservation TTL is the safety net if release fails.
            pass
    return {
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
    fctx = state.get("flow_context") or {}
    selected = state.get("selected_option")
    dact = state.get("dialogue_act")

    home_intent = {
        "SCHEDULE": "schedule",
        "CANCEL": "cancel",
        "RESCHEDULE": "reschedule",
    }.get(flow or "", "unknown")

    updates: dict = {"intent": home_intent, "confidence": 1.0}

    if dact == "select_option" and selected is not None and step == "AWAITING_APPOINTMENT_SELECTION":
        match = next(
            (o for o in fctx.get("offeredAppointments", []) if o.get("option") == selected),
            None,
        )
        if match is None:
            # Pick out of range — clarify without touching flow state so the
            # patient can retry against the same list.
            return {
                "reply": "Não entendi qual opção você escolheu. Pode responder com o número da opção? 😊",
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
    reason = "low_confidence" if confidence < 0.6 else "unknown_intent"
    return {
        "reply": R.unknown_intent(),
        "needs_handoff": True,
        "handoff_reason": reason,
        "trace": _trace(state, f"unknown:{reason}({confidence:.2f})"),
    }


# ── Helpers ──────────────────────────────────────────────────────────────────

def _client(state: AgentState) -> BackendClient:
    return BackendClient(tenant_id=state["tenant_id"], contact_id=state["contact_id"])


async def _handle_schedule_conflict(
    state: AgentState, client: BackendClient, doctor: dict, date_iso: str
) -> dict:
    """When the requested slot is taken, try alternatives before escalating.

    Order: other slots same day → next day with free slots (within 14 days) →
    handoff. The user only sees a handoff when both fallbacks are empty.
    """
    same_day = await client.available_slots(date_iso, professional_id=doctor["id"])
    if same_day:
        return {
            "reply": R.schedule_conflict(date_iso=date_iso, alt_slots_iso=same_day),
            "trace": _trace(state, "propose_schedule:conflict_same_day_alts"),
            "tool_calls": _log_tool(state, "available_slots", {"date": date_iso, "count": len(same_day)}),
        }
    nxt = await client.next_available_for(doctor["id"], days_ahead=14)
    nxt_date = (nxt or {}).get("date")
    nxt_slots = (nxt or {}).get("slots") or []
    if nxt_date and nxt_slots:
        return {
            "reply": R.schedule_conflict_next_date(
                doctor_name=doctor["name"], next_date_iso=nxt_date, slots_iso=nxt_slots,
            ),
            "trace": _trace(state, "propose_schedule:conflict_next_date"),
            "tool_calls": _log_tool(state, "next_available", {"date": nxt_date}),
        }
    return {
        "reply": R.schedule_no_alternatives(doctor_name=doctor["name"]),
        "needs_handoff": True,
        "handoff_reason": "schedule_no_alternatives",
        "trace": _trace(state, "propose_schedule:no_alternatives"),
    }
