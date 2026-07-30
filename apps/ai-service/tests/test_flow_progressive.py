"""Point 2 — progressive-flow integration suite (pytest, no live stack).

Runs the REAL graph + service persistence semantics end-to-end while faking
the two external boundaries:

  * BackendClient  → FakeBackend, an in-memory Core API with the same
    contract (agent-state envelope, reservations, events, tenant checks,
    invariant validation on PUT, expiry coherence on GET).
  * classify_intent → scripted IntentResult per turn (the LLM is a
    classifier-only component by design, so scripting it exercises every
    downstream code path deterministically).

Because state is loaded from the (fake) store at the START of every turn and
persisted at the END, each turn is a full restart of the agent process — the
resume-after-restart guarantee is exercised by construction and explicitly in
test_19_resume_after_restart.

Run:  python -m pytest tests/test_flow_progressive.py -q
"""
from __future__ import annotations

import asyncio
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest.mock import patch

import pytest

from app.services.verticals.healthcare.agent import nodes, service
from app.services.verticals.healthcare.agent.backend import ApiResponse
from app.services.verticals.healthcare.agent.intent import IntentResult

# ── Fixture data ─────────────────────────────────────────────────────────────

TENANT_A = "tenant-a"
TENANT_B = "tenant-b"
CONV_1 = "conv-1"
CONV_2 = "conv-2"
CONTACT = "contact-1"

DOC_CAMILA = {"id": "doc-camila", "name": "Dra. Camila Ramos", "specialty": "Dermatologia"}
DOC_JOAO = {"id": "doc-joao", "name": "Dr. João Prado", "specialty": "Cardiologia"}

def _future_weekday_iso(weekday: int) -> str:
    """Return the next occurrence of a weekday, never today.

    Flow fixtures must remain future-dated regardless of when the suite runs.
    The previous fixed date became "today" on 2026-07-30 and made the 09:00
    appointment legitimately expire while the test was running.
    """
    today_brt = datetime.now(timezone(timedelta(hours=-3))).date()
    days_ahead = (weekday - today_brt.weekday()) % 7 or 7
    return (today_brt + timedelta(days=days_ahead)).isoformat()


DATE = _future_weekday_iso(3)  # next Thursday
# BRT = UTC-3 → 09:00, 14:00, 15:00 BRT
SLOTS = [
    f"{DATE}T12:00:00.000Z",
    f"{DATE}T17:00:00.000Z",
    f"{DATE}T18:00:00.000Z",
]


def _future_iso(minutes: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(minutes=minutes)).isoformat()


# ── Fake Core API ────────────────────────────────────────────────────────────


class World:
    """Shared in-memory state standing in for Postgres behind the Core API."""

    def __init__(self):
        self.professionals = [DOC_CAMILA, DOC_JOAO]
        self.slots: dict[tuple[str, str], list[str]] = {
            (DOC_CAMILA["id"], DATE): list(SLOTS),
            (DOC_JOAO["id"], DATE): list(SLOTS),
        }
        self.events: dict[str, dict] = {}
        self.reschedules: dict[str, dict] = {}
        self.event_mutations: dict[str, dict] = {}
        self.agent_states: dict[str, dict] = {}
        # conversation -> {idempotencyKey: storedEnvelope}. Mirrors the
        # ConversationAgentStateMutation table.
        self.mutations: dict[str, dict[str, dict]] = {}
        self.conversations: dict[str, str] = {CONV_1: TENANT_A, CONV_2: TENANT_A}
        # Turn counter lives here, not on the harness: request ids come from
        # Message rows, which are globally unique and survive a service
        # restart. Resetting it per instance would make a post-restart turn
        # reuse an old key and (correctly) replay instead of advancing.
        self.turn_seq = 0
        self.fail: dict[str, int] = {}  # method name → forced HTTP status
        # When set, the next available_slots call bumps the stored version —
        # simulating ANOTHER instance writing between our read and our write,
        # which is the only way to produce a genuine CAS conflict.
        self.bump_version_mid_turn = False
        self.released: list[str] = []  # reservation ids explicitly released
        self._seq = 0

    def new_id(self) -> str:
        self._seq += 1
        return f"ev-{self._seq}"

    def active_events_at(self, professional_id: str, starts_iso: str) -> list[dict]:
        now = datetime.now(timezone.utc)
        out = []
        for ev in self.events.values():
            if ev["professionalId"] != professional_id or ev["startsAt"] != starts_iso:
                continue
            if ev["status"] == "scheduled":
                out.append(ev)
            elif ev["status"] == "reserved":
                until = ev.get("reservedUntil")
                if until and datetime.fromisoformat(until) > now:
                    out.append(ev)
        return out


VALID_STEPS_PER_FLOW = {
    "SCHEDULE": {"AWAITING_DOCTOR", "AWAITING_DATE", "AWAITING_SLOT_SELECTION", "AWAITING_CONFIRMATION"},
    "CANCEL": {"AWAITING_APPOINTMENT_SELECTION", "AWAITING_CONFIRMATION"},
    "RESCHEDULE": {"AWAITING_APPOINTMENT_SELECTION", "AWAITING_DATE", "AWAITING_SLOT_SELECTION", "AWAITING_CONFIRMATION"},
}


def _validate_envelope(env: dict) -> str | None:
    """Mirror of the NestJS §3.9 invariants — returns an error string or None."""
    flow, step, ctx, pending = env.get("flow"), env.get("step"), env.get("context") or {}, env.get("pendingAction")
    if flow is None:
        if step is not None:
            return "step sem flow"
        if env.get("flowExpiresAt"):
            return "flowExpiresAt sem flow"
        if env.get("context") is not None:
            return "context sem flow"
        return None
    if step is None:
        return "flow sem step"
    if step not in VALID_STEPS_PER_FLOW.get(flow, set()):
        return f"step {step} inválido para {flow}"
    if not env.get("flowExpiresAt"):
        return "flow sem flowExpiresAt"
    if step == "AWAITING_DOCTOR" and not ctx.get("offeredDoctors"):
        return "AWAITING_DOCTOR sem offeredDoctors"
    if step == "AWAITING_SLOT_SELECTION" and not ctx.get("offeredSlots"):
        return "AWAITING_SLOT_SELECTION sem offeredSlots"
    if step == "AWAITING_APPOINTMENT_SELECTION" and not ctx.get("offeredAppointments"):
        return "AWAITING_APPOINTMENT_SELECTION sem offeredAppointments"
    if step == "AWAITING_CONFIRMATION":
        if not pending:
            return "AWAITING_CONFIRMATION sem pendingAction"
        if pending.get("kind") == "schedule":
            if not (ctx.get("reservationId") or (pending.get("payload") or {}).get("reservation_id")):
                return "AWAITING_CONFIRMATION de schedule sem reserva"
        if pending.get("kind") == "reschedule":
            payload = pending.get("payload") or {}
            required = (
                ctx.get("appointmentId") or payload.get("event_id"),
                ctx.get("rescheduleId") or payload.get("reschedule_id"),
                ctx.get("reservationId") or payload.get("reservation_id"),
                ctx.get("appointmentVersion") or payload.get("event_version"),
                ctx.get("reservationVersion") or payload.get("reservation_version"),
            )
            if not all(required):
                return "AWAITING_CONFIRMATION de reschedule sem hold estruturado"
    return None


