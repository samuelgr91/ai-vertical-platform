"""Thin HTTP client for the core NestJS API.

All scheduling state lives behind this. Any node that mutates state goes
through one of these methods — never directly via httpx.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import httpx

from app.config import get_settings
from app.observability import observe_core_api, outbound_headers


# Sentinel for "field not provided" in partial upserts — distinct from `None`
# which means "explicitly clear this field". Using a private object identity
# check (`is _UNSET`) is safer than a string/None marker.
_UNSET: Any = object()


@dataclass
class ApiResponse:
    status: int
    data: Any
    text: str = ""

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    # ── Point 3 — structured outcomes ────────────────────────────────────
    #
    # These must never be collapsed into "no state". A conflict, a lost lock
    # or an unavailable coordinator each demand a different reaction, and
    # treating any of them as "nothing is stored" is exactly how a stale turn
    # would overwrite fresh state.

    @property
    def code(self) -> str | None:
        """The Core API's structured error code, when present."""
        if isinstance(self.data, dict):
            value = self.data.get("code")
            if isinstance(value, str):
                return value
        return None

    @property
    def is_version_conflict(self) -> bool:
        return self.status == 409 and self.code == "STATE_VERSION_CONFLICT"

    @property
    def is_idempotency_reuse(self) -> bool:
        return self.status == 409 and self.code == "IDEMPOTENCY_KEY_REUSED"

    @property
    def is_lock_lost(self) -> bool:
        return self.status == 423 or self.code == "CONVERSATION_LOCK_LOST"

    @property
    def is_lock_unavailable(self) -> bool:
        return self.status == 503 or self.code == "CONVERSATION_LOCK_UNAVAILABLE"

    @property
    def is_precondition_required(self) -> bool:
        return self.status == 428

    @property
    def current_version(self) -> int | None:
        """Version the server says is current — only on a version conflict."""
        if isinstance(self.data, dict):
            value = self.data.get("currentVersion")
            if isinstance(value, int):
                return value
        return None


