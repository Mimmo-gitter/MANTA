"""SCRUM-659 (TASK-418-1): Structured Security Audit Logging Pipeline & GET /api/v1/audit-log."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import logging
import os
import re
import time
from typing import Any
from unittest import mock
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy import delete, pool, text
from sqlalchemy.ext.asyncio import create_async_engine

from app.audit.service import emit_security_audit_log, scrub_secrets
from app.auth.jwks import JWKSClient
from app.auth.permissions import FORBIDDEN_RESPONSE
from app.config import settings
from app.db.models.models import ADRSource, AnonymizedADR, AuditLog, Contributor, Tenant, User
from app.db.session import get_tenant_db_context
from app.main import app


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


async def _provision_tenant(
    session, *, tenant_id: uuid.UUID, user_id: uuid.UUID, email: str, sub: str
) -> None:
    suffix = tenant_id.hex[:8]
    await session.execute(
        text(
            """
            SELECT user_id FROM provision_tenant(
                p_name => :name,
                p_slug => :slug,
                p_admin_email => :email,
                p_admin_name => :admin_name,
                p_google_sub => :google_sub,
                p_tenant_id => :tenant_id,
                p_user_id => :user_id,
                p_ai_processing_mode => :ai_processing_mode
            )
            """
        ),
        {
            "name": f"Audit Test Tenant {suffix}",
            "slug": f"audit-tenant-{suffix}",
            "email": email,
            "admin_name": "Audit Admin",
            "google_sub": sub,
            "tenant_id": tenant_id,
            "user_id": user_id,
            "ai_processing_mode": "local_only",
        },
    )


async def _cleanup_tenant(tenant_id: uuid.UUID) -> None:
    engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
    try:
        async with engine.begin() as conn:
            await conn.execute(delete(AuditLog).where(AuditLog.tenant_id == tenant_id))
            await conn.execute(delete(ADRSource).where(ADRSource.tenant_id == tenant_id))
            await conn.execute(delete(AnonymizedADR).where(AnonymizedADR.tenant_id == tenant_id))
            await conn.execute(delete(Contributor).where(Contributor.tenant_id == tenant_id))
            await conn.execute(delete(User).where(User.tenant_id == tenant_id))
            await conn.execute(delete(Tenant).where(Tenant.id == tenant_id))
    finally:
        await engine.dispose()


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, Any]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


@pytest.fixture
def auth_ctx():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "s659-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    client = JWKSClient(
        jwks_url="http://mock-idp/certs",
        ttl_seconds=300.0,
        transport=httpx.MockTransport(_MockJWKSServer(jwk).handle_request),
    )
    orig = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = client
    try:
        yield private_key
    finally:
        app.state.jwks_client = orig


def _make_jwt(
    private_key: rsa.RSAPrivateKey,
    *,
    tenant_id: uuid.UUID,
    role: str,
    sub: str,
    email: str,
) -> str:
    claims = {
        "sub": sub,
        "email": email,
        "tenant_id": str(tenant_id),
        "aud": settings.OIDC_AUDIENCE,
        "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
        "exp": int(time.time()) + 3600,
        "realm_access": {"roles": [role]},
    }
    return jwt.encode(claims, private_key, algorithm="RS256", headers={"kid": "s659-key"})


def test_secret_scrubbing_and_9_field_structured_json_logger(caplog):
    raw = {
        "password": "super-secret-password",
        "nested": {
            "api_token": "secret-val",
            "gh_pat": "ghp_1234567890abcdef",
            "slack": "xoxb-1234567890-abcdef",
            "cipher": "enc:v1:abc:def",
            "header": "Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig",
        },
        "safe": "hello",
    }
    cleaned = scrub_secrets(raw)
    assert cleaned["password"] == "[REDACTED]"
    assert cleaned["nested"]["api_token"] == "[REDACTED]"
    assert cleaned["nested"]["gh_pat"] == "[REDACTED]"
    assert cleaned["nested"]["slack"] == "[REDACTED]"
    assert cleaned["nested"]["cipher"] == "[REDACTED]"
    assert cleaned["nested"]["header"] == "[REDACTED]"
    assert cleaned["safe"] == "hello"

    with caplog.at_level(logging.INFO, logger="manta.security.audit"):
        emit_security_audit_log(
            tenant_id="11111111-1111-1111-1111-111111111111",
            operation="tenant.settings.updated",
            actor="admin@manta.local",
            target="tenant:11111111-1111-1111-1111-111111111111",
            outcome="ALLOWED",
            component="tenants",
            severity="INFO",
            trace_id="trace-xyz-123",
            details={"token": "ghp_secret999999"},
        )

    assert caplog.records
    parsed = json.loads(caplog.records[-1].message)
    for required_field in (
        "timestamp",
        "tenant_id",
        "trace_id",
        "component",
        "severity",
        "operation",
        "actor",
        "target",
        "outcome",
    ):
        assert required_field in parsed
    assert parsed["details"]["token"] == "[REDACTED]"
    assert "ghp_secret999999" not in caplog.records[-1].message


@pytest.mark.asyncio
async def test_security_hooks_and_audit_log_api_filters_and_rbac(auth_ctx, caplog):
    tenant_id = uuid.uuid4()
    admin_id = uuid.uuid4()
    dev_id = uuid.uuid4()
    adr_id = uuid.uuid4()
    proj_id = uuid.uuid4()

    admin_email = f"admin-{tenant_id.hex[:6]}@audit.local"
    admin_sub = f"sub-admin-{tenant_id.hex[:6]}"
    dev_email = f"dev-{tenant_id.hex[:6]}@audit.local"
    dev_sub = f"sub-dev-{tenant_id.hex[:6]}"

    async with get_tenant_db_context(tenant_id) as db:
        await _provision_tenant(
            db,
            tenant_id=tenant_id,
            user_id=admin_id,
            email=admin_email,
            sub=admin_sub,
        )
        db.add(
            User(
                id=dev_id,
                tenant_id=tenant_id,
                email=dev_email,
                full_name="Audit Dev",
                google_sub=dev_sub,
                role="DEVELOPER",
                is_active=True,
            )
        )
        await db.flush()
        db.add(
            AnonymizedADR(
                id=adr_id,
                tenant_id=tenant_id,
                project_id=proj_id,
                title="Use Event Sourcing",
                decision_summary="Generalized decision",
                architecture_pattern="event-driven",
                visibility="TENANT_PRIVATE",
                status="pending_review",
                sanitization_verified=True,
            )
        )
        db.add(
            Contributor(
                pseudonym_id="pseudo-audit-1",
                tenant_id=tenant_id,
                provider="github",
                external_actor_id="555",
                raw_name="Secret Name",
                raw_email="secret@audit.local",
                raw_handle="audithandle",
                salt_secret="enc:v1:salt",
                is_erased=False,
            )
        )
        await db.flush()

    admin_tok = _make_jwt(
        auth_ctx,
        tenant_id=tenant_id,
        role="TENANT_ADMIN",
        sub=f"sub-admin-{tenant_id.hex[:6]}",
        email=f"admin-{tenant_id.hex[:6]}@audit.local",
    )
    dev_tok = _make_jwt(
        auth_ctx,
        tenant_id=tenant_id,
        role="DEVELOPER",
        sub=f"sub-dev-{tenant_id.hex[:6]}",
        email=f"dev-{tenant_id.hex[:6]}@audit.local",
    )

    try:
        with (
            mock.patch(
                "app.auth.members_router.sync_user_realm_role", mock.AsyncMock(return_value=True)
            ),
            mock.patch(
                "app.adr.service.enqueue_adr_embed_job",
                mock.AsyncMock(return_value={"job_id": "j1", "target_dimensions": 384}),
            ),
            caplog.at_level(logging.INFO, logger="manta.security.audit"),
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                # 1. DEVELOPER denied GET /api/v1/audit-log -> 403 AND logged as DENIED
                r_denied = await ac.get(
                    "/api/v1/audit-log",
                    headers={"Authorization": f"Bearer {dev_tok}"},
                )
                assert r_denied.status_code == 403
                assert r_denied.json() == FORBIDDEN_RESPONSE

                # 2. Role change hook -> member.role.changed
                r_role = await ac.patch(
                    f"/api/v1/members/{dev_id}/role",
                    json={"role": "QA_ENGINEER"},
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
                assert r_role.status_code == 200

                # 3. ADR reject hook -> adr.rejected
                r_adr = await ac.post(
                    f"/api/v1/adrs/{adr_id}/reject",
                    json={"rationale": "Needs cleanup"},
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
                assert r_adr.status_code == 200

                # 4. Tenant settings update hook -> tenant.settings.updated
                r_set = await ac.patch(
                    "/api/v1/tenants/settings",
                    json={"retention_days": 180},
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
                assert r_set.status_code == 200

                # 5. GDPR anonymization hook -> compliance.contributor.anonymized
                r_gdpr = await ac.post(
                    "/api/v1/compliance/anonymize-contributor",
                    json={"pseudonym_id": "pseudo-audit-1", "reason": "GDPR Art 17"},
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
                assert r_gdpr.status_code == 200

                # 6. Query GET /api/v1/audit-log (all + filtered)
                r_all = await ac.get(
                    "/api/v1/audit-log",
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
                assert r_all.status_code == 200
                all_ops = {item["operation"] for item in r_all.json()["items"]}
                assert {
                    "rbac.denied",
                    "member.role.changed",
                    "adr.rejected",
                    "tenant.settings.updated",
                    "compliance.contributor.anonymized",
                }.issubset(all_ops)

                r_denied_filter = await ac.get(
                    "/api/v1/audit-log?outcome=DENIED",
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
                assert r_denied_filter.status_code == 200
                assert len(r_denied_filter.json()["items"]) >= 1
                assert all(i["outcome"] == "DENIED" for i in r_denied_filter.json()["items"])

                r_op_filter = await ac.get(
                    "/api/v1/audit-log?operation=member.role.changed",
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
                assert r_op_filter.status_code == 200
                assert len(r_op_filter.json()["items"]) == 1
                role_entry = r_op_filter.json()["items"][0]
                assert role_entry["payload_before"]["role"] == "DEVELOPER"
                assert role_entry["payload_after"]["role"] == "QA_ENGINEER"

                r_actor_filter = await ac.get(
                    f"/api/v1/audit-log?actor=dev-{tenant_id.hex[:6]}",
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
                assert r_actor_filter.status_code == 200
                assert any(i["outcome"] == "DENIED" for i in r_actor_filter.json()["items"])

                now_iso = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
                future_only = await ac.get(
                    "/api/v1/audit-log",
                    params={"from_date": now_iso},
                    headers={"Authorization": f"Bearer {admin_tok}"},
                )
                assert future_only.status_code == 200
                assert future_only.json()["total"] == 0
    finally:
        await _cleanup_tenant(tenant_id)