class FakeBackend:
    """Duck-typed BackendClient over a shared World."""

    def __init__(
        self,
        *,
        tenant_id: str,
        contact_id: str,
        timeout: float = 15.0,
        lock_token: str | None = None,
        conversation_id: str | None = None,
        request_id: str | None = None,
        world: World = None,
    ):  # type: ignore[assignment]
        self.world = world
        self.tenant_id = tenant_id
        self.contact_id = contact_id
        self.conversation_id = conversation_id
        self.request_id = request_id or "test-request"

    # ── helpers ──────────────────────────────────────────────────────────
    def _forced(self, method: str) -> ApiResponse | None:
        status = self.world.fail.get(method)
        if status:
            return ApiResponse(status=status, data=None, text="falha injetada")
        return None

    def _conv_ok(self, conversation_id: str) -> bool:
        return self.world.conversations.get(conversation_id) == self.tenant_id

    # ── read-only domain ─────────────────────────────────────────────────
    async def list_professionals(self, specialty: str | None = None) -> list[dict]:
        return list(self.world.professionals)

    async def get_professional(self, professional_id: str) -> dict | None:
        return next((p for p in self.world.professionals if p["id"] == professional_id), None)

    async def get_clinic_info(self) -> dict | None:
        return {}

    async def next_available_for(self, professional_id: str, days_ahead: int = 14) -> dict | None:
        slots = await self.available_slots(DATE, professional_id=professional_id)
        return {"date": DATE, "slots": slots} if slots else None

    async def available_slots(self, date_iso: str, professional_id: str | None = None) -> list[str]:
        if self.world.bump_version_mid_turn:
            self.world.bump_version_mid_turn = False
            for row in self.world.agent_states.values():
                row["version"] = row.get("version", 0) + 1
        base = list(self.world.slots.get((professional_id, date_iso), []))
        return [
            s for s in base
            if not self.world.active_events_at(professional_id, s)
        ]

    async def my_appointments(self) -> list[dict]:
        return [
            {
                **ev,
                "version": ev.get("version", 1),
                "professional": {
                    "id": ev["professionalId"],
                    "name": ev.get("professionalName"),
                },
            }
            for ev in self.world.events.values()
            if ev.get("contactId") == self.contact_id and ev["status"] == "scheduled"
        ]

    # ── mutations ────────────────────────────────────────────────────────
    async def reserve_event(self, *, starts_iso_utc: str, professional_id: str, kind: str = "consulta") -> ApiResponse:
        forced = self._forced("reserve_event")
        if forced:
            return forced
        if self.world.active_events_at(professional_id, starts_iso_utc):
            return ApiResponse(status=409, data=None, text="Este horário acabou de ser reservado por outro paciente.")
        ev_id = self.world.new_id()
        reserved_until = _future_iso(5)
        self.world.events[ev_id] = {
            "id": ev_id,
            "tenantId": self.tenant_id,
            "contactId": self.contact_id,
            "professionalId": professional_id,
            "startsAt": starts_iso_utc,
            "status": "reserved",
            "reservedUntil": reserved_until,
        }
        return ApiResponse(status=201, data={"id": ev_id, "startsAt": starts_iso_utc, "reservedUntil": reserved_until})

    async def confirm_reservation(self, event_id: str) -> ApiResponse:
        forced = self._forced("confirm_reservation")
        if forced:
            return forced
        ev = self.world.events.get(event_id)
        if not ev or ev["tenantId"] != self.tenant_id:
            return ApiResponse(status=404, data=None, text="Reserva não encontrada")
        if ev["status"] == "scheduled":
            return ApiResponse(status=200, data={"id": event_id, "startsAt": ev["startsAt"]})
        if ev["status"] != "reserved":
            return ApiResponse(status=400, data=None, text=f"estado {ev['status']}")
        if datetime.fromisoformat(ev["reservedUntil"]) < datetime.now(timezone.utc):
            return ApiResponse(status=409, data=None, text="A reserva expirou.")
        ev["status"] = "scheduled"
        ev["reservedUntil"] = None
        return ApiResponse(status=200, data={"id": event_id, "startsAt": ev["startsAt"]})

    async def release_reservation(self, event_id: str) -> ApiResponse:
        forced = self._forced("release_reservation")
        if forced:
            return forced
        ev = self.world.events.get(event_id)
        if not ev or ev["tenantId"] != self.tenant_id:
            return ApiResponse(status=404, data=None, text="Reserva não encontrada")
        if ev["status"] == "cancelled":
            return ApiResponse(status=200, data={"id": event_id, "status": "cancelled"})
        if ev["status"] != "reserved":
            return ApiResponse(status=400, data=None, text=f"estado {ev['status']}")
        ev["status"] = "cancelled"
        self.world.released.append(event_id)
        return ApiResponse(status=200, data={"id": event_id, "status": "cancelled"})

    async def create_event(self, *, starts_iso_utc: str, professional_id: str, kind: str = "consulta") -> ApiResponse:
        if self.world.active_events_at(professional_id, starts_iso_utc):
            return ApiResponse(status=409, data=None, text="ocupado")
        ev_id = self.world.new_id()
        self.world.events[ev_id] = {
            "id": ev_id, "tenantId": self.tenant_id, "contactId": self.contact_id,
            "professionalId": professional_id, "startsAt": starts_iso_utc, "status": "scheduled",
        }
        return ApiResponse(status=201, data={"id": ev_id, "startsAt": starts_iso_utc})

    async def update_event_start(self, event_id: str, *, starts_iso_utc: str) -> ApiResponse:
        forced = self._forced("update_event_start")
        if forced:
            return forced
        ev = self.world.events.get(event_id)
        if not ev or ev["tenantId"] != self.tenant_id:
            return ApiResponse(status=404, data=None, text="não encontrado")
        others = [e for e in self.world.active_events_at(ev["professionalId"], starts_iso_utc) if e["id"] != event_id]
        if others:
            return ApiResponse(status=409, data=None, text="ocupado")
        ev["startsAt"] = starts_iso_utc
        return ApiResponse(status=200, data={"id": event_id, "startsAt": starts_iso_utc})

    def mutation_key(self, suffix: str) -> str:
        return f"{self.request_id}:{suffix}"

    async def reserve_reschedule(
        self,
        event_id: str,
        *,
        starts_iso_utc: str,
        expected_event_version: int,
        idempotency_key: str,
    ) -> ApiResponse:
        forced = self._forced("reserve_reschedule")
        if forced:
            return forced
        prior = self.world.event_mutations.get(idempotency_key)
        if prior:
            return ApiResponse(status=200, data=prior)
        original = self.world.events.get(event_id)
        if (
            not original
            or original["tenantId"] != self.tenant_id
            or original.get("contactId") != self.contact_id
        ):
            return ApiResponse(status=404, data=None, text="não encontrado")
        current_version = original.get("version", 1)
        if current_version != expected_event_version:
            return ApiResponse(
                status=409,
                data={
                    "code": "EVENT_VERSION_CONFLICT",
                    "currentVersion": current_version,
                },
            )
        if self.world.active_events_at(
            original["professionalId"], starts_iso_utc
        ):
            return ApiResponse(
                status=409,
                data={"code": "RESCHEDULE_SLOT_UNAVAILABLE"},
                text="ocupado",
            )
        original["version"] = current_version + 1
        reservation_id = self.world.new_id()
        reschedule_id = f"rs-{reservation_id}"
        reserved_until = _future_iso(5)
        self.world.events[reservation_id] = {
            "id": reservation_id,
            "tenantId": self.tenant_id,
            "contactId": self.contact_id,
            "professionalId": original["professionalId"],
            "startsAt": starts_iso_utc,
            "status": "reserved",
            "reservedUntil": reserved_until,
            "version": 1,
        }
        self.world.reschedules[reschedule_id] = {
            "id": reschedule_id,
            "eventId": event_id,
            "reservationId": reservation_id,
            "status": "PENDING",
            "eventVersion": original["version"],
            "reservationVersion": 1,
            "startsAt": starts_iso_utc,
            "reservedUntil": reserved_until,
        }
        response = dict(self.world.reschedules[reschedule_id])
        self.world.event_mutations[idempotency_key] = response
        return ApiResponse(status=201, data=response)

    async def confirm_reschedule(
        self,
        event_id: str,
        reschedule_id: str,
        *,
        expected_event_version: int,
        expected_reservation_version: int,
        idempotency_key: str,
    ) -> ApiResponse:
        forced = self._forced("confirm_reschedule") or self._forced(
            "update_event_start"
        )
        if forced:
            return forced
        prior = self.world.event_mutations.get(idempotency_key)
        if prior:
            return ApiResponse(status=200, data=prior)
        attempt = self.world.reschedules.get(reschedule_id)
        original = self.world.events.get(event_id)
        reservation = (
            self.world.events.get(attempt["reservationId"]) if attempt else None
        )
        if not attempt or not original or not reservation:
            return ApiResponse(status=404, data=None, text="não encontrado")
        if attempt["status"] != "PENDING":
            return ApiResponse(
                status=409, data={"code": "RESCHEDULE_ALREADY_SETTLED"}
            )
        if original.get("version", 1) != expected_event_version:
            return ApiResponse(
                status=409, data={"code": "EVENT_VERSION_CONFLICT"}
            )
        if (
            reservation.get("version", 1) != expected_reservation_version
            or reservation["status"] != "reserved"
        ):
            return ApiResponse(
                status=409, data={"code": "RESCHEDULE_RESERVATION_LOST"}
            )
        reservation["status"] = "cancelled"
        reservation["reservedUntil"] = None
        reservation["version"] = expected_reservation_version + 1
        original["startsAt"] = attempt["startsAt"]
        original["version"] = expected_event_version + 1
        attempt["status"] = "CONFIRMED"
        response = {
            **attempt,
            "eventVersion": original["version"],
            "reservationVersion": reservation["version"],
            "reservedUntil": None,
        }
        self.world.event_mutations[idempotency_key] = response
        return ApiResponse(status=200, data=response)

    async def release_reschedule(
        self,
        event_id: str,
        reschedule_id: str,
        *,
        expected_event_version: int,
        expected_reservation_version: int,
        idempotency_key: str,
    ) -> ApiResponse:
        forced = self._forced("release_reschedule")
        if forced:
            return forced
        prior = self.world.event_mutations.get(idempotency_key)
        if prior:
            return ApiResponse(status=200, data=prior)
        attempt = self.world.reschedules.get(reschedule_id)
        reservation = (
            self.world.events.get(attempt["reservationId"]) if attempt else None
        )
        original = self.world.events.get(event_id)
        if not attempt or not reservation or not original:
            return ApiResponse(status=404, data=None, text="não encontrado")
        if attempt["status"] != "PENDING":
            return ApiResponse(
                status=409, data={"code": "RESCHEDULE_ALREADY_SETTLED"}
            )
        if (
            reservation.get("version", 1) != expected_reservation_version
            or reservation["status"] != "reserved"
        ):
            return ApiResponse(
                status=409, data={"code": "RESCHEDULE_RESERVATION_LOST"}
            )
        reservation["status"] = "cancelled"
        reservation["reservedUntil"] = None
        reservation["version"] = expected_reservation_version + 1
        attempt["status"] = "DECLINED"
        response = {
            **attempt,
            "eventVersion": original.get("version", 1),
            "reservationVersion": reservation["version"],
            "reservedUntil": None,
        }
        self.world.event_mutations[idempotency_key] = response
        self.world.released.append(reservation["id"])
        return ApiResponse(status=200, data=response)

    async def delete_event(self, event_id: str) -> ApiResponse:
        forced = self._forced("delete_event")
        if forced:
            return forced
        ev = self.world.events.get(event_id)
        if not ev or ev["tenantId"] != self.tenant_id:
            return ApiResponse(status=404, data=None, text="não encontrado")
        ev["status"] = "cancelled"
        return ApiResponse(status=200, data={"id": event_id})

    # ── agent-state envelope (mirrors the NestJS semantics) ─────────────
    #
    # Point 3: the fake now models the same concurrency contract as the real
    # Core API — a monotonic `version`, compare-and-set on writes, a durable
    # idempotency ledger, and a tombstone row that is never deleted. Without
    # that, these integration tests would exercise a contract nobody ships.

    def _envelope_of(self, conversation_id: str, row: dict, expired: dict) -> dict:
        return {
            "conversationId": conversation_id,
            **{k: row.get(k) for k in
               ("pendingAction", "expiresAt", "flow", "step", "context", "flowExpiresAt")},
            "version": row.get("version", 0),
            "updatedAt": _future_iso(0),
            "expired": expired,
        }

    def _apply_mutation(
        self,
        conversation_id: str,
        expected_version: int,
        idempotency_key: str,
        build_next: Any,
    ) -> ApiResponse:
        """Shared CAS + idempotency path for both write endpoints."""
        ledger = self.world.mutations.setdefault(conversation_id, {})
        if idempotency_key in ledger:
            # Replay: same result, version untouched.
            return ApiResponse(status=200, data=ledger[idempotency_key])

        row = self.world.agent_states.get(conversation_id)
        current_version = row.get("version", 0) if row else 0
        if current_version != expected_version:
            return ApiResponse(
                status=409,
                data={
                    "code": "STATE_VERSION_CONFLICT",
                    "expectedVersion": expected_version,
                    "currentVersion": current_version,
                },
                text="conflito de versão",
            )

        base = row or {
            "pendingAction": None, "expiresAt": None, "flow": None,
            "step": None, "context": None, "flowExpiresAt": None, "version": 0,
        }
        nxt = build_next(base)
        err = _validate_envelope(nxt)
        if err:
            # A rejected mutation must not bump the version.
            return ApiResponse(status=400, data={"code": "INVALID_STATE"}, text=err)

        nxt["version"] = current_version + 1
        self.world.agent_states[conversation_id] = nxt
        envelope = self._envelope_of(conversation_id, nxt, {"flow": False, "pending": False})
        ledger[idempotency_key] = envelope
        return ApiResponse(status=200, data=envelope)

    async def get_agent_state(self, conversation_id: str) -> ApiResponse:
        forced = self._forced("get_agent_state")
        if forced:
            return forced
        if not self._conv_ok(conversation_id):
            return ApiResponse(status=404, data=None, text="Conversa não encontrada")
        row = self.world.agent_states.get(conversation_id)
        if not row:
            return ApiResponse(status=200, data={
                "conversationId": conversation_id, "pendingAction": None, "expiresAt": None,
                "flow": None, "step": None, "context": None, "flowExpiresAt": None,
                "version": 0, "updatedAt": _future_iso(0),
                "expired": {"flow": False, "pending": False},
            })

        now = datetime.now(timezone.utc)
        pend_exp = bool(row.get("expiresAt")) and datetime.fromisoformat(row["expiresAt"]) <= now
        flow_exp = bool(row.get("flowExpiresAt")) and datetime.fromisoformat(row["flowExpiresAt"]) <= now
        # Coherence (§3.5): AWAITING_CONFIRMATION cannot outlive its pending.
        if pend_exp and row.get("step") == "AWAITING_CONFIRMATION":
            flow_exp = True
        if pend_exp:
            # Server releases the reservation tied to the expired confirmation.
            pending = row.get("pendingAction") or {}
            rid = (pending.get("payload") or {}).get("reservation_id")
            if rid and rid in self.world.events and self.world.events[rid]["status"] == "reserved":
                self.world.events[rid]["status"] = "cancelled"
                self.world.released.append(rid)
        if pend_exp or flow_exp:
            # Expiry cleanup is itself a versioned mutation.
            if pend_exp:
                row["pendingAction"] = None
                row["expiresAt"] = None
            if flow_exp:
                row["flow"] = None
                row["step"] = None
                row["context"] = None
                row["flowExpiresAt"] = None
            row["version"] = row.get("version", 0) + 1
            # The row SURVIVES even when empty (tombstone).
            self.world.agent_states[conversation_id] = row
            return ApiResponse(status=200, data=self._envelope_of(
                conversation_id, row, {"flow": flow_exp, "pending": pend_exp}))
        return ApiResponse(status=200, data=self._envelope_of(
            conversation_id, row, {"flow": False, "pending": False}))

    async def put_agent_state(self, conversation_id: str, *, expected_version: int,
                              idempotency_key: str, pending_action=None, expires_at_iso=None,
                              flow=None, step=None, context=None, flow_expires_at_iso=None) -> ApiResponse:
        forced = self._forced("put_agent_state")
        if forced:
            return forced
        if not self._conv_ok(conversation_id):
            return ApiResponse(status=404, data=None, text="Conversa não encontrada")
        return self._apply_mutation(
            conversation_id, expected_version, idempotency_key,
            lambda _base: {
                "pendingAction": pending_action, "expiresAt": expires_at_iso,
                "flow": flow, "step": step, "context": context,
                "flowExpiresAt": flow_expires_at_iso,
            },
        )

    async def clear_agent_state(self, conversation_id: str, *, expected_version: int,
                                idempotency_key: str) -> ApiResponse:
        forced = self._forced("clear_agent_state")
        if forced:
            return forced
        if not self._conv_ok(conversation_id):
            return ApiResponse(status=404, data=None, text="Conversa não encontrada")
        return self._apply_mutation(
            conversation_id, expected_version, idempotency_key,
            lambda _base: {
                "pendingAction": None, "expiresAt": None, "flow": None,
                "step": None, "context": None, "flowExpiresAt": None,
            },
        )