class BackendClient:
    """Wraps httpx with internal-token auth and the active tenant header."""

    def __init__(
        self,
        *,
        tenant_id: str,
        contact_id: str,
        timeout: float = 15.0,
        lock_token: str | None = None,
        conversation_id: str | None = None,
        request_id: str | None = None,
    ):
        s = get_settings()
        self._base = s.CORE_API_URL
        self._headers = {
            "x-internal-token": s.INTERNAL_SERVICE_TOKEN,
            "x-tenant-id": tenant_id,
            "Content-Type": "application/json",
        }
        self._timeout = timeout
        self._tenant_id = tenant_id
        self._contact_id = contact_id
        # Point 3: proof that this run still owns the conversation. Forwarded
        # on every mutation so a superseded execution cannot write.
        self._lock_token = lock_token
        self._conversation_id = conversation_id
        self._request_id = request_id

    # ── Generic verbs ────────────────────────────────────────────────────
    async def get(self, path: str, **params: Any) -> ApiResponse:
        try:
            async with httpx.AsyncClient() as c:
                r = await c.get(
                    f"{self._base}{path}",
                    params=params,
                    headers=self._request_headers(),
                    timeout=self._timeout,
                )
        except httpx.HTTPError:
            observe_core_api("GET", 599)
            raise
        observe_core_api("GET", r.status_code)
        return self._wrap(r)

    async def post(self, path: str, json: dict) -> ApiResponse:
        try:
            async with httpx.AsyncClient() as c:
                r = await c.post(
                    f"{self._base}{path}",
                    json=json,
                    headers=self._request_headers(),
                    timeout=self._timeout,
                )
        except httpx.HTTPError:
            observe_core_api("POST", 599)
            raise
        observe_core_api("POST", r.status_code)
        return self._wrap(r)

    async def patch(self, path: str, json: dict) -> ApiResponse:
        try:
            async with httpx.AsyncClient() as c:
                r = await c.patch(
                    f"{self._base}{path}",
                    json=json,
                    headers=self._request_headers(),
                    timeout=self._timeout,
                )
        except httpx.HTTPError:
            observe_core_api("PATCH", 599)
            raise
        observe_core_api("PATCH", r.status_code)
        return self._wrap(r)

    async def delete(self, path: str) -> ApiResponse:
        try:
            async with httpx.AsyncClient() as c:
                r = await c.delete(
                    f"{self._base}{path}",
                    headers=self._request_headers(),
                    timeout=self._timeout,
                )
        except httpx.HTTPError:
            observe_core_api("DELETE", 599)
            raise
        observe_core_api("DELETE", r.status_code)
        return self._wrap(r)

    def _request_headers(self) -> dict[str, str]:
        return {**self._headers, **outbound_headers()}

    @staticmethod
    def _wrap(r: httpx.Response) -> ApiResponse:
        try:
            return ApiResponse(status=r.status_code, data=r.json(), text=r.text)
        except Exception:
            return ApiResponse(status=r.status_code, data=None, text=r.text)

    # ── Domain methods ───────────────────────────────────────────────────
    async def list_professionals(self, specialty: str | None = None) -> list[dict]:
        params: dict[str, Any] = {}
        if specialty:
            params["specialty"] = specialty
        r = await self.get("/professionals", **params)
        return r.data if r.ok and isinstance(r.data, list) else []

    async def get_professional(self, professional_id: str) -> dict | None:
        r = await self.get(f"/professionals/{professional_id}")
        return r.data if r.ok and isinstance(r.data, dict) else None

    async def get_clinic_info(self) -> dict | None:
        r = await self.get("/clinic-info")
        return r.data if r.ok and isinstance(r.data, dict) else None

    async def next_available_for(self, professional_id: str, days_ahead: int = 14) -> dict | None:
        r = await self.get(f"/professionals/{professional_id}/next-available", daysAhead=days_ahead)
        return r.data if r.ok and isinstance(r.data, dict) else None

    async def available_slots(self, date_iso: str, professional_id: str | None = None) -> list[str]:
        params: dict[str, Any] = {"date": date_iso}
        if professional_id:
            params["professionalId"] = professional_id
        r = await self.get("/events/available-slots", **params)
        return r.data if r.ok and isinstance(r.data, list) else []

    async def my_appointments(self) -> list[dict]:
        # reconcile=true: API will round-trip each event with googleEventId to GCal
        # so doctors deleting/moving consultas in the GCal UI is reflected here.
        r = await self.get("/events", contactId=self._contact_id, reconcile="true")
        return r.data if r.ok and isinstance(r.data, list) else []

    async def create_event(self, *, starts_iso_utc: str, professional_id: str, kind: str = "consulta") -> ApiResponse:
        body = {
            "title": kind.capitalize(),
            "type": kind,
            "startsAt": starts_iso_utc,
            "contactId": self._contact_id,
            "professionalId": professional_id,
        }
        return await self.post("/events", body)

    async def reserve_event(self, *, starts_iso_utc: str, professional_id: str, kind: str = "consulta") -> ApiResponse:
        body = {
            "title": kind.capitalize(),
            "type": kind,
            "startsAt": starts_iso_utc,
            "contactId": self._contact_id,
            "professionalId": professional_id,
        }
        return await self.post("/events/reserve", body)

    async def confirm_reservation(self, event_id: str) -> ApiResponse:
        return await self.post(f"/events/{event_id}/confirm", {})

    async def release_reservation(self, event_id: str) -> ApiResponse:
        return await self.post(f"/events/{event_id}/release", {})

    async def update_event_start(self, event_id: str, *, starts_iso_utc: str) -> ApiResponse:
        return await self.patch(f"/events/{event_id}", {"startsAt": starts_iso_utc})

    async def reserve_reschedule(
        self,
        event_id: str,
        *,
        starts_iso_utc: str,
        expected_event_version: int,
        idempotency_key: str,
    ) -> ApiResponse:
        return await self.post(
            f"/events/{event_id}/reschedule-reservations",
            {
                "startsAt": starts_iso_utc,
                "expectedEventVersion": expected_event_version,
                **self._event_mutation_context(idempotency_key),
            },
        )

    async def confirm_reschedule(
        self,
        event_id: str,
        reschedule_id: str,
        *,
        expected_event_version: int,
        expected_reservation_version: int,
        idempotency_key: str,
    ) -> ApiResponse:
        return await self.post(
            f"/events/{event_id}/reschedule-reservations/{reschedule_id}/confirm",
            {
                "expectedEventVersion": expected_event_version,
                "expectedReservationVersion": expected_reservation_version,
                **self._event_mutation_context(idempotency_key),
            },
        )

    async def release_reschedule(
        self,
        event_id: str,
        reschedule_id: str,
        *,
        expected_event_version: int,
        expected_reservation_version: int,
        idempotency_key: str,
    ) -> ApiResponse:
        return await self.post(
            f"/events/{event_id}/reschedule-reservations/{reschedule_id}/release",
            {
                "expectedEventVersion": expected_event_version,
                "expectedReservationVersion": expected_reservation_version,
                **self._event_mutation_context(idempotency_key),
            },
        )

    async def delete_event(self, event_id: str) -> ApiResponse:
        return await self.delete(f"/events/{event_id}")

    # ── Cross-turn pending action (persisted in Core API, keyed by conv) ────
    #
    # These are the only surface for the agent's cross-turn state. Callers
    # must translate ApiResponse.ok into their control flow — a network error
    # is NOT the same as "no pending action", and this client refuses to
    # collapse the two.

    async def get_pending_action(self, conversation_id: str) -> ApiResponse:
        """Read the current pending action for a conversation.

        Response.data on 200: `{conversationId, pendingAction, expiresAt, ...}`
        where `pendingAction` is either a `{kind,payload,summary}` dict or `None`
        (row absent OR expired-and-just-cleared by the server).
        """
        return await self.get(f"/conversations/{conversation_id}/pending-action")

    async def upsert_pending_action(
        self,
        conversation_id: str,
        *,
        pending_action: dict,
        expires_at_iso: str | None,
        expected_version: int,
        idempotency_key: str,
    ) -> ApiResponse:
        body: dict = {
            "pendingAction": pending_action,
            **self._envelope(expected_version, idempotency_key),
        }
        if expires_at_iso is not None:
            body["expiresAt"] = expires_at_iso
        return await self._put(f"/conversations/{conversation_id}/pending-action", body)

    async def clear_pending_action(
        self,
        conversation_id: str,
        *,
        expected_version: int,
        idempotency_key: str,
    ) -> ApiResponse:
        # POST .../clear, not DELETE: the concurrency envelope travels in a body.
        return await self.post(
            f"/conversations/{conversation_id}/pending-action/clear",
            self._envelope(expected_version, idempotency_key),
        )

    # ── Full agent-state envelope (Point 2) ─────────────────────────────────
    #
    # The envelope carries both the Point 1 pending-action layer AND the
    # incomplete-flow layer (flow/step/context/flowExpiresAt). Callers should
    # use these for cross-turn continuation; the /pending-action methods above
    # remain for narrow single-layer updates (apply_pending clearing pending
    # without touching the flow, e.g.).

    async def get_agent_state(self, conversation_id: str) -> ApiResponse:
        """Read the full envelope.

        Response.data on 200: `{conversationId, pendingAction, expiresAt,
        flow, step, context, flowExpiresAt, version, updatedAt,
        expired:{flow,pending}}`. `expired.*` is true when the server just
        cleared that layer on this read — the agent should tell the user
        their previous process expired instead of interpreting the current
        message under stale context.
        """
        return await self.get(f"/conversations/{conversation_id}/agent-state")

    async def put_agent_state(
        self,
        conversation_id: str,
        *,
        expected_version: int,
        idempotency_key: str,
        pending_action: dict | None = _UNSET,
        expires_at_iso: str | None = _UNSET,
        flow: str | None = _UNSET,
        step: str | None = _UNSET,
        context: dict | None = _UNSET,
        flow_expires_at_iso: str | None = _UNSET,
    ) -> ApiResponse:
        """Partial upsert. Fields left as _UNSET are omitted from the body,
        so the server preserves the existing value. Pass `None` to explicitly
        clear a field. This matches the semantics of the NestJS DTO.

        `expected_version` and `idempotency_key` are mandatory (Point 3): the
        server compare-and-sets on the version and replays a repeated key.
        """
        body: dict = self._envelope(expected_version, idempotency_key)
        if pending_action is not _UNSET:
            body["pendingAction"] = pending_action
        if expires_at_iso is not _UNSET:
            body["expiresAt"] = expires_at_iso
        if flow is not _UNSET:
            body["flow"] = flow
        if step is not _UNSET:
            body["step"] = step
        if context is not _UNSET:
            body["context"] = context
        if flow_expires_at_iso is not _UNSET:
            body["flowExpiresAt"] = flow_expires_at_iso
        return await self._put(f"/conversations/{conversation_id}/agent-state", body)

    async def clear_agent_state(
        self,
        conversation_id: str,
        *,
        expected_version: int,
        idempotency_key: str,
    ) -> ApiResponse:
        """Full wipe of both layers.

        The row survives as a tombstone so `version` keeps growing — that is
        what makes a stale expectedVersion impossible to resurrect.
        """
        return await self.post(
            f"/conversations/{conversation_id}/agent-state/clear",
            self._envelope(expected_version, idempotency_key),
        )

    def _envelope(self, expected_version: int, idempotency_key: str) -> dict:
        """Concurrency preconditions carried by every mutation."""
        body: dict = {
            "expectedVersion": expected_version,
            "idempotencyKey": idempotency_key,
        }
        # Only sent when this run actually holds the conversation lock; the
        # server rejects a token that is no longer the current owner.
        if self._lock_token:
            body["lockToken"] = self._lock_token
        return body

    def mutation_key(self, suffix: str) -> str:
        request_id = self._request_id or "missing-request-id"
        return f"{request_id}:{suffix}"

    def _event_mutation_context(self, idempotency_key: str) -> dict:
        if not self._conversation_id:
            raise ValueError("conversation_id is required for event mutations")
        body = {
            "conversationId": self._conversation_id,
            "idempotencyKey": idempotency_key,
        }
        if self._lock_token:
            body["lockToken"] = self._lock_token
        return body

    async def _put(self, path: str, json: dict) -> ApiResponse:
        async with httpx.AsyncClient() as c:
            r = await c.put(
                f"{self._base}{path}",
                json=json,
                headers=self._request_headers(),
                timeout=self._timeout,
            )
        observe_core_api("PUT", r.status_code)
        return self._wrap(r)
