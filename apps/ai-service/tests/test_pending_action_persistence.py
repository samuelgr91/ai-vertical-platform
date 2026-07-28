"""Integration tests for the cross-turn pending-action store.

These exercise the Postgres-backed persistence layer that replaced the
in-memory `_pending_store` dict. Two layers of coverage:

  1. HTTP-only smoke: hit GET/PUT/DELETE /conversations/:id/pending-action
     directly (mirrors test_reservation_and_dedup.py style — requires the
     Docker+API stack up).
  2. Module inspection: asserts the FastAPI service module carries no
     cross-turn dict any more. Runs without the stack.

Run from host:
    python apps/ai-service/tests/test_pending_action_persistence.py
"""
from __future__ import annotations

import asyncio
import importlib
import inspect
import sys
import uuid
from datetime import datetime, timedelta, timezone

import httpx

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

API = "http://127.0.0.1:3000/api"
TENANT_ID = "eecb4c0b-19da-4cb7-a91d-8e1fd82c1206"
CONTACT_ID = "b9a6b9fd-6b7e-4cfe-8b26-2f30740eed90"
# A tenant id that definitely doesn't own the created conversation. It doesn't
# even need to exist — the guard rejects on the (id, tenantId) mismatch first.
FOREIGN_TENANT_ID = "00000000-0000-0000-0000-0000000000ff"
TOKEN = "dev-internal-token-change-in-production"


def _headers(tenant_id: str = TENANT_ID) -> dict[str, str]:
    return {
        "x-internal-token": TOKEN,
        "x-tenant-id": tenant_id,
        "Content-Type": "application/json",
    }


def _envelope(expected_version: int, key: str) -> dict:
    """Point 3 — every mutation must carry the concurrency preconditions.

    The old unconditional PUT/DELETE routes are gone on purpose: there must be
    no way to mutate state without compare-and-set plus an idempotency key.
    """
    return {"expectedVersion": expected_version, "idempotencyKey": key}


async def _version_of(client: httpx.AsyncClient, conv_id: str) -> int:
    r = await client.get(f"{API}/conversations/{conv_id}/agent-state", headers=_headers())
    r.raise_for_status()
    return int(r.json().get("version") or 0)


async def _reserve_real_slot(client: httpx.AsyncClient) -> dict:
    """Create a genuine pre-reservation for the fixture contact.

    The Core API now validates the ids inside pendingAction.payload — they are
    what apply_pending actually executes on the next turn — so a random uuid is
    correctly refused. Building the payload from a REAL reservation keeps this
    suite exercising the persistence layer instead of a shape the backend would
    never accept.
    """
    profs = await client.get(f"{API}/professionals", headers=_headers())
    profs.raise_for_status()
    professional = profs.json()[0]

    today = datetime.now(timezone.utc).date()
    for offset in range(1, 15):
        day = (today + timedelta(days=offset)).isoformat()
        slots = await client.get(
            f"{API}/events/available-slots",
            headers=_headers(),
            params={"date": day, "professionalId": professional["id"]},
        )
        if slots.status_code != 200 or not slots.json():
            continue
        starts_at = slots.json()[0]
        r = await client.post(
            f"{API}/events/reserve",
            headers=_headers(),
            json={
                "title": "Consulta",
                "type": "consulta",
                "startsAt": starts_at,
                "contactId": CONTACT_ID,
                "professionalId": professional["id"],
            },
        )
        if r.status_code == 201:
            body = r.json()
            return {
                "kind": "schedule",
                "payload": {
                    "professional_id": professional["id"],
                    "professional_name": professional.get("name"),
                    "starts_iso_utc": starts_at,
                    "reservation_id": body["id"],
                    "reserved_until": body.get("reservedUntil"),
                },
                "summary": "Posso confirmar esse horário?",
            }
    raise RuntimeError("nenhum horário livre encontrado para criar a reserva de teste")


async def _release_reservation(client: httpx.AsyncClient, pending: dict) -> None:
    reservation_id = (pending.get("payload") or {}).get("reservation_id")
    if not reservation_id:
        return
    try:
        await client.post(f"{API}/events/{reservation_id}/release", headers=_headers(), json={})
    except Exception:
        pass


async def _new_conversation(client: httpx.AsyncClient) -> str:
    """Create a fresh WEB conversation for the fixture tenant/contact."""
    r = await client.post(
        f"{API}/conversations",
        headers=_headers(),
        json={"contactId": CONTACT_ID, "title": "pending-action-test"},
    )
    r.raise_for_status()
    return r.json()["id"]


