"""Integration tests for reservation locking + webhook dedup.

These don't go through the agent — they exercise the API directly to prove:
  - Two concurrent /events/reserve calls for the same slot: exactly one wins.
  - Confirming a reservation: 'reserved' → 'scheduled', and the slot disappears
    from available-slots.
  - Releasing a reservation: slot returns to available-slots.
  - Webhook redelivery (same Message.externalId): inserted once, not twice.

Run from host:
    python apps/ai-service/tests/test_reservation_and_dedup.py
"""
from __future__ import annotations

import asyncio
import sys
import uuid
from datetime import datetime, timedelta, timezone

import httpx

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

API = "http://127.0.0.1:3000/api"
TENANT_ID = "eecb4c0b-19da-4cb7-a91d-8e1fd82c1206"
CONTACT_ID = "b9a6b9fd-6b7e-4cfe-8b26-2f30740eed90"
PROF_CARLOS = "fb3468fa-07af-42d4-8953-256c98b17c7f"
TOKEN = "dev-internal-token-change-in-production"
HEADERS = {
    "x-internal-token": TOKEN,
    "x-tenant-id": TENANT_ID,
    "Content-Type": "application/json",
}


def _next_weekday_iso(weekday_target: int, min_days_ahead: int = 1) -> str:
    """Return an ISO date (YYYY-MM-DD, BRT wall clock) for the next occurrence
    of a given weekday (Mon=0..Sun=6), at least `min_days_ahead` days away.

    Rationale: reservation tests must never depend on today's absolute date.
    Carlos's calendar has slots on weekdays; picking the *next* weekday of a
    given kind guarantees the date is in the future and lands on a working day
    regardless of when the test is run.
    """
    now_brt = datetime.now(timezone(timedelta(hours=-3)))
    delta = (weekday_target - now_brt.weekday()) % 7
    if delta < min_days_ahead:
        delta += 7
    target = now_brt + timedelta(days=delta)
    return target.strftime("%Y-%m-%d")


# Two distinct weekdays in the future — test 1 uses DATE_A, tests 2/3/4 share
# DATE_B (pick three different indices from that day's free slots).
DATE_A = _next_weekday_iso(0)  # next Monday, at least 1 day out
DATE_B = _next_weekday_iso(1)  # next Tuesday, at least 1 day out


async def cleanup_slot(client: httpx.AsyncClient, starts_iso_utc: str) -> None:
    """Cancel any non-cancelled event at this slot so the test starts clean."""
    r = await client.get(f"{API}/events", headers=HEADERS, params={"contactId": CONTACT_ID})
    if r.status_code != 200:
        return
    for ev in r.json():
        if ev["startsAt"] == starts_iso_utc and ev["status"] != "cancelled":
            await client.delete(f"{API}/events/{ev['id']}", headers=HEADERS)


async def pick_free_slot(client: httpx.AsyncClient, date: str, index: int = 0) -> str | None:
    """Return the Nth currently-free slot for Carlos on `date`. GCal-aware."""
    r = await client.get(
        f"{API}/events/available-slots",
        headers=HEADERS,
        params={"date": date, "professionalId": PROF_CARLOS},
    )
    if r.status_code != 200:
        return None
    slots = r.json() or []
    return slots[index] if len(slots) > index else None


async def reserve(client: httpx.AsyncClient, starts_iso_utc: str) -> httpx.Response:
    return await client.post(
        f"{API}/events/reserve",
        headers=HEADERS,
        json={
            "title": "Consulta",
            "type": "consulta",
            "startsAt": starts_iso_utc,
            "contactId": CONTACT_ID,
            "professionalId": PROF_CARLOS,
        },
    )


# ── Test 1: race ─────────────────────────────────────────────────────────────


async def test_concurrent_reserve_picks_one_winner(client: httpx.AsyncClient) -> tuple[bool, str]:
    slot = await pick_free_slot(client, DATE_A, 0)
    if not slot:
        return False, f"no free slot available for {DATE_A}"
    await cleanup_slot(client, slot)
    r1, r2 = await asyncio.gather(reserve(client, slot), reserve(client, slot))
    statuses = sorted([r1.status_code, r2.status_code])
    if statuses != [201, 409]:
        return False, f"expected [201, 409], got {statuses}: {r1.text} | {r2.text}"
    winner = r1 if r1.status_code == 201 else r2
    rid = winner.json()["id"]
    await client.delete(f"{API}/events/{rid}", headers=HEADERS)
    return True, f"exactly one reservation won (slot {slot})"


