"""Thin HTTP client for the core NestJS API.

All scheduling state lives behind this. Any node that mutates state goes
through one of these methods — never directly via httpx.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import httpx

from app.config import get_settings


@dataclass
class ApiResponse:
    status: int
    data: Any
    text: str = ""

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300


class BackendClient:
    """Wraps httpx with internal-token auth and the active tenant header."""

    def __init__(self, *, tenant_id: str, contact_id: str, timeout: float = 15.0):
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

    # ── Generic verbs ────────────────────────────────────────────────────
    async def get(self, path: str, **params: Any) -> ApiResponse:
        async with httpx.AsyncClient() as c:
            r = await c.get(f"{self._base}{path}", params=params, headers=self._headers, timeout=self._timeout)
        return self._wrap(r)

    async def post(self, path: str, json: dict) -> ApiResponse:
        async with httpx.AsyncClient() as c:
            r = await c.post(f"{self._base}{path}", json=json, headers=self._headers, timeout=self._timeout)
        return self._wrap(r)

    async def patch(self, path: str, json: dict) -> ApiResponse:
        async with httpx.AsyncClient() as c:
            r = await c.patch(f"{self._base}{path}", json=json, headers=self._headers, timeout=self._timeout)
        return self._wrap(r)

    async def delete(self, path: str) -> ApiResponse:
        async with httpx.AsyncClient() as c:
            r = await c.delete(f"{self._base}{path}", headers=self._headers, timeout=self._timeout)
        return self._wrap(r)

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

    async def delete_event(self, event_id: str) -> ApiResponse:
        return await self.delete(f"/events/{event_id}")
