"""Date helpers in America/Sao_Paulo. The LLM must never do calendar arithmetic."""
from __future__ import annotations

import re
import unicodedata
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

TZ = ZoneInfo("America/Sao_Paulo")
UTC = ZoneInfo("UTC")

WEEKDAYS_PT = [
    "segunda-feira",
    "terça-feira",
    "quarta-feira",
    "quinta-feira",
    "sexta-feira",
    "sábado",
    "domingo",
]


def now_brt() -> datetime:
    return datetime.now(TZ)


def fmt_date_brt(iso_date: str) -> str:
    d = datetime.strptime(iso_date, "%Y-%m-%d").date()
    return f"{d.strftime('%d/%m/%Y')} ({WEEKDAYS_PT[d.weekday()]})"


def fmt_time_brt_from_iso(iso_dt: str) -> str:
    return datetime.fromisoformat(iso_dt.replace("Z", "+00:00")).astimezone(TZ).strftime("%H:%M")


def fmt_datetime_brt_from_iso(iso_dt: str) -> str:
    dt = datetime.fromisoformat(iso_dt.replace("Z", "+00:00")).astimezone(TZ)
    return f"{dt.strftime('%d/%m/%Y')} ({WEEKDAYS_PT[dt.weekday()]}) às {dt.strftime('%H:%M')}"


def parse_brt(s: str) -> datetime | None:
    s = s.strip()
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(s, fmt).replace(tzinfo=TZ)
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except Exception:
        return None


def brt_to_utc_iso(dt: datetime) -> str:
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _strip_accents(s: str) -> str:
    return "".join(
        c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c)
    )


def date_context_prompt(now: datetime | None = None) -> str:
    """Pre-resolves relative dates so the LLM never guesses.

    Two things patients do that used to break the mapping:
      * they type without accents ("terca", "sabado"). The table listed only
        the accented form, so the model failed to match the row and picked a
        neighbouring date — a real incident: "terca as 11h" resolved to the
        SUNDAY two rows above, and the reschedule was proposed for a day the
        clinic is closed.
      * they say a bare weekday name on that same weekday. The table only
        covers offsets 1..7, so "terça" said on a Tuesday means NEXT Tuesday —
        state it explicitly instead of leaving the model to infer it.
    """
    n = (now or now_brt()).astimezone(TZ)
    today = n.date()
    lines = [
        f"Agora: {n.strftime('%d/%m/%Y %H:%M')} ({WEEKDAYS_PT[n.weekday()]}, BRT).",
        "Datas resolvidas (use EXATAMENTE o YYYY-MM-DD correspondente):",
        f"  hoje / hj                        = {today.isoformat()}",
        f"  amanhã / amanha                  = {(today + timedelta(days=1)).isoformat()}",
        f"  depois de amanhã                 = {(today + timedelta(days=2)).isoformat()}",
    ]
    seen: set[int] = set()
    for offset in range(1, 8):
        d = today + timedelta(days=offset)
        if d.weekday() in seen:
            continue
        seen.add(d.weekday())
        full = WEEKDAYS_PT[d.weekday()]           # "terça-feira" / "sábado"
        short = full.split("-")[0]                 # "terça"      / "sábado"
        # Every spelling the patient may use, deduped, all pointing at one date.
        spellings: list[str] = []
        for form in (full, short, _strip_accents(short)):
            if form not in spellings:
                spellings.append(form)
        lines.append(f"  {' / '.join(spellings):<32s} = {d.isoformat()}")
    lines.append(
        "Um dia da semana citado sozinho significa a PRÓXIMA ocorrência futura "
        "dele (as datas acima já consideram isso) — nunca hoje, nunca uma data "
        "que não esteja nesta tabela."
    )
    return "\n".join(lines)


def to_iso_date(d: date) -> str:
    return d.isoformat()


# ── Weekday guard (Point 2 §3.3) ─────────────────────────────────────────────
#
# The classifier receives an exact resolved-dates table, yet textual history
# can still poison its arithmetic: with a prior turn containing
# "03/08/2026 (segunda-feira)" in view, "terca as 11h" came back as 2026-08-02
# — a SUNDAY — deterministically (temperature 0, reproduced 3/3). Same prompt
# without that history resolves correctly. Rather than trust the model, code
# recomputes the date whenever the patient named a weekday.

_WEEKDAY_TOKENS: dict[str, int] = {
    "segunda": 0, "segunda-feira": 0,
    "terca": 1, "terca-feira": 1,
    "quarta": 2, "quarta-feira": 2,
    "quinta": 3, "quinta-feira": 3,
    "sexta": 4, "sexta-feira": 4,
    "sabado": 5,
    "domingo": 6,
}

# "a segunda opção" is an ordinal, not Monday. Same for "terça alternativa".
_ORDINAL_FOLLOWERS = r"(?:opcao|opcoes|vez|alternativa|escolha)"
# An explicit calendar date ("30/07", "dia 8") means the patient pinned the day
# themselves — never override that with the next matching weekday.
_EXPLICIT_DATE_RE = re.compile(r"\d{1,2}\s*/\s*\d{1,2}|\bdia\s+\d{1,2}\b")


def next_weekday_iso(weekday: int, now: datetime | None = None) -> str:
    """Next FUTURE occurrence of `weekday` (0=Mon). Never returns today."""
    n = (now or now_brt()).astimezone(TZ)
    delta = (weekday - n.weekday()) % 7 or 7
    return (n.date() + timedelta(days=delta)).isoformat()


def weekday_mentioned_in(message: str) -> int | None:
    """Weekday index when the message names one as a DATE reference, else None."""
    m = _strip_accents(message.lower())
    if _EXPLICIT_DATE_RE.search(m):
        return None
    best: tuple[int, int] | None = None  # (position, weekday)
    for token, idx in _WEEKDAY_TOKENS.items():
        for match in re.finditer(rf"\b{re.escape(token)}\b(?!\s+{_ORDINAL_FOLLOWERS})", m):
            if best is None or match.start() < best[0]:
                best = (match.start(), idx)
    return best[1] if best else None


def enforce_weekday(message: str, date_iso: str | None, now: datetime | None = None) -> str | None:
    """Return the date the patient actually named.

    If they named a weekday and the model's `date_iso` lands on a DIFFERENT
    weekday, the model got it wrong — recompute deterministically. When the
    weekday already matches we leave the value alone, including when it is
    today: the model has "hoje" in the same table, so choosing today is a
    deliberate reading, and overriding it to next week would risk booking a
    week off. An hour that already passed is rejected downstream.
    """
    if not date_iso:
        return date_iso
    wd = weekday_mentioned_in(message)
    if wd is None:
        return date_iso
    try:
        parsed = datetime.strptime(date_iso, "%Y-%m-%d").date()
    except ValueError:
        return next_weekday_iso(wd, now)
    if parsed.weekday() == wd:
        return date_iso
    return next_weekday_iso(wd, now)
