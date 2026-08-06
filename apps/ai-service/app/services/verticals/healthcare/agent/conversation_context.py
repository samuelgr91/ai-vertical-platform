"""Deterministic context policy for the healthcare intent classifier.

The model interprets language. This module decides which historical messages
it may see and reconciles that interpretation with the structured state stored
in PostgreSQL. Operational entities in ``flow_context`` and ``pending_action``
always outrank free-form text or model output.
"""
from __future__ import annotations

from dataclasses import dataclass
import re
import unicodedata
from typing import Any, Literal, Mapping, Sequence


HistoryRole = Literal["user", "assistant"]

HISTORY_MAX_MESSAGES = 10
HISTORY_MAX_MESSAGE_CHARS = 1_200
HISTORY_MAX_TOTAL_CHARS = 6_000


@dataclass(frozen=True)
class HistoryWindow:
    """A bounded, role-safe history window in chronological order."""

    messages: list[dict[str, str]]
    omitted_count: int
    omitted_user_count: int
    omitted_assistant_count: int

    @property
    def omission_summary(self) -> str | None:
        if not self.omitted_count:
            return None
        return (
            "Resumo determinístico do histórico omitido pela janela: "
            f"{self.omitted_count} mensagens "
            f"({self.omitted_user_count} do paciente e "
            f"{self.omitted_assistant_count} da recepcionista). "
            "Nenhuma entidade operacional deve ser recuperada desse resumo; "
            "o estado estruturado é a fonte de verdade."
        )


def _truncate_content(content: str) -> str:
    """Bound one message while preserving both its beginning and ending."""

    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", content).strip()
    if len(cleaned) <= HISTORY_MAX_MESSAGE_CHARS:
        return cleaned
    marker = "\n[…conteúdo intermediário omitido…]\n"
    available = HISTORY_MAX_MESSAGE_CHARS - len(marker)
    head = available // 2
    return f"{cleaned[:head]}{marker}{cleaned[-(available - head):]}"


def prepare_history(history: Sequence[Mapping[str, Any]] | None) -> HistoryWindow:
    """Normalize roles and apply deterministic message/character ceilings.

    Invalid entries and ``system`` messages are ignored. ``agent`` is accepted
    only as a backwards-compatible alias for ``assistant`` at this internal
    boundary; the HTTP contract itself accepts only the canonical roles.
    """

    cleaned: list[dict[str, str]] = []
    for item in history or ():
        role_raw = item.get("role")
        if role_raw == "agent":
            role_raw = "assistant"
        if role_raw not in ("user", "assistant"):
            continue
        content_raw = item.get("content")
        if not isinstance(content_raw, str):
            continue
        content = _truncate_content(content_raw)
        if not content:
            continue
        cleaned.append({"role": role_raw, "content": content})

    selected = cleaned[-HISTORY_MAX_MESSAGES:]
    while len(selected) > 1 and sum(len(item["content"]) for item in selected) > HISTORY_MAX_TOTAL_CHARS:
        selected.pop(0)

    omitted = cleaned[: len(cleaned) - len(selected)]
    return HistoryWindow(
        messages=selected,
        omitted_count=len(omitted),
        omitted_user_count=sum(item["role"] == "user" for item in omitted),
        omitted_assistant_count=sum(item["role"] == "assistant" for item in omitted),
    )


def _fold(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value)
    without_accents = "".join(char for char in decomposed if not unicodedata.combining(char))
    return re.sub(r"[^a-z0-9]+", " ", without_accents.lower()).strip()


