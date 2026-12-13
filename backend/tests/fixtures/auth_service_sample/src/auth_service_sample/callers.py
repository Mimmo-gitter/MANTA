"""Realistic callers of AuthenticationService and token_service for SCIP/Tier-3 testing."""

from __future__ import annotations

from datetime import datetime

from auth_service_sample.auth_service import AuthenticationService
from auth_service_sample.models import AuthError, AuthToken
from auth_service_sample.token_service import verify_access_token


class ApiGatewayMiddleware:
    """Simulates an API gateway validating bearer tokens before forwarding requests."""

    def __init__(self, auth_service: AuthenticationService, *, secret_key: str) -> None:
        self._auth_service = auth_service
        self._secret_key = secret_key

    def authorize_request(
        self,
        authorization_header: str | None,
        *,
        required_role: str | None = None,
        now: datetime | None = None,
    ) -> dict[str, object]:
        if not authorization_header or not authorization_header.startswith("Bearer "):
            raise AuthError("Missing bearer token")
        raw_token = authorization_header.removeprefix("Bearer ").strip()
        claims = verify_access_token(
            raw_token,
            secret_key=self._secret_key,
            token_store=self._auth_service.token_store,
            now=now,
        )
        if required_role is not None and claims.get("role") != required_role:
            raise AuthError(f"Insufficient role: expected {required_role}")
        return claims


class SessionRefreshWorker:
    """Simulates a background client rotating tokens before expiration."""

    def __init__(self, auth_service: AuthenticationService) -> None:
        self._auth_service = auth_service

    def rotate_token(self, raw_token: str, *, now: datetime | None = None) -> AuthToken:
        return self._auth_service.refresh_session(raw_token, now=now)


class AdminAuditCaller:
    """Simulates an admin controller unlocking accounts after verification."""

    def __init__(self, gateway: ApiGatewayMiddleware, auth_service: AuthenticationService) -> None:
        self._gateway = gateway
        self._auth_service = auth_service

    def unlock_user_as_admin(
        self,
        authorization_header: str | None,
        *,
        target_email: str,
        now: datetime | None = None,
    ) -> None:
        self._gateway.authorize_request(
            authorization_header,
            required_role="TENANT_ADMIN",
            now=now,
        )
        self._auth_service.unlock_account(target_email)
