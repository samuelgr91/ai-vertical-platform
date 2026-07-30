"""Point 9 correlation, redaction and metrics tests.

These tests use an in-process ASGI app and never call OpenAI, PostgreSQL,
Redis, Meta or the Core API.
"""

from __future__ import annotations

import asyncio
import json

import httpx
from fastapi import FastAPI
from prometheus_client import generate_latest

from app.observability import (
    ObservabilityMiddleware,
    bind_context,
    create_context,
    outbound_headers,
    parse_traceparent,
    structured_log,
)


def test_w3c_trace_and_stable_ids_are_propagated():
    context = create_context(
        {
            "x-correlation-id": "correlation-point9",
            "x-request-id": "request-point9",
            "traceparent": (
                "00-0123456789abcdef0123456789abcdef-"
                "0123456789abcdef-01"
            ),
        }
    )
    assert context.correlation_id == "correlation-point9"
    assert context.trace_id == "0123456789abcdef0123456789abcdef"

    bind_context(
        correlation_id=context.correlation_id,
        trace_id=context.trace_id,
        request_id=context.request_id,
        message_id="message-point9",
        conversation_id="conversation-point9",
        job_id="job-point9",
    )
    headers = outbound_headers()
    assert headers["x-correlation-id"] == "correlation-point9"
    assert headers["x-request-id"] == "request-point9"
    assert headers["x-message-id"] == "message-point9"
    assert headers["x-conversation-id"] == "conversation-point9"
    assert headers["x-job-id"] == "job-point9"
    assert headers["traceparent"].startswith(
        "00-0123456789abcdef0123456789abcdef-"
    )


def test_invalid_traceparent_is_rejected():
    assert (
        parse_traceparent(
            "00-00000000000000000000000000000000-0000000000000000-01"
        )
        is None
    )
    context = create_context(
        {"x-correlation-id": "../../invalid", "traceparent": "invalid"}
    )
    assert len(context.trace_id) == 32
    assert context.correlation_id != "../../invalid"

    identifiers = create_context(
        {
            "x-request-id": "bad id with spaces",
            "x-message-id": "message\ninjection",
            "x-conversation-id": "short",
            "x-job-id": "x" * 65,
        }
    )
    assert identifiers.request_id is None
    assert identifiers.message_id is None
    assert identifiers.conversation_id is None
    assert identifiers.job_id is None


def test_structured_log_drops_content_prompt_and_credentials():
    bind_context(
        correlation_id="correlation-redaction",
        trace_id="0123456789abcdef0123456789abcdef",
        request_id="request-redaction",
        tenant_id="tenant-redaction",
        vertical="HEALTHCARE",
    )
    payload = structured_log(
        "worker.attempt.failed",
        "worker",
        "failure",
        error_code="AGENT_UNAVAILABLE",
        attributes={
            "attempt": 2,
            "retryable": True,
            "message": "conteúdo clínico",
            "prompt": "segredo do sistema",
            "api_key": "sk-do-not-log",
        },
    )
    serialized = json.dumps(payload)
    assert payload["eventCode"] == "worker.attempt.failed"
    assert payload["attributes"] == {"attempt": 2, "retryable": True}
    assert "conteúdo clínico" not in serialized
    assert "segredo do sistema" not in serialized
    assert "sk-do-not-log" not in serialized


async def _exercise_middleware() -> None:
    app = FastAPI()
    app.add_middleware(ObservabilityMiddleware)

    @app.get("/items/{item_id}")
    async def item(item_id: str):
        return {"ok": bool(item_id)}

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://test"
    ) as client:
        response = await client.get(
            "/items/123",
            headers={
                "x-correlation-id": "correlation-middleware",
                "traceparent": (
                    "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-"
                    "bbbbbbbbbbbbbbbb-01"
                ),
            },
        )
    assert response.status_code == 200
    assert response.headers["x-correlation-id"] == "correlation-middleware"
    propagated = parse_traceparent(response.headers["traceparent"])
    assert propagated is not None
    assert propagated[0] == "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"


def test_http_middleware_returns_correlation_and_trace_headers():
    asyncio.run(_exercise_middleware())


def test_prometheus_output_contains_agent_metrics_without_message_text():
    output = generate_latest().decode("utf-8")
    assert "ai_vertical_ai_http_requests_total" in output
    assert "ai_vertical_ai_agent_runs_total" in output
    assert "conteúdo clínico" not in output
