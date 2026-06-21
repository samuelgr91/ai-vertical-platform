"""Integration tests for Phase 5 handoff persistence.

These verify the full chain: web chat → AI service → Conversation.needsHandoff +
handoffReason persisted on the row.

The agent E2E suite only checks what the AI service returns over the wire. This
suite checks that the NestJS API actually writes the signal to Postgres so the
flag survives across requests and is auditable later.

Run from host:
    python apps/ai-service/tests/test_handoff_persistence.py
"""
from __future__ import annotations

import asyncio
import sys

import httpx

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

API = "http://127.0.0.1:3000/api"
TENANT_ID = "eecb4c0b-19da-4cb7-a91d-8e1fd82c1206"
CONTACT_ID = "b9a6b9fd-6b7e-4cfe-8b26-2f30740eed90"
TOKEN = "dev-internal-token-change-in-production"
HEADERS = {
    "x-internal-token": TOKEN,
    "x-tenant-id": TENANT_ID,
    "Content-Type": "application/json",
}


async def _make_conversation(client: httpx.AsyncClient) -> str:
    r = await client.post(
        f"{API}/conversations",
        headers=HEADERS,
        json={"contactId": CONTACT_ID, "title": "handoff persistence test"},
    )
    r.raise_for_status()
    return r.json()["id"]


async def _send(client: httpx.AsyncClient, conv_id: str, content: str) -> None:
    r = await client.post(
        f"{API}/conversations/{conv_id}/messages",
        headers=HEADERS,
        json={"content": content},
    )
    r.raise_for_status()


async def _get_conversation_flags(client: httpx.AsyncClient, conv_id: str) -> tuple[bool, str | None]:
    """List threads and return (needsHandoff, handoffReason) for our row."""
    r = await client.get(f"{API}/conversations", headers=HEADERS)
    r.raise_for_status()
    for c in r.json():
        if c["id"] == conv_id:
            return bool(c.get("needsHandoff")), c.get("handoffReason")
    raise RuntimeError(f"conversation {conv_id} not found in /conversations")


async def test_urgency_persists_handoff_with_reason_urgency(client: httpx.AsyncClient) -> tuple[bool, str]:
    conv_id = await _make_conversation(client)
    await _send(client, conv_id, "estou com dor no peito e falta de ar")
    needs, reason = await _get_conversation_flags(client, conv_id)
    if not needs:
        return False, f"needsHandoff was {needs}, expected True (conv={conv_id})"
    if reason != "urgency":
        return False, f"handoffReason was {reason!r}, expected 'urgency'"
    return True, f"urgency persisted needsHandoff=True reason='urgency' (conv={conv_id})"


async def test_rag_miss_persists_handoff_with_reason_rag_empty(client: httpx.AsyncClient) -> tuple[bool, str]:
    conv_id = await _make_conversation(client)
    await _send(client, conv_id, "vocês oferecem desconto para funcionários da empresa XPTO?")
    needs, reason = await _get_conversation_flags(client, conv_id)
    if not needs:
        return False, f"needsHandoff was {needs}, expected True (conv={conv_id})"
    if reason != "rag_empty":
        return False, f"handoffReason was {reason!r}, expected 'rag_empty'"
    return True, f"rag miss persisted needsHandoff=True reason='rag_empty' (conv={conv_id})"


async def test_normal_request_does_not_set_handoff(client: httpx.AsyncClient) -> tuple[bool, str]:
    conv_id = await _make_conversation(client)
    await _send(client, conv_id, "quais médicos vocês têm?")
    needs, reason = await _get_conversation_flags(client, conv_id)
    if needs:
        return False, f"expected needsHandoff=False on a normal request, got True with reason={reason!r}"
    return True, f"normal request did not set handoff (conv={conv_id})"


async def test_handoff_flag_is_sticky_across_turns(client: httpx.AsyncClient) -> tuple[bool, str]:
    """Once we set needsHandoff=True, a later safe turn must NOT clear it."""
    conv_id = await _make_conversation(client)
    await _send(client, conv_id, "estou com dor no peito e falta de ar")
    needs1, _ = await _get_conversation_flags(client, conv_id)
    if not needs1:
        return False, "urgency turn failed to set needsHandoff on first probe"
    await _send(client, conv_id, "quais médicos vocês têm?")
    needs2, reason2 = await _get_conversation_flags(client, conv_id)
    if not needs2:
        return False, f"flag was cleared by a later safe turn (reason now {reason2!r})"
    return True, f"flag stayed True after a normal follow-up (conv={conv_id})"


# ── Runner ───────────────────────────────────────────────────────────────────


async def main() -> int:
    tests = [
        test_urgency_persists_handoff_with_reason_urgency,
        test_rag_miss_persists_handoff_with_reason_rag_empty,
        test_normal_request_does_not_set_handoff,
        test_handoff_flag_is_sticky_across_turns,
    ]
    report: list[tuple[str, bool, str]] = []
    async with httpx.AsyncClient(timeout=120.0) as client:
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
    print(f"\n{total - failed}/{total} handoff persistence tests passed.")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