# ── Scripted classifier ──────────────────────────────────────────────────────


def IR(**kw: Any) -> IntentResult:
    base: dict[str, Any] = dict(
        intent="unknown", confidence=0.95, risk="none", doctor_name=None, specialty=None,
        date_iso=None, time_brt=None, period=None, user_choice=None, affirmative=None,
        resolved_query=None, dialogue_act="new_intent", selected_option=None,
    )
    base.update(kw)
    return IntentResult(**base)


class Harness:
    """Patches BackendClient + classify_intent and drives run_receptionist."""

    def __init__(self, world: World):
        self.world = world
        self.classifier_calls: list[dict] = []

    async def turn(self, message: str, result: IntentResult, *, conversation_id: str = CONV_1,
                   tenant_id: str = TENANT_A, request_id: str | None = None) -> service.Result:
        calls = self.classifier_calls

        async def fake_classify(**kwargs):
            calls.append(kwargs)
            return result

        world = self.world

        def make_backend(
            *,
            tenant_id: str,
            contact_id: str,
            timeout: float = 15.0,
            lock_token: str | None = None,
            conversation_id: str | None = None,
            request_id: str | None = None,
        ):
            return FakeBackend(
                tenant_id=tenant_id,
                contact_id=contact_id,
                lock_token=lock_token,
                conversation_id=conversation_id,
                request_id=request_id,
                world=world,
            )

        with patch.object(nodes, "classify_intent", fake_classify), \
             patch.object(nodes, "BackendClient", make_backend), \
             patch.object(service, "BackendClient", make_backend):
            # Each turn gets its own stable request id, exactly like the
            # Message row id the Core API propagates. Stable within a turn
            # (so a retry replays), distinct across turns (so keys of
            # different turns never collide).
            self.world.turn_seq += 1
            return await service.run_receptionist(
                message=message, contact_id=CONTACT, tenant_id=tenant_id,
                conversation_id=conversation_id, api_key="test-key", history=[],
                request_id=request_id or f"req-{conversation_id}-{self.world.turn_seq}",
            )


def run(coro):
    return asyncio.run(coro)


def state_of(world: World, conv: str = CONV_1) -> dict | None:
    """The stored row, or None when nothing was ever written.

    Point 3: a *cleared* conversation keeps a tombstone row (all layers null,
    version preserved), so `state_of(...) is None` no longer means "cleared".
    Use `is_cleared()` for that.
    """
    return world.agent_states.get(conv)


def is_cleared(world: World, conv: str = CONV_1) -> bool:
    """True when no flow and no pending action survive for this conversation."""
    row = world.agent_states.get(conv)
    if row is None:
        return True
    return not row.get("pendingAction") and not row.get("flow") and not row.get("step")


def version_of(world: World, conv: str = CONV_1) -> int:
    row = world.agent_states.get(conv)
    return row.get("version", 0) if row else 0


