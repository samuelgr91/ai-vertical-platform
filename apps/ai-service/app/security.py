from __future__ import annotations

import hmac
from collections.abc import Awaitable, Callable

from fastapi import Request, Response
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

from app.config import Settings, get_settings

_PUBLIC_PATHS = {"/health", "/health/live", "/health/ready", "/metrics"}
_DEVELOPMENT_TOKEN_PLACEHOLDERS = {
    "dev-internal-token-change-in-production",
    "replace-with-a-random-32-plus-character-token",
}
INTERNAL_ERROR_MESSAGE = "Internal service processing failed."


def validate_security_settings(settings: Settings) -> None:
    """Fail startup without the shared internal credential.

    The exception deliberately contains only the setting name, never a value.
    """

    token = settings.INTERNAL_SERVICE_TOKEN
    if not token:
        raise RuntimeError(
            "Missing required security configuration: INTERNAL_SERVICE_TOKEN"
        )
    if len(token) < 32:
        raise RuntimeError(
            "Invalid security configuration: INTERNAL_SERVICE_TOKEN is too short"
        )
    if (
        settings.NODE_ENV == "production"
        and token in _DEVELOPMENT_TOKEN_PLACEHOLDERS
    ):
        raise RuntimeError(
            "Invalid security configuration: INTERNAL_SERVICE_TOKEN is not production-safe"
        )


def internal_token_matches(supplied: str | None, expected: str) -> bool:
    if supplied is None:
        return False
    return hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8"))


class InternalServiceAuthMiddleware(BaseHTTPMiddleware):
    """Authenticate internal AI routes; operational health/metrics stay public."""

    async def dispatch(
        self,
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        if request.url.path in _PUBLIC_PATHS:
            return await call_next(request)

        expected = get_settings().INTERNAL_SERVICE_TOKEN
        supplied = request.headers.get("x-internal-token")
        if not internal_token_matches(supplied, expected):
            return JSONResponse(
                status_code=401,
                content={
                    "detail": {
                        "code": "INVALID_INTERNAL_TOKEN",
                        "message": "Internal service authentication failed.",
                    }
                },
            )

        return await call_next(request)
