"""LangGraph state machine wiring.

Flow:
    pre_safety
      ├ deterministic block → safety → END
      └ allow → classify → safety
          ├ blocked after classifier reconciliation → END
          └ → flow_gate  (only branches when active_flow is set)
            ├ pending expired ★ → pending_expired_notice → END
            ├ flow expired ★    → flow_expired_notice    → END
            ├ abandon_flow ★    → abandon_flow → route_by_intent (same msg)
            └ default           → route_by_intent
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

Priority in flow_gate matches the persisted-flow contract (safety > expiry >
abandon > continue > new intent). Point 6 safety decisions terminate before
flow_gate; the remaining priorities are enforced by the router's if-order.
"""
from __future__ import annotations

from langgraph.graph import END, StateGraph

from app.services.verticals.healthcare.agent import nodes
from app.services.verticals.healthcare.agent.intent import (
    INTENT_ACTION_CONFIDENCE_THRESHOLD,
)
from app.services.verticals.healthcare.agent.state import AgentState


# ── Routers ──────────────────────────────────────────────────────────────────

def _after_pre_safety(state: AgentState) -> str:
    if state.get("safety_action", "allow") != "allow":
        return "safety"
    return "classify"


def _after_safety(state: AgentState) -> str:
    if state.get("safety_action", "allow") != "allow":
        return "END"
    return "flow_gate"


def _flow_gate(state: AgentState) -> str:
    """Priority router for Point 2. See module docstring for the ordering.

    All branches other than 'route_by_intent' require an active flow, so this
    function is a no-op when active_flow is None — which is every path prior
    to Stage 4 wiring propose_* into the flow layer.
    """
    if state.get("pending_expired_just_now"):
        return "pending_expired_notice"
    if state.get("flow_expired_just_now"):
        return "flow_expired_notice"
    if state.get("active_flow"):
        act = state.get("dialogue_act", "new_intent")
        if act == "abandon_flow":
            return "abandon_flow"
        # confirm/decline own their route even mid-flow: they consume the
        # pending_action row directly, and diverting to continue_flow_node
        # would re-run propose_* on top of an already-reserved slot,
        # producing a spurious "esse horário foi ocupado" the next turn.
        intent = state.get("intent", "unknown")
        if intent in ("confirm", "decline"):
            return "route_by_intent"
        # Explicit flow switch ("na verdade quero remarcar" while cancelling):
        # the old flow's resources must be released and its state cleared
        # BEFORE the new admin flow starts — two incompatible administrative
        # flows must never coexist. abandon_flow_node does release+clear and
        # then falls through to the intent router with this same message.
        home_intent = {
            "SCHEDULE": "schedule",
            "CANCEL": "cancel",
            "RESCHEDULE": "reschedule",
        }.get(state.get("active_flow") or "", "")
        if (
            act == "new_intent"
            and intent in ("schedule", "cancel", "reschedule")
            and intent != home_intent
        ):
            return "abandon_flow"
        if act in ("select_option", "continue_flow"):
            return "continue_flow"
    return "route_by_intent"


def _route_by_intent(state: AgentState) -> str:
    intent = state.get("intent", "unknown")
    confidence = state.get("confidence", 0.0) or 0.0
    # confirm/decline always route through (the user only typed "sim/não" —
    # the LLM is allowed to be unsure there; pending_action is what matters).
    if intent in ("confirm", "decline"):
        return "confirm_decline"
    # Privacy guard: questions about ANOTHER person's appointments get a
    # deterministic refusal — never a listing keyed to the current contact
    # (which would silently answer the wrong question) and never a guess.
    if state.get("third_party_query") and intent in (
        "list_my_appointments",
        "availability_query",
        "clinic_info",
        "unknown",
    ):
        return "third_party_refusal"
    # Anything else with low confidence: fall back to clarification instead of
    # taking a confident action on shaky ground. Greeting/out_of_scope are
    # cheap and safe so we don't downgrade them.
    if (
        confidence < INTENT_ACTION_CONFIDENCE_THRESHOLD
        and intent not in ("greeting", "out_of_scope")
    ):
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

    g.add_node("pre_safety", nodes.pre_safety_node)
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

    # Point 2 — flow-aware routing between safety and the intent router.
    g.add_node("abandon_flow", nodes.abandon_flow_node)
    g.add_node("continue_flow", nodes.continue_flow_node)
    g.add_node("flow_expired_notice", nodes.flow_expired_notice_node)
    g.add_node("pending_expired_notice", nodes.pending_expired_notice_node)
    g.add_node("third_party_refusal", nodes.third_party_refusal_node)

    g.set_entry_point("pre_safety")
    g.add_conditional_edges(
        "pre_safety",
        _after_pre_safety,
        {"classify": "classify", "safety": "safety"},
    )
    g.add_edge("classify", "safety")

    g.add_conditional_edges(
        "safety",
        _after_safety,
        {"END": END, "flow_gate": "FLOW_GATE_PROXY"},
    )
    g.add_node("FLOW_GATE_PROXY", lambda s: {})  # no-op fan-out target
    g.add_conditional_edges(
        "FLOW_GATE_PROXY",
        _flow_gate,
        {
            "route_by_intent": "ROUTER_PROXY",
            "abandon_flow": "abandon_flow",
            "continue_flow": "continue_flow",
            "flow_expired_notice": "flow_expired_notice",
            "pending_expired_notice": "pending_expired_notice",
        },
    )
    # After abandoning, the SAME message goes through the intent router so a
    # combined "esquece isso, quais horários com dr X?" is handled in one turn.
    # But a pure abandon ("deixa pra lá") already produced its reply inside
    # abandon_flow_node — terminate instead of re-interpreting the message.
    g.add_conditional_edges(
        "abandon_flow",
        lambda s: "END" if s.get("reply") else "route_by_intent",
        {"END": END, "route_by_intent": "ROUTER_PROXY"},
    )
    # continue_flow may terminate early (bad option pick → clarification reply);
    # in that case skip the router. Otherwise route into intent handling with
    # the entities it just injected.
    g.add_conditional_edges(
        "continue_flow",
        lambda s: "END" if s.get("reply") else "route_by_intent",
        {"END": END, "route_by_intent": "ROUTER_PROXY"},
    )
    g.add_edge("flow_expired_notice", END)
    g.add_edge("pending_expired_notice", END)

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
            "third_party_refusal": "third_party_refusal",
            "END": END,
        },
    )
    g.add_edge("third_party_refusal", END)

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