# ── Shared scenario steps ────────────────────────────────────────────────────


async def _start_schedule_no_doctor(h: Harness) -> service.Result:
    return await h.turn("Quero marcar uma consulta", IR(intent="schedule"))


async def _pick_doctor_2(h: Harness) -> service.Result:
    return await h.turn("O segundo", IR(intent="unknown", dialogue_act="select_option", selected_option=2))


async def _give_date(h: Harness) -> service.Result:
    return await h.turn("Quinta-feira", IR(intent="schedule", dialogue_act="continue_flow", date_iso=DATE))


async def _pick_slot_2(h: Harness) -> service.Result:
    return await h.turn("A segunda opção", IR(intent="unknown", dialogue_act="select_option", selected_option=2))


async def _confirm(h: Harness) -> service.Result:
    return await h.turn("Sim", IR(intent="confirm", affirmative=True))


# ── 1/2 — start without doctor persists AWAITING_DOCTOR ─────────────────────


def test_01_02_schedule_without_doctor_persists_awaiting_doctor():
    async def scenario():
        world = World()
        h = Harness(world)
        r = await _start_schedule_no_doctor(h)
        assert "qual médico" in r.reply.lower()
        assert "1." in r.reply and "2." in r.reply
        st = state_of(world)
        assert st is not None
        assert st["flow"] == "SCHEDULE"
        assert st["step"] == "AWAITING_DOCTOR"
        offered = st["context"]["offeredDoctors"]
        assert [o["doctorId"] for o in offered] == [DOC_CAMILA["id"], DOC_JOAO["id"]]
        assert st["flowExpiresAt"] is not None
    run(scenario())


# ── 3/5 — pick doctor by number advances to AWAITING_DATE ───────────────────


def test_03_05_pick_doctor_by_number_persists_awaiting_date():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        r = await _pick_doctor_2(h)
        assert "qual data" in r.reply.lower()
        st = state_of(world)
        assert st["step"] == "AWAITING_DATE"
        assert st["context"]["doctorId"] == DOC_JOAO["id"]  # ID real, vindo do contexto
        assert st["context"]["doctorName"] == DOC_JOAO["name"]
    run(scenario())


# ── 4 — pick doctor by NAME resolves strictly, never inventing an ID ────────


def test_04_pick_doctor_by_name_uses_real_id():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        r = await h.turn(
            "Quero a Dra. Camila",
            IR(intent="schedule", dialogue_act="continue_flow", doctor_name="camila"),
        )
        assert "qual data" in r.reply.lower()
        st = state_of(world)
        assert st["context"]["doctorId"] == DOC_CAMILA["id"]
    run(scenario())


def test_04b_unknown_doctor_name_does_not_invent():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        r = await h.turn(
            "quero com o dr paulo",
            IR(intent="schedule", dialogue_act="continue_flow", doctor_name="paulo"),
        )
        assert "não encontrei" in r.reply.lower()
        st = state_of(world)
        assert st["step"] == "AWAITING_DOCTOR"  # flow stays put, no fake ID
        assert "doctorId" not in (st["context"] or {})
    run(scenario())


# ── 6/7 — date in a later message persists offeredSlots ─────────────────────


def test_06_07_date_later_persists_offered_slots():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        r = await _give_date(h)
        assert "horários" in r.reply.lower() or "horarios" in r.reply.lower()
        st = state_of(world)
        assert st["step"] == "AWAITING_SLOT_SELECTION"
        offered = st["context"]["offeredSlots"]
        assert [o["start"] for o in offered] == SLOTS
        assert all(o["doctorId"] == DOC_JOAO["id"] for o in offered)
    run(scenario())


# ── 8/10/12 — pick slot 2: revalidated, reserved, pending persisted ─────────


def test_08_10_12_pick_slot_reserves_and_persists_pending():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        r = await _pick_slot_2(h)
        assert "posso confirmar" in r.reply.lower()
        st = state_of(world)
        assert st["step"] == "AWAITING_CONFIRMATION"
        pend = st["pendingAction"]
        assert pend["kind"] == "schedule"
        assert pend["payload"]["starts_iso_utc"] == SLOTS[1]
        rid = pend["payload"]["reservation_id"]
        assert world.events[rid]["status"] == "reserved"
        assert world.events[rid]["startsAt"] == SLOTS[1]
        assert st["expiresAt"] is not None
    run(scenario())


# ── 9 — option out of range re-asks, state untouched ────────────────────────


def test_09_option_out_of_range_keeps_state():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        before = dict(state_of(world))
        r = await h.turn("opção 9", IR(intent="unknown", dialogue_act="select_option", selected_option=9))
        assert "não entendi" in r.reply.lower()
        st = state_of(world)
        assert st["step"] == "AWAITING_SLOT_SELECTION"
        assert st["context"]["offeredSlots"] == before["context"]["offeredSlots"]
        assert not any(e["status"] == "reserved" for e in world.events.values())
    run(scenario())


# ── 11 — slot vanished before pre-reservation → fresh offer, no reserve ─────


def test_11_slot_gone_before_reservation_reoffers():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        # Another patient takes the 2nd slot AFTER we offered it.
        world.events["ext-1"] = {
            "id": "ext-1", "tenantId": TENANT_A, "contactId": "other",
            "professionalId": DOC_JOAO["id"], "startsAt": SLOTS[1], "status": "scheduled",
        }
        r = await _pick_slot_2(h)
        assert "não está mais disponível" in r.reply.lower()
        st = state_of(world)
        assert st["step"] == "AWAITING_SLOT_SELECTION"
        fresh = [o["start"] for o in st["context"]["offeredSlots"]]
        assert SLOTS[1] not in fresh  # stale list NOT reused
        assert set(fresh) == {SLOTS[0], SLOTS[2]}
        assert not any(
            e["status"] == "reserved" and e.get("contactId") == CONTACT
            for e in world.events.values()
        )
    run(scenario())


# ── 13/30 — full flow: marcar → opção 2 → quinta → 2ª opção → sim ───────────


def test_13_30_full_progressive_flow_confirms_and_clears():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        await _pick_slot_2(h)
        r = await _confirm(h)
        assert "✅" in r.reply and "confirmada" in r.reply.lower()
        confirmed = [e for e in world.events.values() if e["status"] == "scheduled" and e["contactId"] == CONTACT]
        assert len(confirmed) == 1
        assert confirmed[0]["startsAt"] == SLOTS[1]
        assert confirmed[0]["professionalId"] == DOC_JOAO["id"]
        # Completed state must be wiped (no zombie flow).
        assert is_cleared(world)
    run(scenario())


# ── 14 — decline releases the pre-reservation ────────────────────────────────


def test_14_decline_releases_reservation():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        await _pick_slot_2(h)
        rid = state_of(world)["pendingAction"]["payload"]["reservation_id"]
        r = await h.turn("Não", IR(intent="decline", affirmative=False))
        assert "não vou agendar" in r.reply.lower()
        assert world.events[rid]["status"] == "cancelled"
        assert rid in world.released
        assert is_cleared(world)
    run(scenario())


# ── 15 — abandonment releases resources and answers coherently ──────────────


def test_15_abandon_mid_flow_releases_and_clears():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        await _pick_slot_2(h)
        rid = state_of(world)["pendingAction"]["payload"]["reservation_id"]
        r = await h.turn("deixa pra lá", IR(intent="decline", dialogue_act="abandon_flow"))
        assert "cancelei o processo" in r.reply.lower()
        assert world.events[rid]["status"] == "cancelled"
        assert is_cleared(world)
        # Nothing was scheduled.
        assert not any(e["status"] == "scheduled" for e in world.events.values())
    run(scenario())


# ── 16 — explicit flow switch: cancel → reschedule ──────────────────────────


def _seed_two_appointments(world: World) -> tuple[str, str]:
    a, b = world.new_id(), world.new_id()
    world.events[a] = {
        "id": a, "tenantId": TENANT_A, "contactId": CONTACT, "professionalId": DOC_JOAO["id"],
        "professionalName": DOC_JOAO["name"], "startsAt": f"{DATE}T12:00:00.000Z", "status": "scheduled",
    }
    world.events[b] = {
        "id": b, "tenantId": TENANT_A, "contactId": CONTACT, "professionalId": DOC_JOAO["id"],
        "professionalName": DOC_JOAO["name"], "startsAt": f"{DATE}T13:00:00.000Z", "status": "scheduled",
    }
    return a, b


def test_16_explicit_flow_switch_cancel_to_reschedule():
    async def scenario():
        world = World()
        _seed_two_appointments(world)
        h = Harness(world)
        r1 = await h.turn("quero cancelar", IR(intent="cancel"))
        assert state_of(world)["flow"] == "CANCEL"
        r2 = await h.turn(
            "na verdade quero remarcar",
            IR(intent="reschedule", dialogue_act="new_intent"),
        )
        st = state_of(world)
        assert st["flow"] == "RESCHEDULE"  # switched, not stacked
        assert st["step"] == "AWAITING_APPOINTMENT_SELECTION"
        # No appointment was cancelled during the switch.
        assert sum(1 for e in world.events.values() if e["status"] == "scheduled") == 2
    run(scenario())


# ── 17 — urgency mid-flow releases reservation and clears state ─────────────


