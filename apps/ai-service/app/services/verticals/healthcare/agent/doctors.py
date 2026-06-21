"""Doctor lookup and disambiguation.

The whole bug "patient asked for Carlos, system returned Camila" originates here:
a fuzzy lookup that silently fell back to a different doctor. This module is
strict — when in doubt, it returns 'none' or 'ambiguous' and the state machine
asks the patient to choose.
"""
from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from typing import Literal

from app.services.verticals.healthcare.agent.backend import BackendClient


Resolution = Literal["exact", "ambiguous", "none"]


@dataclass(frozen=True)
class DoctorMatch:
    resolution: Resolution
    doctor: dict | None        # the unique match, when resolution == "exact"
    candidates: list[dict]     # for "ambiguous" — at most 5
    queried_name: str          # the normalised name the patient asked for


def _normalise(s: str) -> str:
    """lowercase, strip accents, collapse spaces, drop honorifics."""
    s = s.strip().lower()
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    for honorific in ("doutor ", "doutora ", "dr ", "dra ", "dr. ", "dra. "):
        if s.startswith(honorific):
            s = s[len(honorific):]
            break
    return " ".join(s.split())


def _name_tokens(name: str) -> list[str]:
    return [t for t in _normalise(name).split() if t]


async def find_doctor_by_name(
    *,
    client: BackendClient,
    raw_name: str,
    cache: list[dict] | None = None,
) -> DoctorMatch:
    """Resolve a patient-typed doctor name against the live professional list.

    Rules (deliberately strict):
    - We compare normalised token sets, not substrings — "carlos" matches a
      doctor whose name contains "carlos" as a whole token, never "camila".
    - Exactly 1 match → 'exact'.
    - >1 match → 'ambiguous' (return up to 5 for the user to pick).
    - 0 matches → 'none' (caller offers full list or specialty fallback; we do
      NOT pick a "close" name on the patient's behalf).
    """
    query = _normalise(raw_name)
    query_tokens = set(query.split())
    if not query_tokens:
        return DoctorMatch("none", None, [], raw_name)

    professionals = cache if cache is not None else await client.list_professionals()

    matches: list[dict] = []
    for p in professionals:
        name_tokens = set(_name_tokens(p.get("name", "")))
        if query_tokens.issubset(name_tokens):
            matches.append(p)

    if len(matches) == 1:
        return DoctorMatch("exact", matches[0], [], raw_name)
    if len(matches) > 1:
        return DoctorMatch("ambiguous", None, matches[:5], raw_name)
    return DoctorMatch("none", None, [], raw_name)


def find_doctors_by_specialty(professionals: list[dict], specialty: str) -> list[dict]:
    """Filter the cached doctor list by specialty (normalised match).

    We accept both noun forms ('cardiologia') and adjective forms
    ('cardiologista' → 'cardiologia') before matching.
    """
    target = _normalise(specialty)
    aliases = {
        "cardiologista": "cardiologia",
        "ortopedista": "ortopedia",
        "dermatologista": "dermatologia",
        "psiquiatra": "psiquiatria",
        "ginecologista": "ginecologia",
        "clinico geral": "clinica geral",
        "clinica geral": "clinica geral",
    }
    target = aliases.get(target, target)
    out: list[dict] = []
    for p in professionals:
        spec_field = p.get("specialty") or p.get("specialties") or ""
        if isinstance(spec_field, list):
            normalised = [_normalise(s) for s in spec_field]
            if target in normalised:
                out.append(p)
        else:
            if target == _normalise(spec_field):
                out.append(p)
    return out
