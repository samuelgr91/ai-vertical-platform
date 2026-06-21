"""Adversarial tests for doctor resolution.

Test #1 is the regression that triggered this rewrite: patient asks for
"doutor carlos", system must NEVER silently fall back to "Camila Ramos".
"""
from __future__ import annotations

import asyncio

import pytest

from app.services.verticals.healthcare.agent import renderer as R
from app.services.verticals.healthcare.agent.doctors import (
    DoctorMatch,
    _normalise,
    find_doctor_by_name,
    find_doctors_by_specialty,
)


DOCTORS = [
    {"id": "1", "name": "Dra. Camila Ramos", "specialty": "cardiologia", "crm": "CRM 12345/SP"},
    {"id": "2", "name": "Dr. Carlos Mendes", "specialty": "ortopedia", "crm": "CRM 54321/SP"},
    {"id": "3", "name": "Dra. Ana Souza", "specialty": "dermatologia", "crm": "CRM 11111/SP"},
    {"id": "4", "name": "Dra. Ana Lima", "specialty": "ginecologia", "crm": "CRM 22222/SP"},
]


class FakeClient:
    """Stub BackendClient. Only list_professionals is exercised here."""

    def __init__(self, doctors):
        self._doctors = doctors

    async def list_professionals(self, specialty=None):
        return list(self._doctors)


def _run(coro):
    return asyncio.get_event_loop().run_until_complete(coro)


# ── Normalisation sanity ──────────────────────────────────────────────────────

class TestNormalise:
    def test_strips_accents_and_honorifics(self):
        assert _normalise("Dr. Carlos") == "carlos"
        assert _normalise("Dra. Ana Souza") == "ana souza"
        assert _normalise("DOUTORA Camila Ramos") == "camila ramos"
        assert _normalise("doutor  carlos  mendes  ") == "carlos mendes"


# ── The regression: "carlos" must not become "camila" ─────────────────────────

class TestNoSilentFallback:
    def test_carlos_matches_only_carlos(self):
        # Both 'Camila' and 'Carlos' start with 'ca' — a substring matcher would
        # fail this test. Token-set match guarantees we never confuse them.
        match = _run(find_doctor_by_name(client=FakeClient(DOCTORS), raw_name="carlos"))
        assert match.resolution == "exact"
        assert match.doctor["name"] == "Dr. Carlos Mendes"

    def test_camila_matches_only_camila(self):
        match = _run(find_doctor_by_name(client=FakeClient(DOCTORS), raw_name="camila"))
        assert match.resolution == "exact"
        assert match.doctor["name"] == "Dra. Camila Ramos"

    def test_unknown_name_returns_none_not_a_guess(self):
        match = _run(find_doctor_by_name(client=FakeClient(DOCTORS), raw_name="paulo"))
        assert match.resolution == "none"
        assert match.doctor is None

    def test_ambiguous_first_name_lists_candidates_not_picks_one(self):
        match = _run(find_doctor_by_name(client=FakeClient(DOCTORS), raw_name="ana"))
        assert match.resolution == "ambiguous"
        assert match.doctor is None
        names = {d["name"] for d in match.candidates}
        assert names == {"Dra. Ana Souza", "Dra. Ana Lima"}

    def test_partial_token_does_not_match(self):
        """`car` is NOT a doctor — must not match Carlos."""
        match = _run(find_doctor_by_name(client=FakeClient(DOCTORS), raw_name="car"))
        assert match.resolution == "none"

    def test_with_honorific_and_accents(self):
        match = _run(find_doctor_by_name(client=FakeClient(DOCTORS), raw_name="Dr. Carlos"))
        assert match.resolution == "exact"
        assert match.doctor["id"] == "2"


# ── Renderer mismatch guard ───────────────────────────────────────────────────

class TestRendererMismatchGuard:
    def test_blocks_render_when_returned_doctor_differs_from_ask(self):
        """If somehow a payload for Camila reaches the renderer while the
        patient asked for Carlos, render must raise — never silently format."""
        with pytest.raises(R.RenderMismatch):
            R.available_slots(
                asked_doctor_name="carlos",
                doctor_name="Dra. Camila Ramos",
                date_iso="2026-06-20",
                slots_iso=["2026-06-20T11:00:00.000Z"],
            )

    def test_blocks_render_for_next_available_too(self):
        with pytest.raises(R.RenderMismatch):
            R.next_available(
                asked_doctor_name="carlos",
                doctor_name="Dra. Camila Ramos",
                date_iso="2026-06-20",
                slots_iso=["2026-06-20T08:00:00.000Z"],
            )

    def test_allows_render_when_asked_subset_of_returned(self):
        """`carlos` ⊂ `Dr. Carlos Mendes` is correct — must not raise."""
        # 14:00 UTC == 11:00 BRT (UTC-3, no DST).
        out = R.available_slots(
            asked_doctor_name="carlos",
            doctor_name="Dr. Carlos Mendes",
            date_iso="2026-06-20",
            slots_iso=["2026-06-20T14:00:00.000Z"],
        )
        assert "Dr. Carlos Mendes" in out
        assert "11:00" in out

    def test_allows_render_when_no_doctor_was_asked(self):
        """Patient gave specialty only — system picked a doctor — no mismatch."""
        out = R.next_available(
            asked_doctor_name=None,
            doctor_name="Dra. Camila Ramos",
            date_iso="2026-06-20",
            slots_iso=["2026-06-20T08:00:00.000Z"],
        )
        assert "Camila Ramos" in out

    def test_doctor_not_found_template_includes_asked_name_and_real_list(self):
        out = R.doctor_not_found("paulo", DOCTORS)
        assert "paulo" in out
        assert "Dr. Carlos Mendes" in out
        assert "Dra. Camila Ramos" in out


# ── Specialty filter ──────────────────────────────────────────────────────────

class TestSpecialtyFilter:
    def test_matches_noun_form(self):
        out = find_doctors_by_specialty(DOCTORS, "cardiologia")
        assert [d["name"] for d in out] == ["Dra. Camila Ramos"]

    def test_matches_adjective_form(self):
        out = find_doctors_by_specialty(DOCTORS, "cardiologista")
        assert [d["name"] for d in out] == ["Dra. Camila Ramos"]

    def test_returns_empty_when_no_match(self):
        out = find_doctors_by_specialty(DOCTORS, "neurologia")
        assert out == []