_NUMBER_OPTION_RE = re.compile(
    r"\bop[cç][aã]o(?:\s+n[uú]mero)?\s*(\d{1,2})\b",
    re.IGNORECASE,
)
_BARE_NUMBER_RE = re.compile(r"^\s*(\d{1,2})\s*$")
_NUMERIC_ORDINAL_RE = re.compile(
    r"(?:^|\b(?:a|o)\s+)(\d{1,2})\s*[ªºoa](?:\s+op[cç][aã]o)?\b",
    re.IGNORECASE,
)
_ORDINAL_WORDS = {
    "primeiro": 1,
    "primeira": 1,
    "segundo": 2,
    "segunda": 2,
    "terceiro": 3,
    "terceira": 3,
    "quarto": 4,
    "quarta": 4,
    "quinto": 5,
    "quinta": 5,
    "sexto": 6,
    "sexta": 6,
    "setimo": 7,
    "setima": 7,
    "oitavo": 8,
    "oitava": 8,
    "nono": 9,
    "nona": 9,
    "decimo": 10,
    "decima": 10,
}
_ORDINAL_WORD_RE = re.compile(
    r"\b(?:(?:a|o)\s+("
    + "|".join(_ORDINAL_WORDS)
    + r")|("
    + "|".join(_ORDINAL_WORDS)
    + r")\s+op[cç][aã]o)\b(?!\s+feira)",
    re.IGNORECASE,
)


def extract_option_number(message: str) -> int | None:
    """Read an explicit numbered/ordinal option without confusing weekdays."""

    match = (
        _NUMBER_OPTION_RE.search(message)
        or _BARE_NUMBER_RE.match(message)
        or _NUMERIC_ORDINAL_RE.search(message)
    )
    if match:
        return int(match.group(1))
    ordinal = _ORDINAL_WORD_RE.search(_fold(message))
    if not ordinal:
        return None
    return _ORDINAL_WORDS[ordinal.group(1) or ordinal.group(2)]


_AFFIRMATIVE_PHRASES = {
    "sim",
    "sim pode",
    "sim pode confirmar",
    "pode",
    "pode sim",
    "pode confirmar",
    "confirmo",
    "confirmar",
    "isso",
    "isso mesmo",
    "exato",
    "exatamente",
    "claro",
    "claro que sim",
    "correto",
    "perfeito",
    "ok",
    "okay",
    "quero sim",
}
_NEGATIVE_PHRASES = {
    "nao",
    "nao pode",
    "nao quero",
    "agora nao",
    "melhor nao",
    "deixa pra la",
    "deixe pra la",
    "esquece",
    "esqueca",
}
_ACTION_CONFIRMATIONS = {
    "schedule": {"pode agendar", "pode marcar", "agende", "marque"},
    "cancel": {"pode cancelar", "cancele", "pode desmarcar", "desmarque"},
    "reschedule": {"pode remarcar", "pode reagendar", "remarque", "reagende"},
}


def short_confirmation(message: str, pending_kind: str | None) -> bool | None:
    """Resolve a short yes/no only when a structured pending action exists."""

    if not pending_kind:
        return None
    if "👍" in message:
        return True
    folded = _fold(message)
    if folded in _AFFIRMATIVE_PHRASES:
        return True
    if folded in _NEGATIVE_PHRASES:
        return False
    if folded in _ACTION_CONFIRMATIONS.get(pending_kind, set()):
        return True
    return None


_ABANDON_RE = re.compile(
    r"\b(?:deixa|deixe)\s+(?:isso\s+)?pra\s+l[aá]\b|"
    r"\besque(?:ce|ça)\s+(?:isso|esse\s+processo)?\b|"
    r"\bn[aã]o\s+quero\s+mais\b|"
    r"\bcancel(?:a|e)\s+(?:esse|o)\s+processo\b|"
    r"\bpar(?:a|e)\s+(?:esse|o)\s+processo\b",
    re.IGNORECASE,
)
_PERSON_PRONOUN_RE = re.compile(
    r"\b(?:com\s+)?(?:ele|ela|dele|dela|nele|nela)\b",
    re.IGNORECASE,
)


def requests_flow_abandonment(message: str) -> bool:
    return bool(_ABANDON_RE.search(message))


def has_person_pronoun(message: str) -> bool:
    return bool(_PERSON_PRONOUN_RE.search(message))


