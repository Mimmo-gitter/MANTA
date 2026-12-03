"""TASK-304-4 (SCRUM-504 / SCRUM-534): /dashboard-state contract, stream last_seq, RLS & ABAC tests."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import os
import re
import time
from typing import Any
import unittest.mock as mock
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy import delete, pool, text
from sqlalchemy.ext.asyncio import create_async_engine

from app.auth.jwks import JWKSClient
from app.auth.permissions import FORBIDDEN_RESPONSE
from app.config import settings
from app.db.models.models import Project, ProjectMember, Risk, User, UserRole
from app.db.session import async_engine, get_tenant_db_context
from app.deployments.schemas import DeploymentSignalSource
from app.dora.schemas import DoraAggregates, DoraMetricsResponse
from app.main import app
from app.projects import dashboard_state
from app.projects.dashboard_state import (
    ACTIVE_RISK_STATUSES,
    DASHBOARD_DORA_TIMEFRAME_DAYS,
    EMPTY_STREAM_LAST_SEQ,
    MAX_ACTIVE_RISKS,
    DashboardRisk,
    DashboardStateResponse,
)
from app.webhooks.enqueue import set_redis


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, Any]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


class _FakeStreamRedis:
    def __init__(self, entries: list | None = None, error: Exception | None = None) -> None:
        self.entries = entries if entries is not None else []
        self.error = error
        self.requested_keys: list[str] = []

    async def xrevrange(self, key: str, count: int | None = None) -> list:
        self.requested_keys.append(key)
        if self.error is not None:
            raise self.error
        return self.entries


def _make_jwt(
    private_key: rsa.RSAPrivateKey,
    *,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    role: str,
    email: str | None = None,
) -> str:
    payload: dict[str, Any] = {
        "sub": str(user_id),
        "name": f"User {role}",
        "email": email or f"{user_id.hex[:8]}@manta.local",
        "preferred_username": f"user_{user_id.hex[:8]}",
        "tenant_id": str(tenant_id),
        "aud": settings.OIDC_AUDIENCE,
        "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
        "exp": int(time.time()) + 3600,
        "realm_access": {"roles": [role]},
    }
    return jwt.encode(
        payload,
        private_key,
        algorithm="RS256",
        headers={"kid": "dash-state-key", "alg": "RS256"},
    )


@pytest.fixture
def jwks_auth():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "dash-state-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    client = JWKSClient(
        jwks_url="http://mock-idp/certs",
        ttl_seconds=300.0,
        transport=httpx.MockTransport(_MockJWKSServer(jwk).handle_request),
    )
    orig = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = client
    yield private_key
    app.state.jwks_client = orig


def _make_dora(project_id: uuid.UUID) -> DoraMetricsResponse:
    return DoraMetricsResponse(
        project_id=project_id,
        window=f"{DASHBOARD_DORA_TIMEFRAME_DAYS}d",
        authoritative_deployment_signal=DeploymentSignalSource.GITHUB_DEPLOYMENTS_API,
        aggregates=DoraAggregates(
            lead_time_hours=12.5,
            deployment_frequency_per_day=1.5,
            change_failure_rate_pct=5.0,
            mttr_hours=0.75,
        ),
        notes=[],
        trend=[],
    )


class _FakeRiskSession:
    """AsyncSession stub capturing SQL statement and returning fake Risk ORM rows."""

    def __init__(self, rows: list[Risk]) -> None:
        self._rows = rows
        self.executed_statement: Any = None

    async def execute(self, statement: Any) -> Any:
        self.executed_statement = statement

        class _ScalarResult:
            def __init__(self, items: list[Risk]) -> None:
                self._items = items

            def scalars(self) -> "_ScalarResult":
                return self

            def all(self) -> list[Risk]:
                return self._items

        return _ScalarResult(self._rows)


# ------------------------------------------------------------------------------
# Scenario 1 & 2: /dashboard-state schema contract, active_risks & stream last_seq
# ------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_dashboard_state_http_schema_contract_and_active_risks_filtering(
    jwks_auth: rsa.RSAPrivateKey,
) -> None:
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    user_id = uuid.uuid4()
    token = _make_jwt(jwks_auth, tenant_id=tenant_id, user_id=user_id, role="DEVELOPER")

    risk_open = Risk(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        type="STALE_PR",
        severity="HIGH",
        status="OPEN",
        subject_type="pull_request",
        subject_id="pr-42",
        created_at=datetime(2026, 12, 2, 10, 0, tzinfo=timezone.utc),
    )
    risk_ack = Risk(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        type="INCIDENT_SPIKE",
        severity="CRITICAL",
        status="ACKNOWLEDGED",
        subject_type="deployment",
        subject_id="dep-7",
        created_at=datetime(2026, 12, 2, 9, 0, tzinfo=timezone.utc),
    )
    fake_risk_session = _FakeRiskSession([risk_open, risk_ack])
    fake_redis = _FakeStreamRedis(entries=[(b"1733136000000-2", {b"event": b"risk"})])

    @asynccontextmanager
    async def _fake_tenant_ctx(tid: uuid.UUID):
        assert tid == tenant_id
        yield fake_risk_session

    set_redis(fake_redis)
    try:
        with (
            mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
            mock.patch.object(dashboard_state, "get_tenant_db_context", _fake_tenant_ctx),
            mock.patch.object(dashboard_state, "project_exists", mock.AsyncMock(return_value=True)),
            mock.patch.object(
                dashboard_state,
                "get_project_dora_metrics",
                mock.AsyncMock(return_value=_make_dora(project_id)),
            ),
        ):
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                resp = await client.get(
                    f"/api/v1/projects/{project_id}/dashboard-state",
                    headers={"Authorization": f"Bearer {token}"},
                )
    finally:
        set_redis(None)

    assert resp.status_code == 200, resp.text
    body = resp.json()

    # Validate full Pydantic schema contract
    parsed = DashboardStateResponse.model_validate(body)
    assert parsed.project_id == project_id
    assert parsed.last_seq == "1733136000000-2"
    assert parsed.dora.window == "30d"
    assert parsed.dora.aggregates.lead_time_hours == 12.5
    assert [r.id for r in parsed.active_risks] == [risk_open.id, risk_ack.id]
    assert [r.status for r in parsed.active_risks] == ["OPEN", "ACKNOWLEDGED"]
    assert fake_redis.requested_keys == [f"tenant_stream:{tenant_id}"]

    # Verify SQL query enforces tenant_id, project_id, active statuses, and MAX_ACTIVE_RISKS
    compiled_sql = str(fake_risk_session.executed_statement)
    assert "risks.tenant_id" in compiled_sql
    assert "risks.project_id" in compiled_sql
    assert "risks.status IN" in compiled_sql
    assert fake_risk_session.executed_statement._limit_clause.value == MAX_ACTIVE_RISKS
    assert ACTIVE_RISK_STATUSES == ("OPEN", "ACKNOWLEDGED")


@pytest.mark.asyncio
async def test_dashboard_state_empty_stream_and_redis_outage_503(
    jwks_auth: rsa.RSAPrivateKey,
) -> None:
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    token = _make_jwt(jwks_auth, tenant_id=tenant_id, user_id=uuid.uuid4(), role="TENANT_ADMIN")

    @asynccontextmanager
    async def _fake_tenant_ctx(_tid: uuid.UUID):
        yield _FakeRiskSession([])

    # 1. Empty stream -> last_seq == "0-0"
    set_redis(_FakeStreamRedis(entries=[]))
    try:
        with (
            mock.patch.object(dashboard_state, "get_tenant_db_context", _fake_tenant_ctx),
            mock.patch.object(dashboard_state, "project_exists", mock.AsyncMock(return_value=True)),
            mock.patch.object(
                dashboard_state,
                "get_project_dora_metrics",
                mock.AsyncMock(return_value=_make_dora(project_id)),
            ),
        ):
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                r_empty = await client.get(
                    f"/api/v1/projects/{project_id}/dashboard-state",
                    headers={"Authorization": f"Bearer {token}"},
                )
        assert r_empty.status_code == 200
        assert r_empty.json()["last_seq"] == EMPTY_STREAM_LAST_SEQ

        # 2. Redis unreachable -> HTTP 503
        set_redis(_FakeStreamRedis(error=RedisConnectionError("valkey unreachable")))
        with (
            mock.patch.object(dashboard_state, "get_tenant_db_context", _fake_tenant_ctx),
            mock.patch.object(dashboard_state, "project_exists", mock.AsyncMock(return_value=True)),
        ):
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                r_down = await client.get(
                    f"/api/v1/projects/{project_id}/dashboard-state",
                    headers={"Authorization": f"Bearer {token}"},
                )
        assert r_down.status_code == 503
        assert r_down.json()["detail"] == "Event stream unavailable"
    finally:
        set_redis(None)


# ------------------------------------------------------------------------------
# Scenario 3 & 4: Cross-tenant 0-row / 404 isolation & project_members ABAC 403
# ------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cross_tenant_dashboard_state_returns_0_rows_404_for_tenant_admin(
    jwks_auth: rsa.RSAPrivateKey,
) -> None:
    tenant_b = uuid.uuid4()
    tenant_a_project_id = uuid.uuid4()
    tenant_b_admin = uuid.uuid4()
    token_b = _make_jwt(jwks_auth, tenant_id=tenant_b, user_id=tenant_b_admin, role="TENANT_ADMIN")

    observed_tenant_contexts: list[uuid.UUID] = []

    @asynccontextmanager
    async def _fake_tenant_ctx(tid: uuid.UUID):
        observed_tenant_contexts.append(tid)
        yield _FakeRiskSession([])

    dora_spy = mock.AsyncMock()
    risks_spy = mock.AsyncMock()
    stream_spy = mock.AsyncMock()

    with (
        mock.patch.object(dashboard_state, "get_tenant_db_context", _fake_tenant_ctx),
        mock.patch.object(dashboard_state, "project_exists", mock.AsyncMock(return_value=False)),
        mock.patch.object(dashboard_state, "get_project_dora_metrics", dora_spy),
        mock.patch.object(dashboard_state, "list_active_risks", risks_spy),
        mock.patch.object(dashboard_state, "get_stream_last_seq", stream_spy),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            resp = await client.get(
                f"/api/v1/projects/{tenant_a_project_id}/dashboard-state",
                headers={"Authorization": f"Bearer {token_b}"},
            )

    assert resp.status_code == 404
    assert resp.json()["detail"] == "Project not found"
    assert observed_tenant_contexts == [tenant_b]
    dora_spy.assert_not_awaited()
    risks_spy.assert_not_awaited()
    stream_spy.assert_not_awaited()


@pytest.mark.asyncio
async def test_unassigned_user_403_even_for_nonexistent_project_and_tenant_wide_roles_200(
    jwks_auth: rsa.RSAPrivateKey,
) -> None:
    tenant_id = uuid.uuid4()
    missing_project_id = uuid.uuid4()
    dev_token = _make_jwt(jwks_auth, tenant_id=tenant_id, user_id=uuid.uuid4(), role="DEVELOPER")

    service_spy = mock.AsyncMock()
    with (
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=False)),
        mock.patch("app.projects.router.get_dashboard_state_response", service_spy),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            r_dev = await client.get(
                f"/api/v1/projects/{missing_project_id}/dashboard-state",
                headers={"Authorization": f"Bearer {dev_token}"},
            )
    assert r_dev.status_code == 403
    assert r_dev.json() == FORBIDDEN_RESPONSE
    service_spy.assert_not_awaited()

    # Tenant-wide roles bypass project_members lookup and reach dashboard-state
    membership_spy = mock.AsyncMock(return_value=False)
    for role in ("TENANT_ADMIN", "DELIVERY_DIRECTOR", "TOP_MANAGEMENT"):
        role_token = _make_jwt(jwks_auth, tenant_id=tenant_id, user_id=uuid.uuid4(), role=role)
        expected = DashboardStateResponse(
            project_id=missing_project_id,
            generated_at=datetime(2026, 12, 3, 12, 0, tzinfo=timezone.utc),
            dora=_make_dora(missing_project_id),
            active_risks=[
                DashboardRisk(
                    id=uuid.uuid4(),
                    type="STALE_PR",
                    severity="MEDIUM",
                    status="OPEN",
                    subject_type="pull_request",
                    subject_id="pr-1",
                    created_at=datetime(2026, 12, 3, 11, 0, tzinfo=timezone.utc),
                )
            ],
            last_seq="1733227200000-0",
        )
        with (
            mock.patch("app.projects.access.is_project_member", membership_spy),
            mock.patch(
                "app.projects.router.get_dashboard_state_response",
                mock.AsyncMock(return_value=expected),
            ),
        ):
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                r_role = await client.get(
                    f"/api/v1/projects/{missing_project_id}/dashboard-state",
                    headers={"Authorization": f"Bearer {role_token}"},
                )
        assert r_role.status_code == 200, f"{role} got {r_role.status_code}"
        assert r_role.json()["last_seq"] == "1733227200000-0"

    membership_spy.assert_not_awaited()


# ------------------------------------------------------------------------------
# Live PostgreSQL RLS & project_members ABAC integration (runs when DB reachable)
# ------------------------------------------------------------------------------


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


@pytest.mark.asyncio
async def test_live_pg_dashboard_state_rls_and_project_members_abac(
    jwks_auth: rsa.RSAPrivateKey,
) -> None:
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    admin_a = uuid.uuid4()
    admin_b = uuid.uuid4()
    dev_member = uuid.uuid4()
    dev_unassigned = uuid.uuid4()
    project_a = uuid.uuid4()
    risk_open_id = uuid.uuid4()
    risk_resolved_id = uuid.uuid4()

    try:
        async with get_tenant_db_context(tenant_a) as probe:
            await probe.execute(text("SELECT 1"))
    except Exception as exc:
        pytest.skip(f"Live PostgreSQL database is not reachable on host: {exc}")

    set_redis(_FakeStreamRedis(entries=[(b"1733227200000-9", {b"type": b"risk"})]))
    try:
        async with get_tenant_db_context(tenant_a) as db:
            await db.execute(
                text(
                    """
                    SELECT user_id FROM provision_tenant(
                        p_name => :name,
                        p_slug => :slug,
                        p_admin_email => :email,
                        p_admin_name => :admin_name,
                        p_google_sub => :google_sub,
                        p_tenant_id => :tenant_id,
                        p_user_id => :user_id
                    )
                    """
                ),
                {
                    "name": f"Dash State Tenant A {tenant_a.hex[:6]}",
                    "slug": f"dash-a-{tenant_a.hex[:6]}",
                    "email": f"admin-a-{tenant_a.hex[:6]}@manta.local",
                    "admin_name": "Admin A",
                    "google_sub": str(admin_a),
                    "tenant_id": tenant_a,
                    "user_id": admin_a,
                },
            )
            db.add_all(
                [
                    User(
                        id=dev_member,
                        tenant_id=tenant_a,
                        email=f"member-{tenant_a.hex[:6]}@manta.local",
                        full_name="Assigned Dev",
                        google_sub=str(dev_member),
                        role="DEVELOPER",
                    ),
                    User(
                        id=dev_unassigned,
                        tenant_id=tenant_a,
                        email=f"outsider-{tenant_a.hex[:6]}@manta.local",
                        full_name="Unassigned Dev",
                        google_sub=str(dev_unassigned),
                        role="DEVELOPER",
                    ),
                ]
            )
            await db.flush()
            db.add_all(
                [
                    UserRole(tenant_id=tenant_a, user_id=dev_member, role_id="DEVELOPER"),
                    UserRole(tenant_id=tenant_a, user_id=dev_unassigned, role_id="DEVELOPER"),
                    Project(
                        id=project_a,
                        tenant_id=tenant_a,
                        created_by=admin_a,
                        name="Live Dashboard Project",
                        slug=f"live-dash-{tenant_a.hex[:6]}",
                    ),
                ]
            )
            await db.flush()
            db.add_all(
                [
                    ProjectMember(
                        tenant_id=tenant_a,
                        project_id=project_a,
                        user_id=dev_member,
                        project_role="contributor",
                    ),
                    Risk(
                        id=risk_open_id,
                        tenant_id=tenant_a,
                        project_id=project_a,
                        type="STALE_PR",
                        severity="HIGH",
                        status="OPEN",
                        subject_type="pull_request",
                        subject_id="pr-101",
                    ),
                    Risk(
                        id=risk_resolved_id,
                        tenant_id=tenant_a,
                        project_id=project_a,
                        type="STALE_PR",
                        severity="LOW",
                        status="RESOLVED",
                        subject_type="pull_request",
                        subject_id="pr-100",
                    ),
                ]
            )
            await db.flush()

        async with get_tenant_db_context(tenant_b) as db:
            await db.execute(
                text(
                    """
                    SELECT user_id FROM provision_tenant(
                        p_name => :name,
                        p_slug => :slug,
                        p_admin_email => :email,
                        p_admin_name => :admin_name,
                        p_google_sub => :google_sub,
                        p_tenant_id => :tenant_id,
                        p_user_id => :user_id
                    )
                    """
                ),
                {
                    "name": f"Dash State Tenant B {tenant_b.hex[:6]}",
                    "slug": f"dash-b-{tenant_b.hex[:6]}",
                    "email": f"admin-b-{tenant_b.hex[:6]}@manta.local",
                    "admin_name": "Admin B",
                    "google_sub": str(admin_b),
                    "tenant_id": tenant_b,
                    "user_id": admin_b,
                },
            )

        member_token = _make_jwt(
            jwks_auth, tenant_id=tenant_a, user_id=dev_member, role="DEVELOPER"
        )
        unassigned_token = _make_jwt(
            jwks_auth, tenant_id=tenant_a, user_id=dev_unassigned, role="DEVELOPER"
        )
        tenant_b_admin_token = _make_jwt(
            jwks_auth, tenant_id=tenant_b, user_id=admin_b, role="TENANT_ADMIN"
        )

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # 1. Assigned project member -> 200 with OPEN risk only & stream last_seq
            r_ok = await client.get(
                f"/api/v1/projects/{project_a}/dashboard-state",
                headers={"Authorization": f"Bearer {member_token}"},
            )
            assert r_ok.status_code == 200, r_ok.text
            body = r_ok.json()
            assert body["project_id"] == str(project_a)
            assert body["last_seq"] == "1733227200000-9"
            assert [r["id"] for r in body["active_risks"]] == [str(risk_open_id)]

            # 2. Unassigned user in same tenant -> HTTP 403 ABAC rejection
            r_403 = await client.get(
                f"/api/v1/projects/{project_a}/dashboard-state",
                headers={"Authorization": f"Bearer {unassigned_token}"},
            )
            assert r_403.status_code == 403

            # 3. Cross-tenant TENANT_ADMIN -> 0 rows under RLS -> HTTP 404
            r_404 = await client.get(
                f"/api/v1/projects/{project_a}/dashboard-state",
                headers={"Authorization": f"Bearer {tenant_b_admin_token}"},
            )
            assert r_404.status_code == 404
    finally:
        set_redis(None)
        await async_engine.dispose()
        admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
        try:
            async with admin_engine.begin() as conn:
                for tid in (tenant_a, tenant_b):
                    await conn.execute(delete(Risk).where(Risk.tenant_id == tid))
                    await conn.execute(delete(ProjectMember).where(ProjectMember.tenant_id == tid))
                    await conn.execute(delete(Project).where(Project.tenant_id == tid))
                    await conn.execute(
                        text("DELETE FROM user_roles WHERE tenant_id = :tid"), {"tid": tid}
                    )
                    await conn.execute(
                        text("DELETE FROM users WHERE tenant_id = :tid"), {"tid": tid}
                    )
                    await conn.execute(text("DELETE FROM tenants WHERE id = :tid"), {"tid": tid})
        finally:
            await admin_engine.dispose()
