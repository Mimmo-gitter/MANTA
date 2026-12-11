"""Domain models and exceptions for the sample authentication service."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone


class AuthError(Exception):
    """Base authentication error."""


class InvalidCredentialsError(AuthError):
    """Raised when username or password verification fails."""


class TokenExpiredError(AuthError):
    """Raised when an access or refresh token has passed its expiry."""


class TokenRevokedError(AuthError):
    """Raised when a token has been explicitly revoked."""


class InvalidTokenError(AuthError):
    """Raised when a token signature or payload is malformed."""


class AccountLockedError(AuthError):
    """Raised when an account is locked due to excessive failed attempts."""


@dataclass
class UserAccount:
    """In-memory user record."""

    user_id: str
    email: str
    password_hash: str
    role: str = "DEVELOPER"
    failed_attempts: int = 0
    is_locked: bool = False
    is_active: bool = True


@dataclass(frozen=True)
class AuthToken:
    """Signed authentication token payload."""

    token_id: str
    user_id: str
    role: str
    issued_at: datetime
    expires_at: datetime
    raw_token: str


@dataclass
class SessionRecord:
    """Active user session tracked by the authentication service."""

    session_id: str
    user_id: str
    token_id: str
    created_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    active: bool = True
