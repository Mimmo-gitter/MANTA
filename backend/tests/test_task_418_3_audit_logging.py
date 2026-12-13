"""TASK-418-3 (SCRUM-661 / US-64): Structured JSON Audit Trail, Secret Scrubbing, DENIED Logging & 403 RBAC Tests.

Verifies without requiring live PostgreSQL:
1. Role change, ADR approval, and Developer DENIED audit events emit structured JSON logs
   containing all 9 required fields (`timestamp`, `tenant_id`, `trace_id`, `component`,
   `severity`, `operation`, `actor`, `target`, `outcome`) with zero secrets leaked.
2. `DEVELOPER` receives HTTP 403 Forbidden on `GET /api/v1/audit-log` and emits a `DENIED`
   structured audit log entry.
3. `TENANT_ADMIN` receives HTTP 200 on `GET /api/v1/audit-log` with `actor`, `operation`,
   and `outcome` filters forwarded cleanly.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import logging
import time
from unittest import mock
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest

from app.audit.schemas import AuditLogEntryResponse
from app.audit.service import record_audit_event
from app.auth.jwks import JWKSClient
from app.auth.permissions import FORBIDDEN_RESPONSE
from app.config import settings
from app.db.models.models import AuditLog
from app.main import app

REQUIRED_9_FIELDS = (
    "timestamp",
    "tenant_id",
    "trace_id",
    "component",
    "severity",
    "operation",
    "actor",
    "target",
    "outcome",
)

SECRET_VALUES = (
    "super-secret-password",
    "ghp_1234567890abcdef",
    "xoxb-1234567890-abcdef",
    "enc:v1:cipher:blob",
    "Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig",
)


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "t418-3-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    return (
        private_key,
        JWKSClient(
            jwks_url="http://mock-idp/certs",
            ttl_seconds=300.0,
            transport=httpx.MockTransport(
                lambda req: httpx.Response(200, json={"keys": [jwk]}, request=req)
            ),
        ),
    )


def _mint_jwt(
    private_key: rsa.RSAPrivateKey,
    *,
    tenant_id: uuid.UUID,
    role: str,
    sub: str,
    email: str,
) -> str:
    return jwt.encode(
        {
            "sub": sub,
            "email": email,
            "tenant_id": str(tenant_id),
            "aud": settings.OIDC_AUDIENCE,
            "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
            "exp": int(time.time()) + 3600,
            "realm_access": {"roles": [role]},
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "t418-3-key", "alg": "RS256"},
    )


@pytest.mark.asyncio
async def test_role_change_adr_approval_and_denied_entries_have_9_fields_and_zero_secrets(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Role change, ADR approval, and DENIED entries emit 9-field JSON with zero secrets."""
    tenant_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    added_rows: list[AuditLog] = []

    class _FakeDb:
        def add(self, obj: object) -> None:
            if isinstance(obj, AuditLog):
                added_rows.append(obj)

        async def flush(self) -> None:
            return None

    fake_db = _FakeDb()

    events = [
        {
            "operation": "user.role_updated",
            "entity_type": "user",
            "entity_id": str(uuid.uuid4()),
            "outcome": "ALLOWED",
            "component": "users",
            "severity": "INFO",
            "actor_email": "admin@manta.local",
            "payload_before": {"role": "DEVELOPER", "password": SECRET_VALUES[0]},
            "payload_after": {"role": "QA_ENGINEER", "api_token": SECRET_VALUES[1]},
        },
        {
            "operation": "adr.approved",
            "entity_type": "anonymized_adr",
            "entity_id": str(uuid.uuid4()),
            "outcome": "ALLOWED",
            "component": "adr",
            "severity": "INFO",
            "actor_email": "architect@manta.local",
            "payload_before": {"status": "pending_review", "slack": SECRET_VALUES[2]},
            "payload_after": {"status": "approved", "cipher": SECRET_VALUES[3]},
        },
        {
            "operation": "audit_log.view",
            "entity_type": "audit_log",
            "entity_id": str(tenant_id),
            "outcome": "DENIED",
            "component": "auth",
            "severity": "WARNING",
            "actor_email": "dev@manta.local",
            "payload_before": None,
            "payload_after": {"authorization": SECRET_VALUES[4], "reason": "insufficient_role"},
        },
    ]

    with caplog.at_level(logging.INFO, logger="manta.security.audit"):
        for ev in events:
            await record_audit_event(
                tenant_id=tenant_id,
                operation=ev["operation"],
                entity_type=ev["entity_type"],
                entity_id=ev["entity_id"],
                outcome=ev["outcome"],
                component=ev["component"],
                severity=ev["severity"],
                actor_id=actor_id,
                actor_sub=f"sub-{ev['actor_email']}",
                actor_email=ev["actor_email"],
                payload_before=ev["payload_before"],
                payload_after=ev["payload_after"],
                db=fake_db,  # type: ignore[arg-type]
            )

    assert len(added_rows) == 3
    audit_records = [r for r in caplog.records if r.name == "manta.security.audit"]
    assert len(audit_records) == 3

    for rec, row, ev in zip(audit_records, added_rows, events, strict=True):
        parsed = json.loads(rec.message)
        for field in REQUIRED_9_FIELDS:
            assert field in parsed and parsed[field], f"Missing required field {field}"
        assert parsed["operation"] == ev["operation"]
        assert parsed["outcome"] == ev["outcome"]
        assert parsed["tenant_id"] == str(tenant_id)

        # Zero secrets in structured JSON log or persisted AuditLog row
        serialized_row = json.dumps(
            {
                "before": row.payload_before,
                "after": row.payload_after,
            }
        )
        for secret in SECRET_VALUES:
            assert secret not in rec.message
            assert secret not in serialized_row