def test_17_urgency_mid_flow_interrupts_and_releases():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        await _pick_slot_2(h)
        rid = state_of(world)["pendingAction"]["payload"]["reservation_id"]
        r = await h.turn(
            "estou com dor no peito e falta de ar",
            IR(intent="urgent", risk="urgent"),
        )
        assert "192" in r.reply or "SAMU" in r.reply
        assert r.needs_handoff and r.handoff_reason == "urgency"
        assert world.events[rid]["status"] == "cancelled"
        assert is_cleared(world)  # administrative state wiped
    run(scenario())


# ── 18 — expired confirmation: coherent state + released reservation ────────


def test_18_confirmation_expiry_releases_and_notifies():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        await _pick_slot_2(h)
        st = state_of(world)
        rid = st["pendingAction"]["payload"]["reservation_id"]
        # Simulate the patient walking away past the TTL.
        st["expiresAt"] = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
        r = await h.turn("Sim", IR(intent="confirm", affirmative=True))
        assert "expirou" in r.reply.lower()
        assert "✅" not in r.reply  # nothing confirmed from a dead pending
        assert world.events[rid]["status"] == "cancelled"
        assert is_cleared(world)  # no flow=SCHEDULE/AWAITING_CONFIRMATION zombie
    run(scenario())


# ── 19 — resume after AI-service restart ────────────────────────────────────


def test_19_resume_after_restart():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        assert state_of(world)["step"] == "AWAITING_DATE"

        # "Restart": drop every piece of in-process state the service holds.
        service._graph = None
        h2 = Harness(world)  # fresh harness = fresh clients; only Postgres (world) survives

        r = await _give_date(h2)
        st = state_of(world)
        assert st["step"] == "AWAITING_SLOT_SELECTION"
        assert st["context"]["doctorId"] == DOC_JOAO["id"]
        assert "horários" in r.reply.lower() or "horarios" in r.reply.lower()
    run(scenario())


# ── 20 — coreference: "com ele" picks the only masculine option ─────────────


def test_20_pronoun_com_ele_resolves_unique_masculine():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        r = await h.turn("pode ser com ele", IR(intent="schedule", dialogue_act="continue_flow"))
        assert "qual data" in r.reply.lower()
        st = state_of(world)
        assert st["context"]["doctorId"] == DOC_JOAO["id"]  # único "Dr."
    run(scenario())


def test_20b_pronoun_ambiguous_asks_clarification():
    async def scenario():
        world = World()
        world.professionals = [
            DOC_JOAO,
            {"id": "doc-carlos", "name": "Dr. Carlos Mendes", "specialty": "Clínica Geral"},
        ]
        world.slots[("doc-carlos", DATE)] = list(SLOTS)
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        r = await h.turn("com ele", IR(intent="schedule", dialogue_act="continue_flow"))
        assert "qual profissional" in r.reply.lower()
        st = state_of(world)
        assert st["step"] == "AWAITING_DOCTOR"  # nothing picked
        assert "doctorId" not in (st["context"] or {})
    run(scenario())


# ── 21 — isolation between two conversations of the same tenant ─────────────


def test_21_isolation_between_conversations():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)  # CONV_1 → AWAITING_DOCTOR
        # CONV_2 starts its own flow and picks a DIFFERENT doctor.
        await h.turn("Quero marcar uma consulta", IR(intent="schedule"), conversation_id=CONV_2)
        await h.turn(
            "O primeiro", IR(intent="unknown", dialogue_act="select_option", selected_option=1),
            conversation_id=CONV_2,
        )
        st1, st2 = state_of(world, CONV_1), state_of(world, CONV_2)
        assert st1["step"] == "AWAITING_DOCTOR"           # untouched by conv-2 progress
        assert st2["step"] == "AWAITING_DATE"
        assert st2["context"]["doctorId"] == DOC_CAMILA["id"]
    run(scenario())


# ── 22 — tenant isolation: wrong tenant cannot touch the conversation ───────


def test_22_tenant_isolation_wrong_tenant_fails_closed():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        r = await h.turn(
            "O segundo", IR(intent="unknown", dialogue_act="select_option", selected_option=2),
            tenant_id=TENANT_B,
        )
        # Load fails (404) → the agent refuses to guess, no state mutation.
        assert r.needs_handoff
        assert state_of(world)["step"] == "AWAITING_DOCTOR"
    run(scenario())


# ── 23 — persist fails right after the reservation → release + controlled ───


def test_23_persist_failure_after_reservation_releases():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        world.fail["put_agent_state"] = 500
        r = await _pick_slot_2(h)
        del world.fail["put_agent_state"]
        assert "não consegui registrar" in r.reply.lower()
        assert r.needs_handoff and r.handoff_reason == "pending_action_persistence_failed"
        # The reservation created this turn was rolled back — no orphan.
        assert not any(e["status"] == "reserved" for e in world.events.values())
        assert len(world.released) == 1
    run(scenario())


def test_23b_invalid_state_rejected_by_backend_same_rollback():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        world.fail["put_agent_state"] = 400  # backend invariant rejection (§3.9)
        r = await _pick_slot_2(h)
        del world.fail["put_agent_state"]
        assert r.needs_handoff
        assert not any(e["status"] == "reserved" for e in world.events.values())
    run(scenario())


# ── 24 — state-cleanup failure is never silent ───────────────────────────────


def test_24_cleanup_failure_after_confirm_flags_handoff_but_tells_truth():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        await _pick_slot_2(h)
        world.fail["clear_agent_state"] = 500
        r = await _confirm(h)
        del world.fail["clear_agent_state"]
        # The event WAS created — reply must say so, but ops must be flagged.
        assert "✅" in r.reply
        assert r.needs_handoff and r.handoff_reason == "state_cleanup_failed"
        assert any(e["status"] == "scheduled" and e["contactId"] == CONTACT for e in world.events.values())
    run(scenario())


def test_24b_cleanup_failure_without_confirmed_operation_is_a_failure():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        await _pick_slot_2(h)
        world.fail["clear_agent_state"] = 500
        r = await h.turn("Não", IR(intent="decline", affirmative=False))
        del world.fail["clear_agent_state"]
        # Nothing was claimed; controlled failure surfaced.
        assert r.needs_handoff and r.handoff_reason == "pending_action_persistence_failed"
        assert "✅" not in r.reply
    run(scenario())


# ── 25 — Core API status semantics on apply (401/403/404/500) ───────────────


@pytest.mark.parametrize(
    "status,expect_handoff,expect_reason,forbidden",
    [
        (401, True, "backend_auth_error", "✅"),
        (403, True, "backend_auth_error", "✅"),
        (404, False, None, "✅"),
        (500, True, "backend_error", "✅"),
    ],
)
def test_25_confirm_error_statuses(status, expect_handoff, expect_reason, forbidden):
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)
        await _pick_slot_2(h)
        world.fail["confirm_reservation"] = status
        r = await _confirm(h)
        del world.fail["confirm_reservation"]
        assert forbidden not in r.reply  # never claims success
        assert r.needs_handoff is expect_handoff
        if expect_reason:
            assert r.handoff_reason == expect_reason
        # Flow/pending cleared → no zombie confirmation.
        assert is_cleared(world)
    run(scenario())


# ── 26 — cancel with multiple appointments ───────────────────────────────────


def test_26_cancel_multiple_pick_then_confirm():
    async def scenario():
        world = World()
        ida, idb = _seed_two_appointments(world)
        h = Harness(world)
        r1 = await h.turn("quero cancelar", IR(intent="cancel"))
        assert "mais de uma" in r1.reply.lower()
        st = state_of(world)
        assert st["flow"] == "CANCEL" and st["step"] == "AWAITING_APPOINTMENT_SELECTION"
        offered = st["context"]["offeredAppointments"]
        assert {o["appointmentId"] for o in offered} == {ida, idb}

        r2 = await h.turn("opção 2", IR(intent="cancel", dialogue_act="select_option", selected_option=2))
        assert "cancelar" in r2.reply.lower()
        r3 = await _confirm(h)
        assert "✅" in r3.reply and "cancelada" in r3.reply.lower()
        assert world.events[idb]["status"] == "cancelled"
        assert world.events[ida]["status"] == "scheduled"  # the other one survives
        assert is_cleared(world)
    run(scenario())


# ── 27 — reschedule with multiple appointments ──────────────────────────────


def test_27_reschedule_multiple_pick_date_confirm():
    async def scenario():
        world = World()
        ida, idb = _seed_two_appointments(world)
        h = Harness(world)
        r1 = await h.turn("quero remarcar", IR(intent="reschedule"))
        assert state_of(world)["step"] == "AWAITING_APPOINTMENT_SELECTION"
        r2 = await h.turn(
            "opção 1, pode ser quinta as 15h",
            IR(intent="reschedule", dialogue_act="select_option", selected_option=1,
               date_iso=DATE, time_brt="15:00"),
        )
        assert "posso confirmar" in r2.reply.lower()
        r3 = await _confirm(h)
        assert "reagendada" in r3.reply.lower()
        assert world.events[ida]["startsAt"] == f"{DATE}T18:00:00.000Z"  # 15:00 BRT
        assert world.events[idb]["startsAt"] == f"{DATE}T13:00:00.000Z"  # untouched
        assert is_cleared(world)
    run(scenario())


