"""LangGraph state machine wiring.

Flow:
    classify → safety
      ├ urgent / medical_advice → END (reply already set)
      └ → route_by_intent
            ├ greeting/out_of_scope/unknown → END
            ├ clinic_info → clinic_info → END
            ├ list_doctors → list_doctors → END
            ├ list_my_appointments → list_my_appointments → render_my → END
            ├ availability_query → resolve_doctor → availability → render_availability → END
            ├ schedule → resolve_doctor → propose_schedule → END (waiting for sim/não)
            ├ reschedule → list_my_appointments → propose_reschedule → END
            ├ cancel → list_my_appointments → propose_cancel → END
            └ confirm / decline → confirm_or_decline
                  ├ yes → apply_pending → END
                  └ no/ambiguous → END
"""
from __future__ import annotations

from langgraph.graph import END, StateGraph

from app.services.verticals.healthcare.agent import nodes
from app.services.verticals.healthcare.agent.state import AgentState


# ── Routers ──────────────────────────────────────────────────────────────────

def _after_safety(state: AgentState) -> str:
    if state.get("risk") in ("urgent", "medical_advice"):
        return "END"
    return "route"


def _route_by_intent(state: AgentState) -> str:
    intent = state.get("intent", "unknown")
    confidence = state.get("confidence", 0.0) or 0.0
    # confirm/decline always route through (the user only typed "sim/não" —
    # the LLM is allowed to be unsure there; pending_action is what matters).
    if intent in ("confirm", "decline"):
        return "confirm_decline"
    # Anything else with low confidence: fall back to clarification instead of
    # taking a confident action on shaky ground. Greeting/out_of_scope are
    # cheap and safe so we don't downgrade them.
    if confidence < 0.6 and intent not in ("greeting", "out_of_scope"):
        return "unknown"
    return {
        "greeting": "greeting",
        "out_of_scope": "out_of_scope",
        "clinic_info": "clinic_info",
        "pricing_query": "resolve_doctor_for_pricing",
        "clinic_hours": "clinic_hours",
        "clinic_address": "clinic_address",
        "clinic_contact": "clinic_contact",
        "clinic_insurances": "clinic_insurances",
        "clinic_payment": "clinic_payment",
        "list_doctors": "list_doctors",
        "list_my_appointments": "fetch_my_appts_for_listing",
        "availability_query": "resolve_doctor_for_availability",
        "schedule": "resolve_doctor_for_schedule",
        "reschedule": "fetch_my_appts_for_reschedule",
        "cancel": "fetch_my_appts_for_cancel",
        "urgent": "END",
    }.get(intent, "unknown")


def _after_confirm_decline(state: AgentState) -> str:
    """Yes → apply pending. Anything else (reply already set) → END."""
    trace = state.get("trace") or []
    last = trace[-1] if trace else ""
    if last == "confirm:yes":
        return "apply_pending"
    return "END"


# ── Build ────────────────────────────────────────────────────────────────────

