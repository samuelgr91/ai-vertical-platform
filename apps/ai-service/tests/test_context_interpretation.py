from __future__ import annotations

import asyncio
from unittest.mock import patch

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

from app.services.verticals.healthcare.agent import intent, nodes
from app.services.verticals.healthcare.agent.conversation_context import (
    HISTORY_MAX_MESSAGES,
    HISTORY_MAX_MESSAGE_CHARS,
    extract_option_number,
    prepare_history,
    reconcile_interpretation,
    resolve_contextual_query,
)
from app.services.verticals.healthcare.agent.intent import IntentResult
from app.services.verticals.healthcare.agent.state import initial_state


def _extracted(**overrides):
    values = IntentResult(
        intent="unknown",
        confidence=0.5,
        risk="none",
    ).model_dump()
    values.update(overrides)
    return values


class _CapturingClassifier:
    def __init__(self, result):
        self.result = result
        self.messages = None

    async def ainvoke(self, messages):
        self.messages = messages
        return self.result


def test_classifier_preserves_real_user_and_assistant_roles():
    classifier = _CapturingClassifier(
        IntentResult(intent="clinic_info", confidence=0.9, risk="none")
    )
    with patch.object(intent, "build_classifier", return_value=classifier):
        asyncio.run(
            intent.classify_intent(
                message="qual a especialidade dela?",
                history=[
                    {"role": "user", "content": "Quais médicas atendem?"},
                    {
                        "role": "assistant",
                        "content": "A Dra. Camila Ramos atende na clínica.",
                    },
                ],
                api_key="not-used",
            )
        )

    assert isinstance(classifier.messages[0], SystemMessage)
    assert isinstance(classifier.messages[1], HumanMessage)
    assert isinstance(classifier.messages[2], AIMessage)
    assert isinstance(classifier.messages[3], HumanMessage)
    assert classifier.messages[2].content == "A Dra. Camila Ramos atende na clínica."


def test_history_window_is_recent_bounded_and_summarized_deterministically():
    history = [
        {
            "role": "user" if index % 2 == 0 else "assistant",
            "content": f"turn-{index}",
        }
        for index in range(HISTORY_MAX_MESSAGES + 8)
    ]
    window = prepare_history(history)

    assert len(window.messages) == HISTORY_MAX_MESSAGES
    assert window.messages[0]["content"] == "turn-8"
    assert window.messages[-1]["content"] == f"turn-{HISTORY_MAX_MESSAGES + 7}"
    assert window.omitted_count == 8
    assert "8 mensagens" in window.omission_summary


def test_history_window_bounds_each_message_and_ignores_invalid_roles():
    window = prepare_history(
        [
            {"role": "system", "content": "internal"},
            {"role": "invalid", "content": "invalid"},
            {"role": "agent", "content": f"start-{'x' * 2_000}-end"},
        ]
    )

    assert len(window.messages) == 1
    assert window.messages[0]["role"] == "assistant"
    assert len(window.messages[0]["content"]) == HISTORY_MAX_MESSAGE_CHARS
    assert window.messages[0]["content"].startswith("start-")
    assert window.messages[0]["content"].endswith("-end")


def test_invalid_structured_output_falls_back_to_unknown_without_action():
    classifier = _CapturingClassifier(
        {"intent": "invented_intent", "confidence": 2, "risk": "none"}
    )
    with patch.object(intent, "build_classifier", return_value=classifier):
        result = asyncio.run(
            intent.classify_intent(
                message="uma mensagem ambígua",
                history=[],
                api_key="not-used",
            )
        )

    assert result.intent == "unknown"
    assert result.confidence == 0.0
    assert result.affirmative is None
    assert result.dialogue_act == "new_intent"


def test_invalid_model_output_cannot_block_structured_short_confirmation():
    classifier = _CapturingClassifier(None)
    with patch.object(intent, "build_classifier", return_value=classifier):
        result = asyncio.run(
            intent.classify_intent(
                message="sim",
                history=[],
                api_key="not-used",
                flow="CANCEL",
                step="AWAITING_CONFIRMATION",
                flow_context={"appointmentId": "event-real"},
                pending_action={
                    "kind": "cancel",
                    "payload": {"event_id": "event-real"},
                    "summary": "Deseja cancelar?",
                },
            )
        )

    assert result.intent == "confirm"
    assert result.affirmative is True
    assert result.confidence == 1.0


