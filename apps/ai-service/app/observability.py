"""Point 9 observability primitives shared by every AI vertical.

Only identifiers, bounded codes and timings are emitted. Conversation text,
prompts, tool payloads, credentials and clinical data are deliberately absent
from this module's API.
"""

from __future__ import annotations

import json
import logging
import re
import secrets
import time
import uuid
from contextvars import ContextVar
from dataclasses import asdict, dataclass, replace
from typing import Any, Awaitable, Callable

from prometheus_client import Counter, Gauge, Histogram
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import Response


_CORRELATION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$")
_TRACEPARENT_RE = re.compile(
    r"^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$"
)
_UUID_RE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-"
    r"[89ab][0-9a-f]{3}-[0-9a-f]{12}",
    re.IGNORECASE,
)
_SAFE_ATTRIBUTE_KEYS = {
    "status_code",
    "status_class",
    "operation",
    "version",
    "expected_version",
    "result_version",
    "replayed",
    "retryable",
    "dependency",
    "attempt",
    "max_attempts",
    "method",
    "route",
    "count",
    "model_version",
    "prompt_version",
}

_logger = logging.getLogger("ai_service.observability")


@dataclass(frozen=True)
class TraceContext:
    service: str = "ai-service"
    correlation_id: str = ""
    trace_id: str = ""
    span_id: str = ""
    request_id: str | None = None
    message_id: str | None = None
    conversation_id: str | None = None
    job_id: str | None = None
    tenant_id: str | None = None
    vertical: str | None = None


_context: ContextVar[TraceContext | None] = ContextVar(
    "agent_observability_context", default=None
)


HTTP_REQUESTS = Counter(
    "ai_vertical_ai_http_requests_total",
    "AI Service HTTP requests by bounded route and status class.",
    ["method", "route", "status_class"],
)
HTTP_DURATION = Histogram(
    "ai_vertical_ai_http_request_duration_seconds",
    "AI Service HTTP latency.",
    ["method", "route"],
    buckets=(0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60),
)
AGENT_RUNS = Counter(
    "ai_vertical_ai_agent_runs_total",
    "Agent execution outcomes.",
    ["outcome", "error_code", "vertical"],
)
AGENT_DURATION = Histogram(
    "ai_vertical_ai_agent_duration_seconds",
    "Agent execution latency.",
    ["outcome", "vertical"],
    buckets=(0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30, 60, 120),
)
HANDOFFS = Counter(
    "ai_vertical_ai_handoffs_total",
    "AI Service handoffs by bounded reason.",
    ["reason", "vertical"],
)
CORE_API_CALLS = Counter(
    "ai_vertical_ai_core_api_calls_total",
    "AI Service calls back to the Core API.",
    ["method", "outcome", "status_class"],
)
DEPENDENCY_READY = Gauge(
    "ai_vertical_ai_dependency_ready",
    "AI Service dependency readiness.",
    ["dependency"],
)


def _random_trace_id() -> str:
    return secrets.token_hex(16)


def _random_span_id() -> str:
    return secrets.token_hex(8)


def _valid_hex(value: str) -> bool:
    return any(char != "0" for char in value)


def parse_traceparent(value: str | None) -> tuple[str, str] | None:
    if not value:
        return None
    match = _TRACEPARENT_RE.fullmatch(value.lower())
    if not match or not _valid_hex(match.group(1)) or not _valid_hex(match.group(2)):
        return None
    return match.group(1), match.group(2)


def create_context(headers: Any | None = None) -> TraceContext:
    headers = headers or {}
    supplied_correlation = headers.get("x-correlation-id")
    parent = parse_traceparent(headers.get("traceparent"))
    correlation_id = (
        supplied_correlation
        if isinstance(supplied_correlation, str)
        and _CORRELATION_RE.fullmatch(supplied_correlation)
        else str(uuid.uuid4())
    )
    def bounded_id(header: str) -> str | None:
        value = headers.get(header)
        if isinstance(value, str) and _CORRELATION_RE.fullmatch(value):
            return value
        return None

    return TraceContext(
        correlation_id=correlation_id,
        trace_id=parent[0] if parent else _random_trace_id(),
        span_id=_random_span_id(),
        request_id=bounded_id("x-request-id"),
        message_id=bounded_id("x-message-id"),
        conversation_id=bounded_id("x-conversation-id"),
        job_id=bounded_id("x-job-id"),
    )


def current_context() -> TraceContext:
    return _context.get() or create_context()


def bind_context(**values: str | None) -> TraceContext:
    current = current_context()
    allowed = {
        key: value
        for key, value in values.items()
        if key in TraceContext.__dataclass_fields__ and value is not None
    }
    updated = replace(current, **allowed)
    _context.set(updated)
    return updated