@pytest.mark.asyncio
async def test_developer_receives_403_on_audit_log_and_emits_denied_audit(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """GET /api/v1/audit-log returns HTTP 403 for DEVELOPER and emits a DENIED audit log."""
    priv_key, jwks_client = _setup_mock_jwks()
    orig_jwks = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = jwks_client

    tenant_id = uuid.uuid4()
    dev_tok = _mint_jwt(
        priv_key,
        tenant_id=tenant_id,
        role="DEVELOPER",
        sub="dev-audit-sub",
        email="dev@manta.local",
    )

    try:
        with caplog.at_level(logging.INFO, logger="manta.security.audit"):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                resp = await ac.get(
                    "/api/v1/audit-log",
                    headers={"Authorization": f"Bearer {dev_tok}"},
                )
        assert resp.status_code == 403
        assert resp.json() == FORBIDDEN_RESPONSE

        denied_logs = [
            json.loads(r.message) for r in caplog.records if r.name == "manta.security.audit"
        ]
        assert any(entry.get("outcome") == "DENIED" for entry in denied_logs), (
            f"Expected DENIED structured audit log, got: {denied_logs}"
        )
        denied_entry = next(e for e in denied_logs if e.get("outcome") == "DENIED")
        for field in REQUIRED_9_FIELDS:
            assert field in denied_entry and denied_entry[field]
    finally:
        app.state.jwks_client = orig_jwks


@pytest.mark.asyncio
async def test_tenant_admin_queries_audit_log_with_filters_200() -> None:
    """TENANT_ADMIN receives HTTP 200 on /api/v1/audit-log with operation/outcome/actor filters."""
    priv_key, jwks_client = _setup_mock_jwks()
    orig_jwks = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = jwks_client

    tenant_id = uuid.uuid4()
    admin_tok = _mint_jwt(
        priv_key,
        tenant_id=tenant_id,
        role="TENANT_ADMIN",
        sub="admin-audit-sub",
        email="admin@manta.local",
    )

    entity_id = str(uuid.uuid4())
    sample_item = AuditLogEntryResponse(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        actor_id=uuid.uuid4(),
        actor_email="arch@manta.local",
        actor="arch@manta.local",
        operation="adr.approved",
        action="adr.approved",
        entity_type="anonymized_adr",
        entity_id=entity_id,
        target=f"anonymized_adr:{entity_id}",
        outcome="ALLOWED",
        component="adr",
        severity="INFO",
        trace_id="trace-1",
        ip_address="127.0.0.1",
        payload_before={"status": "pending_review"},
        payload_after={"status": "approved"},
        occurred_at=datetime.now(timezone.utc),
    )

    @asynccontextmanager
    async def _fake_db(_tid: uuid.UUID):
        yield mock.AsyncMock()

    captured_filters: dict[str, object] = {}

    async def _fake_query(_db, **kwargs):  # noqa: ANN003
        captured_filters.update(kwargs)
        return [sample_item], 1

    try:
        with (
            mock.patch("app.audit.router.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.audit.router.query_audit_logs", side_effect=_fake_query),
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                resp = await ac.get(
                    "/api/v1/audit-log",
                    params={
                        "operation": "adr.approved",
                        "outcome": "ALLOWED",
                        "actor": "arch@manta.local",
                    },
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["total"] == 1
        assert body["items"][0]["operation"] == "adr.approved"
        assert body["items"][0]["outcome"] == "ALLOWED"
        assert captured_filters["operation"] == "adr.approved"
        assert captured_filters["outcome"] == "ALLOWED"
        assert captured_filters["actor"] == "arch@manta.local"
    finally:
        app.state.jwks_client = orig_jwks
