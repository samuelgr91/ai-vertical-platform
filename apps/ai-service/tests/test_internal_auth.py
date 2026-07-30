"""Point 7 internal service authentication tests.

No test calls OpenAI, Meta, PostgreSQL or the Core API.
"""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, patch
import httpx
import pytest

from app.config import Settings, get_settings
from app.security import validate_security_settings
from main import app

TOKEN = "internal-test-token-with-at-least-32-chars"


@pytest.fixture(autouse=True)
def _secure_settings(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("INTERNAL_SERVICE_TOKEN", TOKEN)
    monkeypatch.setenv("OPENAI_API_KEY", "test-openai-key-not-a-real-secret")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


async def _exercise_internal_auth() -> None:
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        assert (await client.get("/health")).status_code == 200
        assert (await client.get("/health/rag")).status_code == 401

        missing = await client.post("/recepcionista/run", json={})
        assert missing.status_code == 401
        assert missing.json()["detail"]["code"] == "INVALID_INTERNAL_TOKEN"

        invalid = await client.post(
            "/recepcionista/run",
            headers={"x-internal-token": "wrong-token-with-at-least-32-chars"},
            json={},
        )
        assert invalid.status_code == 401

        # Authentication succeeded; request-shape validation is the next
        # boundary, proving the middleware did not merely make the route public.
        authenticated = await client.post(
            "/recepcionista/run",
            headers={"x-internal-token": TOKEN},
            json={},
        )
        assert authenticated.status_code == 422

        sensitive = "provider-error-contained-a-sensitive-token"
        with patch(
            "app.routers.recepcionista.run_receptionist",
            new=AsyncMock(side_effect=RuntimeError(sensitive)),
        ):
            failed = await client.post(
                "/recepcionista/run",
                headers={"x-internal-token": TOKEN},
                json={
                    "message": "teste",
                    "contact_id": "contact",
                    "tenant_id": "tenant",
                    "conversation_id": "conversation",
                    "request_id": "request",
                },
            )
        assert failed.status_code == 500
        assert failed.json()["detail"]["code"] == "AI_AGENT_FAILED"
        assert failed.json()["detail"]["stage"] == "agent_execution"
        assert sensitive not in failed.text


def test_health_is_public_but_internal_routes_require_token():
    asyncio.run(_exercise_internal_auth())


def test_startup_validation_rejects_absent_or_short_secret():
    absent = Settings(_env_file=None, INTERNAL_SERVICE_TOKEN="")
    with pytest.raises(RuntimeError, match="INTERNAL_SERVICE_TOKEN"):
        validate_security_settings(absent)

    short = Settings(_env_file=None, INTERNAL_SERVICE_TOKEN="short")
    with pytest.raises(RuntimeError, match="too short"):
        validate_security_settings(short)


def test_startup_validation_never_exposes_the_secret():
    secret = "short-and-sensitive"
    settings = Settings(_env_file=None, INTERNAL_SERVICE_TOKEN=secret)
    with pytest.raises(RuntimeError) as exc:
        validate_security_settings(settings)
    assert secret not in str(exc.value)


def test_production_rejects_documented_placeholder():
    settings = Settings(
        _env_file=None,
        NODE_ENV="production",
        INTERNAL_SERVICE_TOKEN="replace-with-a-random-32-plus-character-token",
    )
    with pytest.raises(RuntimeError, match="not production-safe"):
        validate_security_settings(settings)