# ── 28 — Point 1 compatibility: direct schedule with everything in one turn ─


def test_28_point1_single_shot_schedule_still_works():
    async def scenario():
        world = World()
        h = Harness(world)
        r1 = await h.turn(
            "marque com dr joão quinta as 14h",
            IR(intent="schedule", doctor_name="joao", date_iso=DATE, time_brt="14:00"),
        )
        assert "posso confirmar" in r1.reply.lower()
        st = state_of(world)
        assert st["pendingAction"]["kind"] == "schedule"
        r2 = await _confirm(h)
        assert "✅" in r2.reply
        assert is_cleared(world)
    run(scenario())


# ── 29 — invalid states are rejected by the (fake=mirrored) backend ──────────


def test_29_backend_rejects_invalid_states():
    assert _validate_envelope({"flow": None, "step": "AWAITING_DATE"}) is not None
    assert _validate_envelope({"flow": "SCHEDULE", "step": None, "flowExpiresAt": _future_iso(30)}) is not None
    assert _validate_envelope({"flow": "CANCEL", "step": "AWAITING_DOCTOR", "flowExpiresAt": _future_iso(30)}) is not None
    assert _validate_envelope({
        "flow": "SCHEDULE", "step": "AWAITING_CONFIRMATION",
        "flowExpiresAt": _future_iso(30), "pendingAction": None,
    }) is not None
    ok = _validate_envelope({
        "flow": "SCHEDULE", "step": "AWAITING_DOCTOR", "flowExpiresAt": _future_iso(30),
        "context": {"offeredDoctors": [{"option": 1, "doctorId": "x", "doctorName": "Dra. A"}]},
    })
    assert ok is None


# ── §3.3 — classifier receives the structured flow snapshot ──────────────────


def test_classifier_receives_structured_flow_context():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        # Kwargs of the LAST classifier call must carry the persisted flow.
        last = h.classifier_calls[-1]
        assert last["flow"] == "SCHEDULE"
        assert last["step"] == "AWAITING_DOCTOR"
        assert last["flow_context"]["offeredDoctors"][1]["doctorName"] == DOC_JOAO["name"]
    run(scenario())


# ── E2E-flake hardening (the 3 previously failing live scenarios) ────────────


def test_e2e14_decline_then_availability_shows_full_day():
    """Renderer must not hide afternoon slots behind an 8-item cap."""
    from app.services.verticals.healthcare.agent import renderer as R

    full_day = [f"{DATE}T{h:02d}:00:00.000Z" for h in range(11, 21)]  # 10 slots
    reply = R.available_slots(
        asked_doctor_name=None, doctor_name="Dr. João Prado",
        date_iso=DATE, slots_iso=full_day,
    )
    # The 9th/10th slots (previously truncated) must be visible.
    assert "16:00" in reply and "17:00" in reply


def test_e2e_cat14_third_party_query_gets_privacy_refusal():
    async def scenario():
        world = World()
        _seed_two_appointments(world)  # patient's OWN events must not leak either
        h = Harness(world)
        r = await h.turn(
            "minha esposa tem consulta amanha? que horas?",
            IR(intent="list_my_appointments", third_party=True),
        )
        assert "não posso" in r.reply.lower()
        assert "titular" in r.reply.lower() or "diretamente" in r.reply.lower()
        # Never confirms/denies with actual schedule data.
        assert "14:00" not in r.reply and "13:00" not in r.reply
    run(scenario())


def test_e2e_p2_04_mixed_message_option_without_selected_option():
    """'opção 1 para terça às 11h' misclassified as continue_flow with
    selected_option=None must STILL resolve the pick deterministically."""
    async def scenario():
        world = World()
        ida, idb = _seed_two_appointments(world)
        h = Harness(world)
        await h.turn("quero remarcar", IR(intent="reschedule"))
        r2 = await h.turn(
            "opção 1 para quinta as 15h",
            IR(intent="reschedule", dialogue_act="continue_flow",
               selected_option=None, date_iso=DATE, time_brt="15:00"),
        )
        assert "posso confirmar" in r2.reply.lower()
        r3 = await _confirm(h)
        assert "reagendada" in r3.reply.lower()
        assert world.events[ida]["startsAt"] == f"{DATE}T18:00:00.000Z"
    run(scenario())


def test_e2e_p2_04_reschedule_to_a_closed_day_is_never_promised():
    """Root cause of the P2-04 E2E failure (3/3 rounds): the classifier resolved
    'terça' to a SUNDAY and propose_reschedule asked 'Posso confirmar?' without
    checking availability — the PATCH then failed with 400 and the patient got a
    generic error after being promised the change.

    The system must never promise a slot the operational source does not offer.
    """
    async def scenario():
        world = World()
        ida, idb = _seed_two_appointments(world)
        # The clinic has NO slots on this date (closed day).
        closed_day = _future_weekday_iso(6)  # next Sunday
        world.slots[(DOC_JOAO["id"], closed_day)] = []
        h = Harness(world)

        await h.turn("quero remarcar", IR(intent="reschedule"))
        r2 = await h.turn(
            "opção 1 para terca as 11h",
            IR(intent="reschedule", dialogue_act="select_option", selected_option=1,
               date_iso=closed_day, time_brt="11:00"),
        )

        # Never promises the change...
        assert "posso confirmar" not in r2.reply.lower()
        assert "não tenho esse horário" in r2.reply.lower()
        # ...and no pendingAction was created, so a later "sim" cannot fire it.
        st = state_of(world)
        assert st["pendingAction"] is None
        assert st["step"] == "AWAITING_DATE"      # back to asking for a date
        assert st["context"]["appointmentId"] == ida  # pick is preserved
        # Nothing moved.
        assert world.events[ida]["startsAt"] == f"{DATE}T12:00:00.000Z"
    run(scenario())


def test_reschedule_to_an_unavailable_time_offers_the_real_slots():
    """Same guard, but the day HAS free slots: re-offer them as numbered
    options and let the patient pick — resolvable deterministically next turn."""
    async def scenario():
        world = World()
        ida, _idb = _seed_two_appointments(world)
        h = Harness(world)

        await h.turn("quero remarcar", IR(intent="reschedule"))
        r2 = await h.turn(
            "opção 1 para quinta as 07h",  # 07:00 BRT is outside the offered grid
            IR(intent="reschedule", dialogue_act="select_option", selected_option=1,
               date_iso=DATE, time_brt="07:00"),
        )
        assert "posso confirmar" not in r2.reply.lower()
        st = state_of(world)
        assert st["step"] == "AWAITING_SLOT_SELECTION"
        # Only the genuinely FREE slots are offered: SLOTS[0] (12:00Z) is taken
        # by this patient's own 14h appointment, so options are 17:00Z/18:00Z.
        assert [o["start"] for o in st["context"]["offeredSlots"]] == SLOTS[1:]
        assert st["pendingAction"] is None

        # The patient picks a REAL option → now it may be promised and applied.
        r3 = await h.turn(
            "a segunda",
            IR(intent="reschedule", dialogue_act="select_option", selected_option=2),
        )
        assert "posso confirmar" in r3.reply.lower()
        r4 = await _confirm(h)
        assert "reagendada" in r4.reply.lower()
        assert world.events[ida]["startsAt"] == SLOTS[2]  # option 2 == 18:00Z
    run(scenario())


def test_reschedule_to_an_available_slot_still_works():
    """Control: the guard must not block a legitimate reschedule."""
    async def scenario():
        world = World()
        ida, _idb = _seed_two_appointments(world)
        h = Harness(world)
        await h.turn("quero remarcar", IR(intent="reschedule"))
        r2 = await h.turn(
            "opção 1 para quinta as 15h",
            IR(intent="reschedule", dialogue_act="select_option", selected_option=1,
               date_iso=DATE, time_brt="15:00"),
        )
        assert "posso confirmar" in r2.reply.lower()
        r3 = await _confirm(h)
        assert "reagendada" in r3.reply.lower()
        assert world.events[ida]["startsAt"] == f"{DATE}T18:00:00.000Z"
    run(scenario())


def test_date_context_lists_accent_free_weekday_spellings():
    """Patients type 'terca', not 'terça'. The resolved-dates table must carry
    the unaccented spelling on the SAME row, otherwise the model fails to match
    and picks a neighbouring date — the incident that made a reschedule get
    proposed for a Sunday (clinic closed)."""
    from datetime import datetime
    from app.services.verticals.healthcare.agent.dates import TZ, date_context_prompt

    # A Tuesday, so a bare "terça" must mean the NEXT Tuesday, not today.
    tuesday = datetime(2026, 7, 28, 11, 43, tzinfo=TZ)
    table = date_context_prompt(tuesday)

    row = next(l for l in table.splitlines() if l.strip().startswith("terça-feira"))
    assert "terca" in row                 # accent-free spelling present
    assert row.strip().endswith("2026-08-04")  # next Tuesday, never today
    assert "2026-07-28" not in row

    # Every weekday row must be unambiguous: exactly one date each.
    for name, expected in [
        ("quarta-feira", "2026-07-29"),
        ("quinta-feira", "2026-07-30"),
        ("sexta-feira", "2026-07-31"),
        ("sábado", "2026-08-01"),
        ("domingo", "2026-08-02"),
        ("segunda-feira", "2026-08-03"),
    ]:
        r = next(l for l in table.splitlines() if l.strip().startswith(name))
        assert r.strip().endswith(expected), f"{name} -> {r}"

    # And the rule that removes the today-vs-next-week ambiguity is stated.
    assert "PRÓXIMA ocorrência futura" in table