def _doctor_gender(name: str) -> Literal["m", "f"] | None:
    folded = _fold(name)
    if folded.startswith(("dra ", "doutora ")):
        return "f"
    if folded.startswith(("dr ", "doutor ")):
        return "m"
    return None


def _pronoun_gender(message: str) -> Literal["m", "f"] | None:
    folded = _fold(message)
    masculine = bool(re.search(r"\b(ele|dele|nele)\b", folded))
    feminine = bool(re.search(r"\b(ela|dela|nela)\b", folded))
    if masculine == feminine:
        return None
    return "m" if masculine else "f"


_DOCTOR_IN_TEXT_RE = re.compile(
    r"\b(?:Dr(?:a)?\.?|Doutor(?:a)?)\s+"
    r"[A-ZÁÀÂÃÉÊÍÓÔÕÚÇ][\wÁÀÂÃÉÊÍÓÔÕÚÇáàâãéêíóôõúç-]*"
    r"(?:\s+[A-ZÁÀÂÃÉÊÍÓÔÕÚÇ][\wÁÀÂÃÉÊÍÓÔÕÚÇáàâãéêíóôõúç-]*){0,3}",
)
_DATE_TIME_IN_TEXT_RE = re.compile(
    r"\b\d{1,2}/\d{1,2}(?:/\d{2,4})?"
    r"(?:[^\n.!?]{0,35})\b\d{1,2}:\d{2}\b",
)
_TIME_REFERENCE_RE = re.compile(
    r"\b(?:esse|este|aquele|nesse|neste|naquele)\s+hor[aá]rio\b",
    re.IGNORECASE,
)


def _dedupe(values: Sequence[str]) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for value in values:
        key = _fold(value)
        if value and key not in seen:
            seen.add(key)
            result.append(value)
    return result


def _history_doctors(history: Sequence[Mapping[str, Any]]) -> list[str]:
    for item in reversed(history):
        if item.get("role") != "assistant":
            continue
        content = item.get("content")
        if not isinstance(content, str):
            continue
        matches = _dedupe(_DOCTOR_IN_TEXT_RE.findall(content))
        if matches:
            return matches
    return []


def _structured_doctors(
    flow_context: Mapping[str, Any],
    pending_action: Mapping[str, Any],
) -> tuple[list[str], list[str]]:
    pinned: list[str] = []
    offered: list[str] = []
    if isinstance(flow_context.get("doctorName"), str):
        pinned.append(flow_context["doctorName"])
    payload = pending_action.get("payload")
    if isinstance(payload, Mapping) and isinstance(payload.get("professional_name"), str):
        pinned.append(payload["professional_name"])
    for key in ("offeredDoctors", "offeredAppointments"):
        options = flow_context.get(key)
        if not isinstance(options, list):
            continue
        for option in options:
            if isinstance(option, Mapping) and isinstance(option.get("doctorName"), str):
                offered.append(option["doctorName"])
    return _dedupe(pinned), _dedupe(offered)


def _time_anchor(
    flow_context: Mapping[str, Any],
    pending_action: Mapping[str, Any],
    history: Sequence[Mapping[str, Any]],
) -> str | None:
    payload = pending_action.get("payload")
    if isinstance(payload, Mapping):
        date = payload.get("date_iso")
        time = payload.get("time_brt")
        if isinstance(date, str) and isinstance(time, str):
            return f"de {date} às {time}"
    date = flow_context.get("requestedDate")
    time = flow_context.get("requestedTime")
    if isinstance(date, str) and isinstance(time, str):
        return f"de {date} às {time}"
    slots = flow_context.get("offeredSlots")
    if isinstance(slots, list) and len(slots) == 1:
        start = slots[0].get("start") if isinstance(slots[0], Mapping) else None
        if isinstance(start, str):
            return f"iniciado em {start}"
    for item in reversed(history):
        if item.get("role") != "assistant":
            continue
        content = item.get("content")
        if isinstance(content, str):
            match = _DATE_TIME_IN_TEXT_RE.search(content)
            if match:
                return match.group(0)
    return None


