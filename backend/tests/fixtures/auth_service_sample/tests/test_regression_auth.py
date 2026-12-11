"""Regression suite for auth_service_sample edge cases and security invariants."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from auth_service_sample.auth_service import AuthenticationService
from auth_service_sample.models import (
    AccountLockedError,
    InvalidCredentialsError,
    InvalidTokenError,
    TokenRevokedError,
)
from auth_service_sample.token_service import verify_access_token
import pytest

SECRET = "regression-test-hmac-secret"


def test_regression_case_insensitive_email_and_lockout_resets_on_success() -> None:
    auth = AuthenticationService(secret_key=SECRET, max_failed_attempts=3)
    auth.register_user(email="CaseUser@Manta.Local", password="ValidPassword1!")

    # 2 failures (below threshold), then 1 success -> counter resets to 0
    for _ in range(2):
        with pytest.raises(InvalidCredentialsError):
            auth.authenticate(email="caseuser@manta.local", password="bad")

    tok, _ = auth.authenticate(email="CASEUSER@MANTA.LOCAL", password="ValidPassword1!")
    assert tok.raw_token

    # Another 2 failures should NOT lock because counter was reset
    for _ in range(2):
        with pytest.raises(InvalidCredentialsError):
            auth.authenticate(email="caseuser@manta.local", password="bad")

    tok2, _ = auth.authenticate(email="caseuser@manta.local", password="ValidPassword1!")
    assert tok2.token_id != tok.token_id


def test_regression_tampered_payload_rejected_even_with_valid_format() -> None:
    auth = AuthenticationService(secret_key=SECRET)
    auth.register_user(email="dev@manta.local", password="DevPassword1!", role="DEVELOPER")
    tok, _ = auth.authenticate(email="dev@manta.local", password="DevPassword1!")

    payload_part, sig_part = tok.raw_token.split(".", 1)
    tampered_payload = payload_part[:-1] + ("A" if payload_part[-1] != "A" else "B")
    with pytest.raises(InvalidTokenError):
        verify_access_token(f"{tampered_payload}.{sig_part}", secret_key=SECRET)


def test_regression_refresh_rejected_for_locked_account_and_replay_blocked() -> None:
    now = datetime(2026, 12, 11, 10, 0, 0, tzinfo=timezone.utc)
    auth = AuthenticationService(secret_key=SECRET, max_failed_attempts=1)
    auth.register_user(email="user@manta.local", password="Password1!", role="DEVELOPER")
    tok, _ = auth.authenticate(email="user@manta.local", password="Password1!", now=now)

    # Refresh once succeeds and revokes old token
    new_tok = auth.refresh_session(tok.raw_token, now=now + timedelta(seconds=10))
    assert new_tok.raw_token

    # Replaying the original token fails with TokenRevokedError
    with pytest.raises(TokenRevokedError):
        auth.refresh_session(tok.raw_token, now=now + timedelta(seconds=20))

    # Lock account via failed login -> refreshing new_tok must fail with AccountLockedError
    with pytest.raises(InvalidCredentialsError):
        auth.authenticate(email="user@manta.local", password="wrong", now=now)

    with pytest.raises(AccountLockedError):
        auth.refresh_session(new_tok.raw_token, now=now + timedelta(seconds=30))