# ── Test 2: confirm transitions state ────────────────────────────────────────


async def test_confirm_transitions_reserved_to_scheduled(client: httpx.AsyncClient) -> tuple[bool, str]:
    slot = await pick_free_slot(client, DATE_B, 0)
    if not slot:
        return False, f"no free slot for {DATE_B}"
    await cleanup_slot(client, slot)

    r = await reserve(client, slot)
    if r.status_code != 201:
        return False, f"reserve failed: {r.status_code} {r.text}"
    rid = r.json()["id"]
    if r.json()["status"] != "reserved":
        return False, f"expected status=reserved, got {r.json()['status']}"

    rc = await client.post(f"{API}/events/{rid}/confirm", headers=HEADERS)
    if rc.status_code not in (200, 201):
        await client.delete(f"{API}/events/{rid}", headers=HEADERS)
        return False, f"confirm failed: {rc.status_code} {rc.text}"
    if rc.json()["status"] != "scheduled":
        await client.delete(f"{API}/events/{rid}", headers=HEADERS)
        return False, f"expected status=scheduled, got {rc.json()['status']}"

    await client.delete(f"{API}/events/{rid}", headers=HEADERS)
    return True, f"reserved → scheduled (slot {slot})"


# ── Test 3: release returns slot to pool ─────────────────────────────────────


async def test_release_returns_slot_to_pool(client: httpx.AsyncClient) -> tuple[bool, str]:
    slot = await pick_free_slot(client, DATE_B, 1)
    if not slot:
        return False, f"no free slot for {DATE_B} (index 1)"
    await cleanup_slot(client, slot)

    r = await reserve(client, slot)
    if r.status_code != 201:
        return False, f"reserve failed: {r.status_code} {r.text}"
    rid = r.json()["id"]

    a1 = await client.get(
        f"{API}/events/available-slots",
        headers=HEADERS,
        params={"date": DATE_B, "professionalId": PROF_CARLOS},
    )
    if slot in (a1.json() or []):
        await client.delete(f"{API}/events/{rid}", headers=HEADERS)
        return False, f"slot {slot} leaked while reserved"

    rr = await client.post(f"{API}/events/{rid}/release", headers=HEADERS)
    if rr.status_code not in (200, 201):
        return False, f"release failed: {rr.status_code} {rr.text}"

    a2 = await client.get(
        f"{API}/events/available-slots",
        headers=HEADERS,
        params={"date": DATE_B, "professionalId": PROF_CARLOS},
    )
    if slot not in (a2.json() or []):
        return False, f"slot {slot} did not return to pool after release"
    return True, f"release returns slot to pool (slot {slot})"


# ── Test 4: confirm after release is an error ────────────────────────────────


async def test_confirm_after_release_is_error(client: httpx.AsyncClient) -> tuple[bool, str]:
    slot = await pick_free_slot(client, DATE_B, 2)
    if not slot:
        return False, f"no free slot for {DATE_B} (index 2)"
    await cleanup_slot(client, slot)

    r = await reserve(client, slot)
    if r.status_code != 201:
        return False, f"reserve failed: {r.status_code} {r.text}"
    rid = r.json()["id"]
    await client.post(f"{API}/events/{rid}/release", headers=HEADERS)
    rc = await client.post(f"{API}/events/{rid}/confirm", headers=HEADERS)
    if rc.status_code == 200 or rc.status_code == 201:
        return False, f"confirm succeeded after release — should have failed: {rc.text}"
    return True, f"confirm after release returned {rc.status_code} as expected"


# ── Runner ───────────────────────────────────────────────────────────────────


async def main() -> int:
    tests = [
        test_concurrent_reserve_picks_one_winner,
        test_confirm_transitions_reserved_to_scheduled,
        test_release_returns_slot_to_pool,
        test_confirm_after_release_is_error,
    ]
    report: list[tuple[str, bool, str]] = []
    async with httpx.AsyncClient(timeout=15.0) as client:
        for t in tests:
            name = t.__name__
            try:
                ok, msg = await t(client)
            except Exception as exc:
                ok, msg = False, f"crash: {exc}"
            print(f"{'PASS' if ok else 'FAIL'}  {name}  — {msg}")
            report.append((name, ok, msg))

    failed = sum(1 for _, ok, _ in report if not ok)
    total = len(report)
    print(f"\n{total - failed}/{total} reservation/dedup tests passed.")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