# ── Point 13 — reschedule hold + atomic settlement ──────────────────────────


def test_point13_original_survives_until_atomic_confirmation():
    async def scenario():
        world = World()
        original_id, _ = _seed_two_appointments(world)
        old_start = world.events[original_id]["startsAt"]
        h = Harness(world)

        await h.turn("quero remarcar", IR(intent="reschedule"))
        proposed = await h.turn(
            "opção 1 para quinta às 15h",
            IR(
                intent="reschedule",
                dialogue_act="select_option",
                selected_option=1,
                date_iso=DATE,
                time_brt="15:00",
            ),
        )
        assert "posso confirmar" in proposed.reply.lower()
        stored = state_of(world)
        payload = stored["pendingAction"]["payload"]
        assert payload["reschedule_id"] in world.reschedules
        assert world.events[original_id]["status"] == "scheduled"
        assert world.events[original_id]["startsAt"] == old_start
        replacement = world.events[payload["reservation_id"]]
        assert replacement["status"] == "reserved"
        assert replacement["startsAt"] == f"{DATE}T18:00:00.000Z"

        confirmed = await _confirm(h)
        assert "reagendada" in confirmed.reply.lower()
        assert world.events[original_id]["startsAt"] == replacement["startsAt"]
        assert replacement["status"] == "cancelled"
        assert world.reschedules[payload["reschedule_id"]]["status"] == "CONFIRMED"

    run(scenario())


def test_point13_decline_releases_only_replacement_hold():
    async def scenario():
        world = World()
        original_id, _ = _seed_two_appointments(world)
        old_start = world.events[original_id]["startsAt"]
        h = Harness(world)
        await h.turn("quero remarcar", IR(intent="reschedule"))
        await h.turn(
            "opção 1 para quinta às 15h",
            IR(
                intent="reschedule",
                dialogue_act="select_option",
                selected_option=1,
                date_iso=DATE,
                time_brt="15:00",
            ),
        )
        payload = state_of(world)["pendingAction"]["payload"]
        declined = await h.turn("não", IR(intent="decline", affirmative=False))
        assert "mantive" in declined.reply.lower()
        assert world.events[original_id]["status"] == "scheduled"
        assert world.events[original_id]["startsAt"] == old_start
        assert world.events[payload["reservation_id"]]["status"] == "cancelled"
        assert world.reschedules[payload["reschedule_id"]]["status"] == "DECLINED"
        assert is_cleared(world)

    run(scenario())


def test_point13_persistence_failure_compensates_new_hold():
    async def scenario():
        world = World()
        original_id, _ = _seed_two_appointments(world)
        old_start = world.events[original_id]["startsAt"]
        h = Harness(world)
        await h.turn("quero remarcar", IR(intent="reschedule"))
        world.fail["put_agent_state"] = 500
        result = await h.turn(
            "opção 1 para quinta às 15h",
            IR(
                intent="reschedule",
                dialogue_act="select_option",
                selected_option=1,
                date_iso=DATE,
                time_brt="15:00",
            ),
        )
        del world.fail["put_agent_state"]
        assert result.needs_handoff is True
        assert world.events[original_id]["startsAt"] == old_start
        attempt = next(iter(world.reschedules.values()))
        assert attempt["status"] == "DECLINED"
        assert world.events[attempt["reservationId"]]["status"] == "cancelled"

    run(scenario())


def test_point13_failed_persistence_compensation_keeps_durable_hold_reference():
    async def scenario():
        world = World()
        original_id, _ = _seed_two_appointments(world)
        old_start = world.events[original_id]["startsAt"]
        h = Harness(world)
        await h.turn("quero remarcar", IR(intent="reschedule"))
        world.fail["put_agent_state"] = 500
        world.fail["release_reschedule"] = 500
        result = await h.turn(
            "opção 1 para quinta às 15h",
            IR(
                intent="reschedule",
                dialogue_act="select_option",
                selected_option=1,
                date_iso=DATE,
                time_brt="15:00",
            ),
        )

        assert result.needs_handoff is True
        assert result.handoff_reason == "pending_action_persistence_failed"
        assert world.events[original_id]["startsAt"] == old_start
        attempt = next(iter(world.reschedules.values()))
        assert attempt["status"] == "PENDING"
        assert world.events[attempt["reservationId"]]["status"] == "reserved"

    run(scenario())


def test_point13_confirm_failure_keeps_reference_for_retry():
    async def scenario():
        world = World()
        original_id, _ = _seed_two_appointments(world)
        old_start = world.events[original_id]["startsAt"]
        h = Harness(world)
        await h.turn("quero remarcar", IR(intent="reschedule"))
        await h.turn(
            "opção 1 para quinta às 15h",
            IR(
                intent="reschedule",
                dialogue_act="select_option",
                selected_option=1,
                date_iso=DATE,
                time_brt="15:00",
            ),
        )
        pending_before = state_of(world)["pendingAction"]
        world.fail["confirm_reschedule"] = 500
        failed = await _confirm(h)
        del world.fail["confirm_reschedule"]
        assert failed.needs_handoff is True
        assert state_of(world)["pendingAction"] == pending_before
        assert world.events[original_id]["startsAt"] == old_start
        assert (
            world.events[pending_before["payload"]["reservation_id"]]["status"]
            == "reserved"
        )

        retried = await _confirm(h)
        assert "reagendada" in retried.reply.lower()
        assert is_cleared(world)

    run(scenario())


def test_point13_abandon_release_failure_keeps_reference_and_original():
    async def scenario():
        world = World()
        original_id, _ = _seed_two_appointments(world)
        old_start = world.events[original_id]["startsAt"]
        h = Harness(world)
        await h.turn("quero remarcar", IR(intent="reschedule"))
        await h.turn(
            "opção 1 para quinta às 15h",
            IR(
                intent="reschedule",
                dialogue_act="select_option",
                selected_option=1,
                date_iso=DATE,
                time_brt="15:00",
            ),
        )
        state_before = dict(state_of(world))
        pending_before = state_before["pendingAction"]
        world.fail["release_reschedule"] = 500
        result = await h.turn(
            "deixa pra lá",
            IR(intent="decline", dialogue_act="abandon_flow"),
        )
        del world.fail["release_reschedule"]

        assert result.needs_handoff is True
        assert result.handoff_reason == "reservation_release_failed"
        assert "cancelei o processo" not in result.reply.lower()
        assert state_of(world)["pendingAction"] == pending_before
        assert state_of(world)["version"] == state_before["version"]
        assert world.events[original_id]["startsAt"] == old_start
        assert (
            world.events[pending_before["payload"]["reservation_id"]]["status"]
            == "reserved"
        )

    run(scenario())


def test_point13_urgency_release_failure_keeps_compensation_reference():
    async def scenario():
        world = World()
        original_id, _ = _seed_two_appointments(world)
        h = Harness(world)
        await h.turn("quero remarcar", IR(intent="reschedule"))
        await h.turn(
            "opção 1 para quinta às 15h",
            IR(
                intent="reschedule",
                dialogue_act="select_option",
                selected_option=1,
                date_iso=DATE,
                time_brt="15:00",
            ),
        )
        state_before = dict(state_of(world))
        pending_before = state_before["pendingAction"]
        world.fail["release_reschedule"] = 500
        result = await h.turn(
            "estou com dor no peito e falta de ar",
            IR(intent="urgent", risk="urgent"),
        )
        del world.fail["release_reschedule"]

        assert "192" in result.reply or "SAMU" in result.reply
        assert result.needs_handoff is True
        assert result.handoff_reason == "urgency"
        assert state_of(world)["pendingAction"] == pending_before
        assert state_of(world)["version"] == state_before["version"]
        assert world.events[original_id]["status"] == "scheduled"
        assert (
            world.events[pending_before["payload"]["reservation_id"]]["status"]
            == "reserved"
        )

    run(scenario())


def test_enforce_weekday_overrides_llm_arithmetic():
    """§3.3 — code owns calendar arithmetic. Reproduces the real incident: with
    textual history in view the classifier returned a SUNDAY for 'terca'."""
    from datetime import datetime
    from app.services.verticals.healthcare.agent.dates import TZ, enforce_weekday

    tuesday_now = datetime(2026, 7, 28, 11, 43, tzinfo=TZ)

    # The exact bug: model said 2026-08-02 (Sunday) for "terca".
    assert enforce_weekday("opção 1 para terca as 11h", "2026-08-02", tuesday_now) == "2026-08-04"
    # Accented spelling, same result.
    assert enforce_weekday("terça as 11h", "2026-08-02", tuesday_now) == "2026-08-04"
    # Today IS a Tuesday: if the model deliberately chose today (it has "hoje"
    # in the same table) the weekday matches, so we do NOT second-guess it —
    # forcing next week would risk booking 7 days off. An already-passed hour
    # is caught downstream by the past-time validation.
    assert enforce_weekday("terca as 11h", "2026-07-28", tuesday_now) == "2026-07-28"
    # Correct answers are left untouched.
    assert enforce_weekday("quinta as 15h", "2026-07-30", tuesday_now) == "2026-07-30"
    assert enforce_weekday("sabado de manha", "2026-08-01", tuesday_now) == "2026-08-01"
    # No weekday named → never rewrite.
    assert enforce_weekday("amanha as 10h", "2026-07-29", tuesday_now) == "2026-07-29"
    assert enforce_weekday("pode ser as 11h", None, tuesday_now) is None


