"""Date helpers in America/Sao_Paulo. The LLM must never do calendar arithmetic."""
from __future__ import annotations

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


def date_context_prompt(now: datetime | None = None) -> str:
    """Pre-resolves relative dates so the LLM never guesses."""
    n = (now or now_brt()).astimezone(TZ)
    today = n.date()
    lines = [
        f"Agora: {n.strftime('%d/%m/%Y %H:%M')} ({WEEKDAYS_PT[n.weekday()]}, BRT).",
        "Datas resolvidas (use o YYYY-MM-DD correspondente):",
        f"  hoje              = {today.isoformat()}",
        f"  amanhã            = {(today + timedelta(days=1)).isoformat()}",
        f"  depois de amanhã  = {(today + timedelta(days=2)).isoformat()}",
    ]
    seen: set[int] = set()
    for offset in range(1, 8):
        d = today + timedelta(days=offset)
        if d.weekday() in seen:
            continue
        seen.add(d.weekday())
        lines.append(f"  {WEEKDAYS_PT[d.weekday()]:<17s} = {d.isoformat()}")
    return "\n".join(lines)


def to_iso_date(d: date) -> str:
    return d.isoformat()