def test_short_yes_and_no_are_derived_from_pending_action_not_history():
    pending = {"kind": "cancel", "payload": {"event_id": "event-real"}}
    yes = reconcile_interpretation(
        _extracted(intent="decline", affirmative=False),
        message="pode cancelar",
        flow="CANCEL",
        step="AWAITING_CONFIRMATION",
        flow_context={"appointmentId": "event-real"},
        pending_action=pending,
        history=[],
    )
    no = reconcile_interpretation(
        _extracted(intent="confirm", affirmative=True),
        message="agora não",
        flow="CANCEL",
        step="AWAITING_CONFIRMATION",
        flow_context={"appointmentId": "event-real"},
        pending_action=pending,
        history=[],
    )

    assert (yes["intent"], yes["affirmative"]) == ("confirm", True)
    assert (no["intent"], no["affirmative"]) == ("decline", False)


def test_confirmation_without_pending_action_is_never_executable():
    result = reconcile_interpretation(
        _extracted(intent="confirm", confidence=0.99, affirmative=True),
        message="sim",
        flow=None,
        step=None,
        flow_context=None,
        pending_action=None,
        history=[],
    )

    assert result["intent"] == "unknown"
    assert result["confidence"] == 0.0
    assert result["affirmative"] is None


def test_explicit_appointment_cancellation_cannot_be_downgraded_to_listing():
    for message in (
        "Cancele minha consulta",
        "Quero cancelar minha consulta",
        "Cancelar consulta",
        "Desmarcar minha consulta",
    ):
        result = reconcile_interpretation(
            _extracted(intent="list_my_appointments", confidence=0.92),
            message=message,
            flow=None,
            step=None,
            flow_context=None,
            pending_action=None,
            history=[],
        )

        assert result["intent"] == "cancel"
        assert result["confidence"] == 1.0
        assert result["dialogue_act"] == "new_intent"


def test_informational_or_negated_cancellation_is_not_made_executable():
    for message in (
        "Minha consulta foi cancelada?",
        "Não quero cancelar minha consulta",
        "Não cancele minha consulta",
    ):
        result = reconcile_interpretation(
            _extracted(intent="list_my_appointments", confidence=0.92),
            message=message,
            flow=None,
            step=None,
            flow_context=None,
            pending_action=None,
            history=[],
        )

        assert result["intent"] == "list_my_appointments"
        assert result["dialogue_act"] == "new_intent"


def test_option_ordinals_are_code_owned_and_weekdays_are_not_options():
    assert extract_option_number("opção 3") == 3
    assert extract_option_number("o segundo") == 2
    assert extract_option_number("a segunda opção") == 2
    assert extract_option_number("2ª opção") == 2
    assert extract_option_number("segunda-feira") is None
    assert extract_option_number("na segunda-feira") is None


def test_structured_doctor_and_time_resolve_cross_turn_references():
    query = resolve_contextual_query(
        "Pode ser com ela nesse horário",
        flow_context={
            "doctorId": "doctor-real",
            "doctorName": "Dra. Camila Ramos",
            "requestedDate": "2026-08-06",
            "requestedTime": "14:00",
        },
        pending_action=None,
        history=[],
    )

    assert "Dra. Camila Ramos" in query
    assert "2026-08-06" in query
    assert "14:00" in query
    assert "ela" not in query.lower()
    assert "nesse horário" not in query.lower()


def test_history_coreference_uses_only_an_unambiguous_assistant_antecedent():
    query = resolve_contextual_query(
        "Qual a especialidade dela?",
        flow_context=None,
        pending_action=None,
        history=[
            {"role": "user", "content": "Quais profissionais atendem?"},
            {
                "role": "assistant",
                "content": "A Dra. Camila Ramos atende na clínica.",
            },
        ],
    )

    assert query == "Qual a especialidade da Dra. Camila Ramos?"