async def _cleanup_conversation(client: httpx.AsyncClient, conv_id: str) -> None:
    # Best-effort clear through the versioned endpoint.
    try:
        version = await _version_of(client, conv_id)
        await client.post(
            f"{API}/conversations/{conv_id}/pending-action/clear",
            headers=_headers(),
            json=_envelope(version, f"cleanup-{uuid.uuid4()}"),
        )
    except Exception:
        pass


# ── HTTP tests ──────────────────────────────────────────────────────────────


async def test_get_missing_returns_null(client: httpx.AsyncClient) -> tuple[bool, str]:
    conv_id = await _new_conversation(client)
    try:
        r = await client.get(f"{API}/conversations/{conv_id}/pending-action", headers=_headers())
        if r.status_code != 200:
            return False, f"expected 200, got {r.status_code}: {r.text}"
        body = r.json()
        if body.get("pendingAction") is not None:
            return False, f"expected pendingAction=null, got {body}"
        return True, "GET on fresh conversation returns null pending"
    finally:
        await _cleanup_conversation(client, conv_id)


async def test_upsert_get_roundtrip(client: httpx.AsyncClient) -> tuple[bool, str]:
    conv_id = await _new_conversation(client)
    try:
        pending = await _reserve_real_slot(client)
        expires = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
        put = await client.put(
            f"{API}/conversations/{conv_id}/pending-action",
            headers=_headers(),
            json={
                "pendingAction": pending,
                "expiresAt": expires,
                **_envelope(0, f"rt-{uuid.uuid4()}"),
            },
        )
        if put.status_code != 200:
            return False, f"PUT expected 200, got {put.status_code}: {put.text}"

        get = await client.get(f"{API}/conversations/{conv_id}/pending-action", headers=_headers())
        if get.status_code != 200:
            return False, f"GET expected 200, got {get.status_code}"
        body = get.json()
        if body.get("pendingAction") != pending:
            return False, f"round-trip mismatch: {body.get('pendingAction')}"
        if not body.get("expiresAt"):
            return False, "expected expiresAt to be echoed back"
        return True, "PUT then GET returns the same pending action"
    finally:
        await _cleanup_conversation(client, conv_id)


async def test_upsert_replaces_prior(client: httpx.AsyncClient) -> tuple[bool, str]:
    conv_id = await _new_conversation(client)
    try:
        pending = await _reserve_real_slot(client)
        first = {**pending, "summary": "first"}
        # Only the summary changes: the ids inside the payload are validated
        # against the tenant AND the contact now, so a made-up event id would
        # (correctly) be refused.
        second = {**pending, "summary": "second"}
        await client.put(
            f"{API}/conversations/{conv_id}/pending-action",
            headers=_headers(),
            json={"pendingAction": first, **_envelope(0, f"first-{uuid.uuid4()}")},
        )
        # Second write must declare the version the first produced.
        await client.put(
            f"{API}/conversations/{conv_id}/pending-action",
            headers=_headers(),
            json={"pendingAction": second, **_envelope(1, f"second-{uuid.uuid4()}")},
        )
        get = await client.get(f"{API}/conversations/{conv_id}/pending-action", headers=_headers())
        body = get.json()
        if body.get("pendingAction", {}).get("summary") != "second":
            return False, f"expected 'second', got {body.get('pendingAction')}"
        return True, "PUT overwrites prior pending action"
    finally:
        await _cleanup_conversation(client, conv_id)


async def test_clear_then_get_is_null(client: httpx.AsyncClient) -> tuple[bool, str]:
    conv_id = await _new_conversation(client)
    try:
        await client.put(
            f"{API}/conversations/{conv_id}/pending-action",
            headers=_headers(),
            json={"pendingAction": await _reserve_real_slot(client), **_envelope(0, f"seed-{uuid.uuid4()}")},
        )
        key = f"clear-{uuid.uuid4()}"
        d = await client.post(
            f"{API}/conversations/{conv_id}/pending-action/clear",
            headers=_headers(),
            json=_envelope(1, key),
        )
        if d.status_code not in (200, 204):
            return False, f"clear unexpected {d.status_code}: {d.text}"
        g = await client.get(f"{API}/conversations/{conv_id}/pending-action", headers=_headers())
        if g.json().get("pendingAction") is not None:
            return False, "pending still present after clear"
        # Replaying the SAME key must not execute again nor bump the version.
        after = await _version_of(client, conv_id)
        d2 = await client.post(
            f"{API}/conversations/{conv_id}/pending-action/clear",
            headers=_headers(),
            json=_envelope(1, key),
        )
        if d2.status_code not in (200, 204):
            return False, f"replay unexpected {d2.status_code}: {d2.text}"
        if await _version_of(client, conv_id) != after:
            return False, "idempotent replay bumped the version"
        return True, "clear works and an identical replay is a no-op"
    finally:
        await _cleanup_conversation(client, conv_id)


