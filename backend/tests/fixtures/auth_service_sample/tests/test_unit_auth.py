"""Unit tests for auth_service_sample (password hashing, token issuance/verification, lockouts)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from auth_service_sample.auth_service import (
    AuthenticationService,
    hash_password,
    verify_password,
)
from auth_service_sample.models import (
    AccountLockedError,
    InvalidCredentialsError,
    InvalidTokenError,
    TokenExpiredError,
    TokenRevokedError,
)
from auth_service_sample.token_service import (
    TokenStore,
    issue_access_token,
    verify_access_token,
)
import pytest

SECRET = "unit-test-hmac-secret-key"


def test_password_hashing_and_constant_time_verification() -> None:
    stored = hash_password("S3cur3P@ss!")
    assert stored.startswith("pbkdf2_sha256$")
    assert verify_password("S3cur3P@ss!", stored) is True
    assert verify_password("WrongP@ss!", stored) is False
    assert verify_password("S3cur3P@ss!", "malformed-hash") is False


def test_issue_and_verify_access_token_lifecycle() -> None:
    now = datetime(2026, 12, 11, 10, 0, 0, tzinfo=timezone.utc)
    store = TokenStore()
    tok = issue_access_token(
        user_id="user-1",
        role="DEVELOPER",
        secret_key=SECRET,
        ttl_seconds=300,
        now=now,
    )
    claims = verify_access_token(
        tok.raw_token,
        secret_key=SECRET,
        token_store=store,
        now=now + timedelta(seconds=60),
    )
    assert claims["sub"] == "user-1"
    assert claims["role"] == "DEVELOPER"

    with pytest.raises(TokenExpiredError):
        verify_access_token(
            tok.raw_token,
            secret_key=SECRET,
            token_store=store,
            now=now + timedelta(seconds=301),
        )

    store.revoke(tok.token_id)
    with pytest.raises(TokenRevokedError):
        verify_access_token(
            tok.raw_token,
            secret_key=SECRET,
            token_store=store,
            now=now + timedelta(seconds=10),
        )


def test_invalid_token_signature_rejected() -> None:
    tok = issue_access_token(user_id="u1", role="DEVELOPER", secret_key=SECRET)
    with pytest.raises(InvalidTokenError):
        verify_access_token(tok.raw_token, secret_key="wrong-secret")


def test_account_locks_after_max_failed_attempts() -> None:
    svc = AuthenticationService(secret_key=SECRET, max_failed_attempts=3)
    svc.register_user(email="alice@manta.local", password="CorrectPassword1!")

    for _ in range(3):
        with pytest.raises(InvalidCredentialsError):
            svc.authenticate(email="alice@manta.local", password="BadPassword")

    with pytest.raises(AccountLockedError):
        svc.authenticate(email="alice@manta.local", password="CorrectPassword1!")