def test_ambiguous_structured_pronoun_is_not_guessed():
    query = resolve_contextual_query(
        "Quero marcar com ela",
        flow_context={
            "offeredDoctors": [
                {"option": 1, "doctorId": "a", "doctorName": "Dra. Ana Lima"},
                {"option": 2, "doctorId": "b", "doctorName": "Dra. Bia Luz"},
            ]
        },
        pending_action=None,
        history=[],
    )

    assert query == "Quero marcar com ela"


def test_explicit_mid_flow_admin_switch_is_reconciled_in_code():
    result = reconcile_interpretation(
        _extracted(intent="reschedule", dialogue_act="continue_flow"),
        message="na verdade quero remarcar",
        flow="CANCEL",
        step="AWAITING_APPOINTMENT_SELECTION",
        flow_context={"offeredAppointments": []},
        pending_action=None,
        history=[],
    )

    assert result["intent"] == "reschedule"
    assert result["dialogue_act"] == "new_intent"


def test_unknown_discount_is_not_relabelled_as_insurance_or_payment():
    result = reconcile_interpretation(
        _extracted(intent="clinic_insurances", confidence=0.95),
        message="vocês oferecem desconto para funcionários da empresa XPTO?",
        flow=None,
        step=None,
        flow_context=None,
        pending_action=None,
        history=[],
    )

    assert result["intent"] == "clinic_info"
    assert result["confidence"] == 1.0


def test_persisted_entities_override_conflicting_model_extraction():
    result = reconcile_interpretation(
        _extracted(
            intent="schedule",
            doctor_name="medico inventado",
            specialty="cardiologia",
            date_iso="2030-01-01",
            time_brt="23:59",
            period="noite",
            selected_option=7,
            dialogue_act="continue_flow",
        ),
        message="a segunda opção",
        flow="SCHEDULE",
        step="AWAITING_SLOT_SELECTION",
        flow_context={
            "doctorId": "doctor-real",
            "doctorName": "Dra. Camila Ramos",
            "requestedDate": "2026-08-06",
            "offeredSlots": [
                {"option": 1, "doctorId": "doctor-real", "start": "slot-1"},
                {"option": 2, "doctorId": "doctor-real", "start": "slot-2"},
            ],
        },
        pending_action=None,
        history=[],
    )

    assert result["doctor_name"] is None
    assert result["specialty"] is None
    assert result["selected_option"] == 2
    assert result["date_iso"] is None
    assert result["time_brt"] is None
    assert result["period"] is None


def test_resolve_doctor_node_prefers_persisted_id_over_conflicting_name():
    class Backend:
        async def list_professionals(self):
            return [
                {"id": "doctor-real", "name": "Dra. Camila Ramos"},
                {"id": "doctor-other", "name": "Dr. Paulo Dias"},
            ]

    state = initial_state(
        message="com o Dr. Paulo",
        history=[],
        contact_id="contact",
        tenant_id="tenant",
        conversation_id="conversation",
        api_key="not-used",
        model=intent.DEFAULT_CLASSIFIER_MODEL,
    )
    state.update(
        active_flow="SCHEDULE",
        current_step="AWAITING_DATE",
        flow_context={
            "doctorId": "doctor-real",
            "doctorName": "Dra. Camila Ramos",
        },
        doctor_name_raw="paulo",
    )

    with patch.object(nodes, "_client", return_value=Backend()):
        result = asyncio.run(nodes.resolve_doctor_node(state))

    assert result["resolved_doctor"]["id"] == "doctor-real"
    assert result["trace"][-1] == "resolve_doctor:from_flow_context"


def test_prompt_and_default_model_are_explicitly_versioned():
    classifier = _CapturingClassifier(
        IntentResult(intent="greeting", confidence=0.99, risk="none")
    )
    with patch.object(intent, "build_classifier", return_value=classifier) as build:
        asyncio.run(
            intent.classify_intent(
                message="oi",
                history=[],
                api_key="not-used",
            )
        )

    build.assert_called_once_with("not-used", intent.DEFAULT_CLASSIFIER_MODEL)
    assert intent.CLASSIFIER_PROMPT_VERSION in classifier.messages[0].content
    assert intent.DEFAULT_CLASSIFIER_MODEL == "gpt-4o-mini-2024-07-18"