def build_graph():
    g = StateGraph(AgentState)

    g.add_node("classify", nodes.classify_node)
    g.add_node("safety", nodes.safety_node)

    g.add_node("greeting", nodes.greeting_node)
    g.add_node("out_of_scope", nodes.out_of_scope_node)
    g.add_node("unknown", nodes.unknown_node)

    g.add_node("clinic_info", nodes.clinic_info_node)
    g.add_node("clinic_hours", nodes.clinic_hours_node)
    g.add_node("clinic_address", nodes.clinic_address_node)
    g.add_node("clinic_contact", nodes.clinic_contact_node)
    g.add_node("clinic_insurances", nodes.clinic_insurances_node)
    g.add_node("clinic_payment", nodes.clinic_payment_node)
    g.add_node("resolve_doctor_for_pricing", nodes.resolve_doctor_node)
    g.add_node("pricing", nodes.pricing_node)
    g.add_node("list_doctors", nodes.list_doctors_node)

    g.add_node("resolve_doctor_for_availability", nodes.resolve_doctor_node)
    g.add_node("availability", nodes.availability_node)
    g.add_node("render_availability", nodes.render_availability_node)

    g.add_node("resolve_doctor_for_schedule", nodes.resolve_doctor_node)
    g.add_node("propose_schedule", nodes.propose_schedule_node)

    g.add_node("fetch_my_appts_for_listing", nodes.list_my_appointments_node)
    g.add_node("render_my_appointments", nodes.render_my_appointments_node)

    g.add_node("fetch_my_appts_for_cancel", nodes.list_my_appointments_node)
    g.add_node("propose_cancel", nodes.propose_cancel_node)

    g.add_node("fetch_my_appts_for_reschedule", nodes.list_my_appointments_node)
    g.add_node("propose_reschedule", nodes.propose_reschedule_node)

    g.add_node("confirm_decline", nodes.confirm_or_decline_node)
    g.add_node("apply_pending", nodes.apply_pending_node)

    g.set_entry_point("classify")
    g.add_edge("classify", "safety")

    g.add_conditional_edges("safety", _after_safety, {"END": END, "route": "ROUTER_PROXY"})
    g.add_node("ROUTER_PROXY", lambda s: {})  # no-op fan-out target
    g.add_conditional_edges(
        "ROUTER_PROXY",
        _route_by_intent,
        {
            "greeting": "greeting",
            "out_of_scope": "out_of_scope",
            "unknown": "unknown",
            "clinic_info": "clinic_info",
            "clinic_hours": "clinic_hours",
            "clinic_address": "clinic_address",
            "clinic_contact": "clinic_contact",
            "clinic_insurances": "clinic_insurances",
            "clinic_payment": "clinic_payment",
            "resolve_doctor_for_pricing": "resolve_doctor_for_pricing",
            "list_doctors": "list_doctors",
            "resolve_doctor_for_availability": "resolve_doctor_for_availability",
            "resolve_doctor_for_schedule": "resolve_doctor_for_schedule",
            "fetch_my_appts_for_listing": "fetch_my_appts_for_listing",
            "fetch_my_appts_for_reschedule": "fetch_my_appts_for_reschedule",
            "fetch_my_appts_for_cancel": "fetch_my_appts_for_cancel",
            "confirm_decline": "confirm_decline",
            "END": END,
        },
    )

    # Terminals
    g.add_edge("greeting", END)
    g.add_edge("out_of_scope", END)
    g.add_edge("unknown", END)
    g.add_edge("clinic_info", END)
    g.add_edge("clinic_hours", END)
    g.add_edge("clinic_address", END)
    g.add_edge("clinic_contact", END)
    g.add_edge("clinic_insurances", END)
    g.add_edge("clinic_payment", END)
    g.add_edge("resolve_doctor_for_pricing", "pricing")
    g.add_edge("pricing", END)
    g.add_edge("list_doctors", END)

    # Availability flow
    g.add_edge("resolve_doctor_for_availability", "availability")
    g.add_edge("availability", "render_availability")
    g.add_edge("render_availability", END)

    # Schedule flow
    g.add_edge("resolve_doctor_for_schedule", "propose_schedule")
    g.add_edge("propose_schedule", END)

    # My appointments listing
    g.add_edge("fetch_my_appts_for_listing", "render_my_appointments")
    g.add_edge("render_my_appointments", END)

    # Cancel / reschedule
    g.add_edge("fetch_my_appts_for_cancel", "propose_cancel")
    g.add_edge("propose_cancel", END)
    g.add_edge("fetch_my_appts_for_reschedule", "propose_reschedule")
    g.add_edge("propose_reschedule", END)

    # Confirm/decline
    g.add_conditional_edges(
        "confirm_decline",
        _after_confirm_decline,
        {"apply_pending": "apply_pending", "END": END},
    )
    g.add_edge("apply_pending", END)

    return g.compile()