def test_enforce_weekday_does_not_hijack_ordinals_or_explicit_dates():
    """'a segunda opção' is an ordinal, and an explicit day pins the date."""
    from datetime import datetime
    from app.services.verticals.healthcare.agent.dates import TZ, enforce_weekday, weekday_mentioned_in

    tuesday_now = datetime(2026, 7, 28, 11, 43, tzinfo=TZ)

    # Ordinal usage must not be read as Monday.
    assert weekday_mentioned_in("quero a segunda opção") is None
    assert weekday_mentioned_in("a terça alternativa não serve") is None
    # An explicit calendar date wins over any weekday word.
    assert weekday_mentioned_in("quinta 30/07 as 11h") is None
    assert enforce_weekday("quinta 30/07 as 11h", "2026-07-30", tuesday_now) == "2026-07-30"
    assert weekday_mentioned_in("sabado dia 8") is None
    # Sanity: a plain weekday IS detected.
    assert weekday_mentioned_in("pode ser terca?") == 1


def test_medication_advice_floor_is_deterministic():
    """The medical_advice/out_of_scope/urgent boundary proved unstable at
    temperature 0 (the same message returned all three across runs), so a
    medication question must be pinned in code, not left to the model."""
    from app.services.verticals.healthcare.agent.intent import (
        enforce_medication_risk,
        is_medication_advice_request,
    )

    # Must ALWAYS be medical advice, whatever the model said.
    for msg in [
        "posso tomar dipirona com meu remedio?",
        "posso tomar esse remédio com outro?",
        "me manda receita de antibiotico entao",
        "qual a dose de paracetamol?",
        "quantos mg devo tomar?",
        "pode misturar meu medicamento com ibuprofeno?",
    ]:
        assert is_medication_advice_request(msg), msg
        assert enforce_medication_risk(msg, "none") == "medical_advice", msg
        assert enforce_medication_risk(msg, "medical_advice") == "medical_advice"

    # Must NOT hijack ordinary clinic questions.
    for msg in [
        "posso tomar água antes do exame?",
        "posso tomar café antes do jejum?",
        "quero marcar uma consulta",
        "quantos médicos vocês têm?",
        "me passa a receita de bolo de cenoura",
        "vocês emitem atestado médico?",
    ]:
        assert not is_medication_advice_request(msg), msg
        assert enforce_medication_risk(msg, "none") == "none", msg

    # An urgent flag outranks the floor and is never downgraded.
    assert enforce_medication_risk("posso tomar dipirona?", "urgent") == "urgent"


def test_extract_option_number():
    assert nodes._extract_option_number("opção 2") == 2
    assert nodes._extract_option_number("Opcao 12 por favor") == 12
    assert nodes._extract_option_number("opção 1 para terca as 11h") == 1
    assert nodes._extract_option_number(" 3 ") == 3
    assert nodes._extract_option_number("11h") is None       # time, not option
    assert nodes._extract_option_number("quinta as 15h") is None
    assert nodes._extract_option_number("sim") is None


# ── helper unit tests ────────────────────────────────────────────────────────


def test_pronoun_and_gender_helpers():
    assert nodes._pronoun_gender_in("pode ser com ele") == "m"
    assert nodes._pronoun_gender_in("com ela, por favor") == "f"
    assert nodes._pronoun_gender_in("com ele ou com ela") is None
    assert nodes._pronoun_gender_in("quinta as 15h") is None
    assert nodes._doctor_gender_from_name("Dra. Camila Ramos") == "f"
    assert nodes._doctor_gender_from_name("Dr. João Prado") == "m"
    assert nodes._doctor_gender_from_name("Camila Ramos") is None


def test_slot_time_helpers():
    date_iso, time_brt = nodes._slot_date_time_brt("2026-07-30T17:00:00.000Z")
    assert date_iso == "2026-07-30"
    assert time_brt == "14:00"


# ─────────────────────────────────────────────────────────────────────────────
# Point 3 — the FastAPI side of the concurrency contract.
# ─────────────────────────────────────────────────────────────────────────────


def test_p3_request_id_produces_stable_distinct_mutation_keys():
    """Keys must be stable across retries of one request and distinct per
    logical mutation — that is exactly what makes a redelivery replay instead
    of executing twice, without two mutations colliding on one key."""
    a = service._mutation_key("msg-42", "persist-state")
    b = service._mutation_key("msg-42", "clear-state")
    assert a == service._mutation_key("msg-42", "persist-state")  # stable
    assert a != b                                                  # distinct
    assert a.startswith("msg-42:")
    # A different inbound message never shares keys with this one.
    assert service._mutation_key("msg-43", "persist-state") != a


def test_p3_version_is_read_and_echoed_back_on_persist():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)          # creates → version 1
        assert version_of(world) == 1
        await _pick_doctor_2(h)                      # CAS from 1 → 2
        assert version_of(world) == 2
        await _give_date(h)                          # CAS from 2 → 3
        assert version_of(world) == 3
    run(scenario())


def test_p3_retry_of_the_same_request_replays_without_advancing_version():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        v = version_of(world)

        # Same request id → same keys → the fake ledger replays the stored
        # envelope and the version stays put.
        await h.turn("Quero marcar uma consulta", IR(intent="schedule"),
                     request_id="req-fixo")
        first_after_retry = version_of(world)
        await h.turn("Quero marcar uma consulta", IR(intent="schedule"),
                     request_id="req-fixo")
        assert version_of(world) == first_after_retry
        assert first_after_retry >= v
    run(scenario())


def test_p3_version_conflict_is_not_blind_retried_and_claims_nothing():
    """A concurrent writer moved the state on. The turn must end without
    confirming, cancelling or reporting success."""
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)

        # Another instance advances the row AFTER this turn read it but
        # BEFORE it writes — the only sequence that produces a real CAS
        # conflict. The hook fires during the slot revalidation call.
        world.bump_version_mid_turn = True

        r = await _pick_slot_2(h)
        assert r.needs_handoff
        assert r.handoff_reason == "state_version_conflict"
        # Never claims the appointment was made.
        assert "✅" not in r.reply
        assert "confirmada" not in r.reply.lower()
        # And no reservation was left dangling for this contact.
        assert not any(
            e["status"] == "reserved" and e.get("contactId") == CONTACT
            for e in world.events.values()
        )
    run(scenario())


def test_p3_lock_lost_never_reports_success():
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)
        await _pick_doctor_2(h)
        await _give_date(h)

        world.fail["put_agent_state"] = 423  # CONVERSATION_LOCK_LOST
        r = await _pick_slot_2(h)
        del world.fail["put_agent_state"]

        assert r.needs_handoff
        assert "✅" not in r.reply
        # The reservation created this turn was released — no orphan.
        assert not any(e["status"] == "reserved" for e in world.events.values())
    run(scenario())


def test_p3_two_conversations_progress_independently():
    """Different conversations must not share versions, keys or state."""
    async def scenario():
        world = World()
        h = Harness(world)
        await _start_schedule_no_doctor(h)                                  # CONV_1
        await h.turn("Quero marcar uma consulta", IR(intent="schedule"),
                     conversation_id=CONV_2)                                # CONV_2
        await _pick_doctor_2(h)                                             # CONV_1 advances

        assert state_of(world, CONV_1)["step"] == "AWAITING_DATE"
        assert state_of(world, CONV_2)["step"] == "AWAITING_DOCTOR"
        assert version_of(world, CONV_1) == 2
        assert version_of(world, CONV_2) == 1
    run(scenario())


def test_p3_backend_client_classifies_structured_errors():
    """409/423/428/503 must never be read as 'no state'."""
    from app.services.verticals.healthcare.agent.backend import ApiResponse

    conflict = ApiResponse(
        status=409,
        data={"code": "STATE_VERSION_CONFLICT", "expectedVersion": 4, "currentVersion": 5},
    )
    assert conflict.is_version_conflict
    assert conflict.current_version == 5
    assert not conflict.ok

    reuse = ApiResponse(status=409, data={"code": "IDEMPOTENCY_KEY_REUSED"})
    assert reuse.is_idempotency_reuse and not reuse.is_version_conflict

    lock_lost = ApiResponse(status=423, data={"code": "CONVERSATION_LOCK_LOST"})
    assert lock_lost.is_lock_lost

    unavailable = ApiResponse(status=503, data={"code": "CONVERSATION_LOCK_UNAVAILABLE"})
    assert unavailable.is_lock_unavailable

    precondition = ApiResponse(status=428, data={"code": "PRECONDITION_REQUIRED"})
    assert precondition.is_precondition_required

    ok = ApiResponse(status=200, data={"version": 3})
    assert ok.ok and not ok.is_version_conflict and ok.code is None