def resolve_contextual_query(
    message: str,
    *,
    flow_context: Mapping[str, Any] | None,
    pending_action: Mapping[str, Any] | None,
    history: Sequence[Mapping[str, Any]],
) -> str:
    """Ground common references in persisted state, then bounded history.

    Ambiguous references remain untouched. The classifier's own rewrite is
    intentionally not trusted as an entity source.
    """

    context = flow_context or {}
    pending = pending_action or {}
    query = message

    pinned, offered = _structured_doctors(context, pending)
    gender = _pronoun_gender(message)
    doctor: str | None = None
    if gender is not None:
        candidates = [name for name in pinned if _doctor_gender(name) == gender]
        if len(candidates) == 1:
            doctor = candidates[0]
        elif not candidates:
            candidates = [name for name in offered if _doctor_gender(name) == gender]
            if len(candidates) == 1:
                doctor = candidates[0]
        if doctor is None and not pinned and not offered:
            candidates = [
                name for name in _history_doctors(history)
                if _doctor_gender(name) == gender
            ]
            if len(candidates) == 1:
                doctor = candidates[0]

    if doctor:
        if gender == "f":
            query = re.sub(r"\bcom\s+ela\b", f"com {doctor}", query, flags=re.IGNORECASE)
            query = re.sub(r"\b(?:dela|nela)\b", f"da {doctor}", query, flags=re.IGNORECASE)
            query = re.sub(r"\bela\b", doctor, query, flags=re.IGNORECASE)
        else:
            query = re.sub(r"\bcom\s+ele\b", f"com {doctor}", query, flags=re.IGNORECASE)
            query = re.sub(r"\b(?:dele|nele)\b", f"do {doctor}", query, flags=re.IGNORECASE)
            query = re.sub(r"\bele\b", doctor, query, flags=re.IGNORECASE)

    anchor = _time_anchor(context, pending, history)
    if anchor:
        query = _TIME_REFERENCE_RE.sub(f"o horário {anchor}", query)
    return query


_ADMIN_INTENTS = {"schedule", "cancel", "reschedule"}
_UNVERIFIED_BENEFIT_RE = re.compile(
    r"\b(?:desconto|promo[cç][aã]o|cortesia|benef[ií]cio\s+corporativo)\b",
    re.IGNORECASE,
)
_EXPLICIT_APPOINTMENT_CANCELLATION_RE = re.compile(
    r"^(?:por\s+favor\s+)?"
    r"(?:(?:eu\s+)?(?:quero|preciso)\s+|gostaria\s+de\s+|"
    r"(?:voce\s+)?(?:pode|poderia)\s+)?"
    r"(?:cancelar|cancele|cancela|desmarcar|desmarque|desmarca)\b"
    r".*\b(?:minha\s+)?(?:consulta|agendamento|horario)\b"
)
_NEGATED_APPOINTMENT_CANCELLATION_RE = re.compile(
    r"\bnao\s+(?:quero\s+|preciso\s+|pode\s+|va\s+)?"
    r"(?:cancelar|cancele|cancela|desmarcar|desmarque|desmarca)\b"
)
_FLOW_HOME_INTENT = {
    "SCHEDULE": "schedule",
    "CANCEL": "cancel",
    "RESCHEDULE": "reschedule",
}
_SELECTION_STEPS = {
    "AWAITING_DOCTOR",
    "AWAITING_SLOT_SELECTION",
    "AWAITING_APPOINTMENT_SELECTION",
}


