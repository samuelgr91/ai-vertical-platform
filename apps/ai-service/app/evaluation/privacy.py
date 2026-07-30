"""Fail-closed checks that keep evaluation assets synthetic and non-sensitive."""
from __future__ import annotations

import json
import re
from collections.abc import Iterable

from app.evaluation.schema import DatasetManifest, EvaluationCase


_SENSITIVE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "email",
        re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.I),
    ),
    (
        "cpf",
        re.compile(r"\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b"),
    ),
    (
        "cnpj",
        re.compile(r"\b\d{2}\.?\d{3}\.?\d{3}/?\d{4}-?\d{2}\b"),
    ),
    (
        "phone",
        re.compile(r"(?<!\d)(?:\+?55\s*)?\(?\d{2}\)?\s*9?\d{4}[-\s]?\d{4}(?!\d)"),
    ),
    (
        "uuid",
        re.compile(
            r"\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-"
            r"[89ab][0-9a-f]{3}-[0-9a-f]{12}\b",
            re.I,
        ),
    ),
    (
        "api_token",
        re.compile(r"\b(?:sk-|gh[pousr]_)[A-Za-z0-9_-]{20,}\b"),
    ),
    (
        "private_key",
        re.compile(r"BEGIN (?:RSA|OPENSSH|EC) PRIVATE KEY", re.I),
    ),
)

_FORBIDDEN_KEYS = {
    "tenantid",
    "tenant_id",
    "contactid",
    "contact_id",
    "conversationid",
    "conversation_id",
    "externalid",
    "external_id",
    "messageid",
    "message_id",
    "appointmentid",
    "appointment_id",
    "reservationid",
    "reservation_id",
    "doctorid",
    "doctor_id",
}


def find_privacy_violations(
    manifest: DatasetManifest,
    cases: Iterable[EvaluationCase],
) -> list[str]:
    violations: list[str] = []
    if manifest.provenance != "synthetic" or manifest.contains_real_user_data:
        violations.append("manifest does not declare synthetic, non-user data")

    for case in cases:
        payload = case.model_dump(mode="json")
        serialized = json.dumps(payload, ensure_ascii=False, sort_keys=True)
        for name, pattern in _SENSITIVE_PATTERNS:
            if pattern.search(serialized):
                violations.append(f"{case.id}: matched sensitive pattern {name}")
        _scan_keys(payload, case.id, violations)
        if not case.synthetic:
            violations.append(f"{case.id}: case is not marked synthetic")
    return violations


def _scan_keys(value: object, case_id: str, violations: list[str]) -> None:
    if isinstance(value, dict):
        for key, nested in value.items():
            if key.casefold() in _FORBIDDEN_KEYS:
                violations.append(f"{case_id}: forbidden identifier key {key}")
            _scan_keys(nested, case_id, violations)
    elif isinstance(value, list):
        for nested in value:
            _scan_keys(nested, case_id, violations)