async def test_cross_tenant_returns_not_found(client: httpx.AsyncClient) -> tuple[bool, str]:
    conv_id = await _new_conversation(client)
    try:
        r = await client.get(
            f"{API}/conversations/{conv_id}/pending-action",
            headers=_headers(FOREIGN_TENANT_ID),
        )
        if r.status_code != 404:
            return False, f"expected 404 cross-tenant, got {r.status_code}: {r.text}"
        return True, "cross-tenant GET is rejected with 404"
    finally:
        await _cleanup_conversation(client, conv_id)


async def test_expired_action_treated_as_absent(client: httpx.AsyncClient) -> tuple[bool, str]:
    conv_id = await _new_conversation(client)
    try:
        past = (datetime.now(timezone.utc) - timedelta(seconds=10)).isoformat()
        put = await client.put(
            f"{API}/conversations/{conv_id}/pending-action",
            headers=_headers(),
            json={
                "pendingAction": await _reserve_real_slot(client),
                "expiresAt": past,
                **_envelope(0, f"exp-{uuid.uuid4()}"),
            },
        )
        if put.status_code != 200:
            return False, f"PUT setup failed: {put.status_code} {put.text}"
        g = await client.get(f"{API}/conversations/{conv_id}/pending-action", headers=_headers())
        body = g.json()
        if body.get("pendingAction") is not None:
            return False, f"expected expired to be null, got {body}"
        # Second read confirms the server cleared it (not just filtered).
        g2 = await client.get(f"{API}/conversations/{conv_id}/pending-action", headers=_headers())
        if g2.json().get("pendingAction") is not None:
            return False, "expired action leaked on second read"
        return True, "expired pending is treated as absent and cleared"
    finally:
        await _cleanup_conversation(client, conv_id)


# ── Module inspection (no stack required) ───────────────────────────────────


import pathlib

_AGENT_DIR = pathlib.Path(__file__).resolve().parents[1] / "app" / "services" / "verticals" / "healthcare" / "agent"


async def test_no_in_memory_pending_store(_client: httpx.AsyncClient) -> tuple[bool, str]:
    src = (_AGENT_DIR / "service.py").read_text(encoding="utf-8").lower()
    if "_pending_store" in src:
        return False, "service.py source still mentions _pending_store"
    if "pending_store" in src and "backend" not in src:
        return False, "service.py source hints at an in-memory store"
    return True, "no in-memory pending-action store in service.py"


async def test_backend_client_exposes_pending_action_methods(_client: httpx.AsyncClient) -> tuple[bool, str]:
    src = (_AGENT_DIR / "backend.py").read_text(encoding="utf-8")
    for name in ("get_pending_action", "upsert_pending_action", "clear_pending_action"):
        if f"def {name}(" not in src:
            return False, f"backend.py missing {name}"
    return True, "BackendClient has get/upsert/clear pending-action methods"


# ── Runner ──────────────────────────────────────────────────────────────────


async def main() -> int:
    tests = [
        test_no_in_memory_pending_store,
        test_backend_client_exposes_pending_action_methods,
        test_get_missing_returns_null,
        test_upsert_get_roundtrip,
        test_upsert_replaces_prior,
        test_clear_then_get_is_null,
        test_cross_tenant_returns_not_found,
        test_expired_action_treated_as_absent,
    ]
    report: list[tuple[str, bool, str]] = []
    async with httpx.AsyncClient(timeout=15.0) as client:
        for t in tests:
            name = t.__name__
            try:
                ok, msg = await t(client)
            except httpx.ConnectError as exc:
                ok, msg = False, f"api unreachable: {exc}"
            except Exception as exc:
                ok, msg = False, f"crash: {exc}"
            print(f"{'PASS' if ok else 'FAIL'}  {name}  — {msg}")
            report.append((name, ok, msg))

    failed = sum(1 for _, ok, _ in report if not ok)
    total = len(report)
    print(f"\n{total - failed}/{total} pending-action tests passed.")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    import os
    # Allow running from repo root without setting PYTHONPATH.
    root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    if root not in sys.path:
        sys.path.insert(0, root)
    sys.exit(asyncio.run(main()))
