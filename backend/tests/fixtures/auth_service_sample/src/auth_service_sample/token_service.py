"""HMAC-SHA256 token issuance, verification, and revocation."""

from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import uuid

from auth_service_sample.models import (
    AuthToken,
    InvalidTokenError,
    TokenExpiredError,
    TokenRevokedError,
)


class TokenStore:
    """In-memory token revocation registry."""

    def __init__(self) -> None:
        self._revoked_ids: set[str] = set()

    def revoke(self, token_id: str) -> None:
        self._revoked_ids.add(token_id)

    def is_revoked(self, token_id: str) -> bool:
        return token_id in self._revoked_ids


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(data: str) -> bytes:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + padding)


def issue_access_token(
    *,
    user_id: str,
    role: str,
    secret_key: str,
    ttl_seconds: int = 900,
    now: datetime | None = None,
) -> AuthToken:
    """Issue an HMAC-SHA256 signed access token."""
    if not secret_key:
        raise ValueError("secret_key must be non-empty")
    if ttl_seconds <= 0:
        raise ValueError("ttl_seconds must be positive")

    issued_at = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    expires_at = issued_at + timedelta(seconds=ttl_seconds)
    token_id = str(uuid.uuid4())
    payload = {
        "jti": token_id,
        "sub": user_id,
        "role": role,
        "iat": int(issued_at.timestamp()),
        "exp": int(expires_at.timestamp()),
    }
    encoded_payload = _b64url_encode(
        json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    )
    sig = hmac.new(
        secret_key.encode("utf-8"),
        encoded_payload.encode("ascii"),
        hashlib.sha256,
    ).digest()
    raw_token = f"{encoded_payload}.{_b64url_encode(sig)}"
    return AuthToken(
        token_id=token_id,
        user_id=user_id,
        role=role,
        issued_at=issued_at,
        expires_at=expires_at,
        raw_token=raw_token,
    )


def verify_access_token(
    raw_token: str,
    *,
    secret_key: str,
    token_store: TokenStore | None = None,
    now: datetime | None = None,
) -> dict[str, object]:
    """Verify signature, expiration, and revocation status of an access token."""
    if not raw_token or "." not in raw_token:
        raise InvalidTokenError("Malformed token format")

    encoded_payload, encoded_sig = raw_token.split(".", 1)
    expected_sig = hmac.new(
        secret_key.encode("utf-8"),
        encoded_payload.encode("ascii"),
        hashlib.sha256,
    ).digest()
    try:
        provided_sig = _b64url_decode(encoded_sig)
    except Exception as exc:
        raise InvalidTokenError("Invalid signature encoding") from exc

    if not hmac.compare_digest(expected_sig, provided_sig):
        raise InvalidTokenError("Invalid token signature")

    try:
        claims = json.loads(_b64url_decode(encoded_payload).decode("utf-8"))
    except Exception as exc:
        raise InvalidTokenError("Invalid token payload") from exc

    if not isinstance(claims, dict) or "jti" not in claims or "exp" not in claims:
        raise InvalidTokenError("Missing required token claims")

    ref_now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    if int(ref_now.timestamp()) >= int(claims["exp"]):
        raise TokenExpiredError("Token has expired")

    if token_store is not None and token_store.is_revoked(str(claims["jti"])):
        raise TokenRevokedError("Token has been revoked")

    return claims
