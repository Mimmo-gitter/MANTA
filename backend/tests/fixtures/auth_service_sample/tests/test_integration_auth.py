"""Interface integration tests for auth_service_sample callers and service boundaries."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from auth_service_sample.auth_service import AuthenticationService
from auth_service_sample.callers import (
    AdminAuditCaller,
    ApiGatewayMiddleware,
    SessionRefreshWorker,
)
from auth_service_sample.models import AuthError, TokenRevokedError
import pytest

SECRET = "integration-test-hmac-secret"


def test_gateway_middleware_authorizes_and_enforces_role() -> None:
    now = datetime(2026, 12, 11, 10, 0, 0, tzinfo=timezone.utc)
    auth = AuthenticationService(secret_key=SECRET)
    auth.register_user(email="dev@manta.local", password="DevPassword1!", role="DEVELOPER")
    token, _ = auth.authenticate(email="dev@manta.local", password="DevPassword1!", now=now)

    gateway = ApiGatewayMiddleware(auth, secret_key=SECRET)
    claims = gateway.authorize_request(
        f"Bearer {token.raw_token}",
        required_role="DEVELOPER",
        now=now + timedelta(seconds=30),
    )
    assert claims["role"] == "DEVELOPER"

    with pytest.raises(AuthError, match="Insufficient role"):
        gateway.authorize_request(
            f"Bearer {token.raw_token}",
            required_role="TENANT_ADMIN",
            now=now + timedelta(seconds=30),
        )


def test_session_refresh_worker_rotates_and_revokes_previous_token() -> None:
    now = datetime(2026, 12, 11, 10, 0, 0, tzinfo=timezone.utc)
    auth = AuthenticationService(secret_key=SECRET)
    auth.register_user(email="bob@manta.local", password="BobPassword1!", role="QA_ENGINEER")
    initial_token, _ = auth.authenticate(email="bob@manta.local", password="BobPassword1!", now=now)

    worker = SessionRefreshWorker(auth)
    gateway = ApiGatewayMiddleware(auth, secret_key=SECRET)

    rotated = worker.rotate_token(initial_token.raw_token, now=now + timedelta(minutes=5))
    assert rotated.token_id != initial_token.token_id

    # New token works
    claims = gateway.authorize_request(
        f"Bearer {rotated.raw_token}",
        now=now + timedelta(minutes=6),
    )
    assert claims["role"] == "QA_ENGINEER"

    # Old token is revoked
    with pytest.raises(TokenRevokedError):
        gateway.authorize_request(
            f"Bearer {initial_token.raw_token}",
            now=now + timedelta(minutes=6),
        )


def test_admin_audit_caller_unlocks_locked_account() -> None:
    now = datetime(2026, 12, 11, 10, 0, 0, tzinfo=timezone.utc)
    auth = AuthenticationService(secret_key=SECRET, max_failed_attempts=2)
    auth.register_user(email="locked@manta.local", password="UserPass1!", role="DEVELOPER")
    auth.register_user(email="admin@manta.local", password="AdminPass1!", role="TENANT_ADMIN")

    for _ in range(2):
        with pytest.raises(AuthError):
            auth.authenticate(email="locked@manta.local", password="wrong", now=now)

    admin_tok, _ = auth.authenticate(email="admin@manta.local", password="AdminPass1!", now=now)
    gateway = ApiGatewayMiddleware(auth, secret_key=SECRET)
    admin_caller = AdminAuditCaller(gateway, auth)

    admin_caller.unlock_user_as_admin(
        f"Bearer {admin_tok.raw_token}",
        target_email="locked@manta.local",
        now=now + timedelta(seconds=10),
    )

    unlocked_tok, _ = auth.authenticate(email="locked@manta.local", password="UserPass1!", now=now)
    assert unlocked_tok.raw_token