def outbound_headers() -> dict[str, str]:
    context = current_context()
    headers = {
        "x-correlation-id": context.correlation_id,
        "traceparent": f"00-{context.trace_id}-{_random_span_id()}-01",
    }
    for header, value in (
        ("x-request-id", context.request_id),
        ("x-message-id", context.message_id),
        ("x-conversation-id", context.conversation_id),
        ("x-job-id", context.job_id),
    ):
        if value:
            headers[header] = value
    return headers


def _safe_label(value: str | None, fallback: str = "none") -> str:
    if not value:
        return fallback
    return re.sub(r"[^a-zA-Z0-9_.-]", "_", value)[:64]


def _safe_attributes(
    attributes: dict[str, Any] | None,
) -> dict[str, str | int | float | bool | None] | None:
    if not attributes:
        return None
    result: dict[str, str | int | float | bool | None] = {}
    for key, value in attributes.items():
        if key not in _SAFE_ATTRIBUTE_KEYS:
            continue
        if isinstance(value, (str, int, float, bool)) or value is None:
            result[key] = value[:200] if isinstance(value, str) else value
    return result or None


def structured_log(
    event: str,
    stage: str,
    outcome: str,
    *,
    level: str = "info",
    error_code: str | None = None,
    duration_ms: float | None = None,
    attributes: dict[str, Any] | None = None,
) -> dict[str, Any]:
    context = current_context()
    payload: dict[str, Any] = {
        "timestamp": time.time(),
        "level": level,
        "service": context.service,
        "eventCode": event,
        "stage": stage,
        "outcome": outcome,
        "correlationId": context.correlation_id,
        "traceId": context.trace_id,
    }
    for key, value in asdict(context).items():
        if key in {"service", "correlation_id", "trace_id", "span_id"} or not value:
            continue
        payload[
            {
                "request_id": "requestId",
                "message_id": "messageId",
                "conversation_id": "conversationId",
                "job_id": "jobId",
                "tenant_id": "tenantId",
                "vertical": "vertical",
            }[key]
        ] = value
    if error_code:
        payload["errorCode"] = error_code[:64]
    if duration_ms is not None:
        payload["durationMs"] = max(0, round(duration_ms))
    safe_attributes = _safe_attributes(attributes)
    if safe_attributes:
        payload["attributes"] = safe_attributes
    getattr(_logger, level if level in {"info", "warning", "error"} else "info")(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    )
    return payload


def observe_agent(
    outcome: str,
    duration_ms: float,
    *,
    vertical: str,
    error_code: str | None = None,
    handoff_reason: str | None = None,
) -> None:
    AGENT_RUNS.labels(
        _safe_label(outcome),
        _safe_label(error_code),
        _safe_label(vertical, "unknown"),
    ).inc()
    AGENT_DURATION.labels(
        _safe_label(outcome), _safe_label(vertical, "unknown")
    ).observe(max(duration_ms, 0) / 1000)
    if handoff_reason:
        HANDOFFS.labels(
            _safe_label(handoff_reason, "unspecified"),
            _safe_label(vertical, "unknown"),
        ).inc()


def observe_core_api(method: str, status_code: int) -> None:
    status_class = f"{status_code // 100}xx"
    outcome = "success" if 200 <= status_code < 300 else "failure"
    CORE_API_CALLS.labels(method.upper(), outcome, status_class).inc()


def set_dependency_ready(dependency: str, ready: bool) -> None:
    DEPENDENCY_READY.labels(_safe_label(dependency)).set(1 if ready else 0)


def _bounded_route(request: Request) -> str:
    route = request.scope.get("route")
    path = getattr(route, "path", request.url.path)
    return _UUID_RE.sub(":id", str(path))[:160]


class ObservabilityMiddleware(BaseHTTPMiddleware):
    async def dispatch(
        self,
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        context = create_context(request.headers)
        token = _context.set(context)
        started = time.perf_counter()
        status_code = 500
        try:
            response = await call_next(request)
            status_code = response.status_code
            response.headers["x-correlation-id"] = current_context().correlation_id
            response.headers[
                "traceparent"
            ] = f"00-{current_context().trace_id}-{current_context().span_id}-01"
            return response
        except Exception:
            structured_log(
                "http.request.failed",
                "http",
                "failure",
                level="error",
                error_code="AI_HTTP_UNHANDLED",
                duration_ms=(time.perf_counter() - started) * 1000,
            )
            raise
        finally:
            duration = time.perf_counter() - started
            route = _bounded_route(request)
            HTTP_REQUESTS.labels(
                request.method, route, f"{status_code // 100}xx"
            ).inc()
            HTTP_DURATION.labels(request.method, route).observe(duration)
            structured_log(
                "http.request.completed",
                "http",
                "success" if status_code < 500 else "failure",
                error_code=f"HTTP_{status_code}" if status_code >= 500 else None,
                duration_ms=duration * 1000,
                attributes={
                    "method": request.method,
                    "route": route,
                    "status_code": status_code,
                    "status_class": f"{status_code // 100}xx",
                },
            )
            _context.reset(token)
