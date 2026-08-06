from app.services.verticals.healthcare.agent import renderer


def test_manual_google_cancellation_never_invents_a_reason() -> None:
    reply = renderer.my_appointments(
        [],
        [
            {
                "type": "MANUAL_CANCELLATION",
                "startsAt": "2026-08-10T13:00:00.000Z",
                "professionalName": "Dr. Carlos",
                "reasonCode": "GOOGLE_MANUAL_DELETE_REASON_UNKNOWN",
            }
        ],
    )

    assert "cancelada manualmente" in reply
    assert "motivo não foi informado" in reply
    assert "entre em contato com a clínica" in reply.lower()


def test_manual_google_move_reports_old_and_new_time() -> None:
    reply = renderer.my_appointments(
        [
            {
                "startsAt": "2026-08-11T16:00:00.000Z",
                "professionalName": "Dr. Carlos",
            }
        ],
        [
            {
                "type": "MANUAL_RESCHEDULE",
                "startsAt": "2026-08-10T13:00:00.000Z",
                "newStartsAt": "2026-08-11T16:00:00.000Z",
                "professionalName": "Dr. Carlos",
            }
        ],
    )

    assert "movida manualmente" in reply
    assert "Dr. Carlos" in reply
    assert "Suas próximas consultas" in reply
