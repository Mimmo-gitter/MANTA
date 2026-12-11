"""Core authentication service with PBKDF2 password hashing and lockout protection."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import hmac
import os
import uuid

from auth_service_sample.models import (
    AccountLockedError,
    AuthToken,
    InvalidCredentialsError,
    SessionRecord,
    UserAccount,
)
from auth_service_sample.token_service import (
    TokenStore,
    issue_access_token,
    verify_access_token,
)

MAX_FAILED_ATTEMPTS = 5
PBKDF2_ITERATIONS = 100_000


def hash_password(password: str, *, salt: bytes | None = None) -> str:
    """Hash a plaintext password using PBKDF2-HMAC-SHA256."""
    if not password:
        raise ValueError("Password must not be empty")
    raw_salt = salt if salt is not None else os.urandom(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        raw_salt,
        PBKDF2_ITERATIONS,
    )
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${raw_salt.hex()}${digest.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Constant-time verification of a password against a stored PBKDF2 hash."""
    parts = stored_hash.split("$")
    if len(parts) != 4 or parts[0] != "pbkdf2_sha256":
        return False
    iterations = int(parts[1])
    salt = bytes.fromhex(parts[2])
    expected_hex = parts[3]
    derived = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt,
        iterations,
    )
    return hmac.compare_digest(derived.hex(), expected_hex)


class AuthenticationService:
    """Manages user registration, credential login, session rotation, and lockouts."""

    def __init__(
        self,
        *,
        secret_key: str,
        token_store: TokenStore | None = None,
        max_failed_attempts: int = MAX_FAILED_ATTEMPTS,
    ) -> None:
        self._secret_key = secret_key
        self._token_store = token_store or TokenStore()
        self._max_failed_attempts = max_failed_attempts
        self._users_by_email: dict[str, UserAccount] = {}
        self._users_by_id: dict[str, UserAccount] = {}
        self._sessions: dict[str, SessionRecord] = {}

    @property
    def token_store(self) -> TokenStore:
        return self._token_store

    def register_user(self, *, email: str, password: str, role: str = "DEVELOPER") -> UserAccount:
        normalized_email = email.strip().lower()
        if normalized_email in self._users_by_email:
            raise ValueError(f"User already exists: {normalized_email}")
        account = UserAccount(
            user_id=str(uuid.uuid4()),
            email=normalized_email,
            password_hash=hash_password(password),
            role=role,
        )
        self._users_by_email[normalized_email] = account
        self._users_by_id[account.user_id] = account
        return account

    def authenticate(
        self,
        *,
        email: str,
        password: str,
        ttl_seconds: int = 900,
        now: datetime | None = None,
    ) -> tuple[AuthToken, SessionRecord]:
        normalized_email = email.strip().lower()
        user = self._users_by_email.get(normalized_email)
        if user is None or not user.is_active:
            raise InvalidCredentialsError("Invalid email or password")

        if user.is_locked:
            raise AccountLockedError("Account is locked due to excessive failed attempts")

        if not verify_password(password, user.password_hash):
            user.failed_attempts += 1
            if user.failed_attempts >= self._max_failed_attempts:
                user.is_locked = True
            raise InvalidCredentialsError("Invalid email or password")

        user.failed_attempts = 0
        token = issue_access_token(
            user_id=user.user_id,
            role=user.role,
            secret_key=self._secret_key,
            ttl_seconds=ttl_seconds,
            now=now,
        )
        session = SessionRecord(
            session_id=str(uuid.uuid4()),
            user_id=user.user_id,
            token_id=token.token_id,
            created_at=now or datetime.now(timezone.utc),
        )
        self._sessions[session.session_id] = session
        return token, session

    def refresh_session(
        self,
        raw_token: str,
        *,
        ttl_seconds: int = 900,
        now: datetime | None = None,
    ) -> AuthToken:
        claims = verify_access_token(
            raw_token,
            secret_key=self._secret_key,
            token_store=self._token_store,
            now=now,
        )
        user_id = str(claims["sub"])
        user = self._users_by_id.get(user_id)
        if user is None or not user.is_active:
            raise InvalidCredentialsError("User no longer active")
        if user.is_locked:
            raise AccountLockedError("Account is locked")

        self._token_store.revoke(str(claims["jti"]))
        return issue_access_token(
            user_id=user.user_id,
            role=user.role,
            secret_key=self._secret_key,
            ttl_seconds=ttl_seconds,
            now=now,
        )

    def unlock_account(self, email: str) -> None:
        user = self._users_by_email.get(email.strip().lower())
        if user is not None:
            user.is_locked = False
            user.failed_attempts = 0