def reconcile_interpretation(
    extracted: Mapping[str, Any],
    *,
    message: str,
    flow: str | None,
    step: str | None,
    flow_context: Mapping[str, Any] | None,
    pending_action: Mapping[str, Any] | None,
    history: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    """Apply deterministic conversational rules over validated model output."""

    result = dict(extracted)
    context = flow_context or {}
    pending = pending_action or {}
    pending_kind = pending.get("kind") if isinstance(pending.get("kind"), str) else None
    confirmation = short_confirmation(message, pending_kind)

    # Discounts/promotions are not equivalent to the configured insurance or
    # payment lists. Route them to grounded clinic information so an unknown
    # company benefit produces the safe RAG miss/handoff instead of an
    # unrelated list that appears to answer "yes".
    if _UNVERIFIED_BENEFIT_RE.search(message):
        result.update(intent="clinic_info", confidence=1.0)

    # An explicit command about the patient's own appointment is an
    # administrative mutation, never a listing request.  The narrow lexical
    # floor prevents a model classification such as ``list_my_appointments``
    # from delaying the confirmation flow by one turn.  Informational phrases
    # (for example, "minha consulta foi cancelada?") do not match because they
    # contain no action verb, and negated commands remain non-executable.
    folded_message = _fold(message)
    explicit_appointment_cancellation = bool(
        _EXPLICIT_APPOINTMENT_CANCELLATION_RE.search(folded_message)
    ) and not _NEGATED_APPOINTMENT_CANCELLATION_RE.search(folded_message)
    if confirmation is None and explicit_appointment_cancellation:
        result.update(
            intent="cancel",
            confidence=1.0,
            affirmative=None,
        )

    if confirmation is not None:
        result.update(
            intent="confirm" if confirmation else "decline",
            confidence=1.0,
            affirmative=confirmation,
            dialogue_act="continue_flow" if flow else "new_intent",
            selected_option=None,
        )
    elif not pending and result.get("intent") in ("confirm", "decline"):
        # A free-standing "sim/não" cannot trigger an operation without its
        # corresponding structured pending action.
        result.update(
            intent="unknown",
            confidence=0.0,
            affirmative=None,
            dialogue_act="new_intent",
        )

    selected = extract_option_number(message)
    if flow:
        home_intent = _FLOW_HOME_INTENT.get(flow)
        intent = result.get("intent")
        if requests_flow_abandonment(message) and not (
            intent in _ADMIN_INTENTS and intent != home_intent
        ):
            result["dialogue_act"] = "abandon_flow"
            result["selected_option"] = None
        elif intent in _ADMIN_INTENTS and intent != home_intent:
            # Graph code will release resources and clear the old flow before
            # routing this explicit administrative switch.
            result["dialogue_act"] = "new_intent"
            result["selected_option"] = None
        elif selected is not None and step in _SELECTION_STEPS:
            result["dialogue_act"] = "select_option"
            result["selected_option"] = selected
        elif step == "AWAITING_DOCTOR" and (
            result.get("doctor_name")
            or result.get("specialty")
            or has_person_pronoun(message)
        ):
            result["dialogue_act"] = "continue_flow"
            result["selected_option"] = None
        elif step == "AWAITING_DATE" and (
            result.get("date_iso")
            or result.get("time_brt")
            or result.get("period")
        ):
            result["dialogue_act"] = "continue_flow"
            result["selected_option"] = None
        elif step == "AWAITING_SLOT_SELECTION" and result.get("time_brt"):
            result["dialogue_act"] = "continue_flow"
            result["selected_option"] = None
        elif confirmation is None:
            result["dialogue_act"] = "new_intent"
            result["selected_option"] = None
    else:
        result["dialogue_act"] = "new_intent"
        result["selected_option"] = None

    # Persisted operational entities outrank anything inferred from text.
    if flow == "SCHEDULE" and isinstance(context.get("doctorId"), str):
        result["doctor_name"] = None
        result["specialty"] = None
    if step == "AWAITING_SLOT_SELECTION" and result.get("selected_option") is not None:
        # The selected offered slot supplies its own date/time in code.
        result["date_iso"] = None
        result["time_brt"] = None
        result["period"] = None

    result["resolved_query"] = resolve_contextual_query(
        message,
        flow_context=context,
        pending_action=pending,
        history=history,
    )
    return result
