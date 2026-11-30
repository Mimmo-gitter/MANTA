"""TASK-304-1 / TASK-304-2: project_members ABAC + GET /projects/{id}/dashboard-state."""

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import time
from typing import Any
import unittest.mock as mock
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest

from app.auth.jwks import JWKSClient
from app.auth.permissions import FORBIDDEN_RESPONSE, Permission, get_permission_matrix
from app.auth.schemas import TokenClaims
from app.config import settings
from app.deployments.schemas import DeploymentSignalSource
from app.dora.schemas import DoraAggregates, DoraMetricsResponse
from app.main import app
from app.projects import dashboard_state
from app.projects.access import assert_project_access, has_tenant_wide_access
from app.projects.dashboard_state import DashboardRisk, DashboardStateResponse
from app.webhooks.enqueue import set_redis

TENANT_ID = "11111111-1111-1111-1111-111111111111"
PROJECT_ID = "22222222-2222-2222-2222-222222222222"


# ------------------------------------------------------------------------------
# Helpers
# ------------------------------------------------------------------------------


class MockJWKSServer:
    def __init__(self, jwk: dict[str, Any]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]})


def make_token(private_key: rsa.RSAPrivateKey, role: str, sub: str = "abac_user") -> str:
    payload: dict[str, Any] = {
        "sub": sub,
        "name": f"User {sub}",
        "email": f"{sub}@manta.local",
        "preferred_username": sub,
        "tenant_id": TENANT_ID,
        "aud": settings.OIDC_AUDIENCE,
        "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
        "exp": int(time.time()) + 3600,
        "realm_access": {"roles": [role]},
    }
    return jwt.encode(
        payload,
        private_key,
        algorithm="RS256",
        headers={"kid": "abac-key", "alg": "RS256"},
    )


@pytest.fixture
def auth_fixture():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "abac-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    client = JWKSClient(
        jwks_url="http://mock-idp/certs",
        ttl_seconds=300.0,
        transport=httpx.MockTransport(MockJWKSServer(jwk).handle_request),
    )
    original_client = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = client
    yield {"private_key": private_key}
    app.state.jwks_client = original_client


def find_member_role(permission: Permission) -> str:
    """A role that RBAC allows for `permission` but that has no tenant-wide access."""
    matrix = get_permission_matrix()
    for role_id in matrix.matrix:
        if matrix.is_allowed([role_id], [permission]) and not has_tenant_wide_access({role_id}):
            return role_id
    pytest.skip(f"No project-scoped role is allowed {permission.value}")


def make_user(role: str) -> TokenClaims:
    return TokenClaims(
        sub="abac_user",
        email="abac_user@manta.local",
        tenant_id=TENANT_ID,
        roles=[role],
    )


def make_dora_response() -> DoraMetricsResponse:
    return DoraMetricsResponse(
        project_id=uuid.UUID(PROJECT_ID),
        window="30d",
        authoritative_deployment_signal=DeploymentSignalSource.GITHUB_DEPLOYMENTS_API,
        aggregates=DoraAggregates(
            lead_time_hours=None,
            deployment_frequency_per_day=None,
            change_failure_rate_pct=None,
            mttr_hours=None,
        ),
        notes=[],
        trend=[],
    )


class FakeRedis:
    def __init__(self, entries: list | None = None, error: Exception | None = None) -> None:
        self.entries = entries or []
        self.error = error
        self.requested_keys: list[str] = []

    async def xrevrange(self, key: str, count: int | None = None) -> list:
        self.requested_keys.append(key)
        if self.error is not None:
            raise self.error
        return self.entries


# ------------------------------------------------------------------------------
# TASK-304-1: ABAC helper (unit)
# ------------------------------------------------------------------------------


def test_tenant_admin_and_portfolio_roles_have_tenant_wide_access():
    assert has_tenant_wide_access({"TENANT_ADMIN"}) is True
    assert has_tenant_wide_access({"DELIVERY_DIRECTOR"}) is True
    assert has_tenant_wide_access(set()) is False


@pytest.mark.asyncio
async def test_non_member_gets_403():
    role = find_member_role(Permission.VIEW_PROJECT_DORA)
    with (
        mock.patch(
            "app.projects.access.resolve_caller_roles",
            mock.AsyncMock(return_value={role}),
        ),
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=False)),
    ):
        with pytest.raises(HTTPException) as error:
            await assert_project_access(make_user(role), uuid.UUID(PROJECT_ID))

    assert error.value.status_code == 403
    assert error.value.detail == FORBIDDEN_RESPONSE["detail"]


@pytest.mark.asyncio
async def test_member_is_allowed():
    role = find_member_role(Permission.VIEW_PROJECT_DORA)
    with (
        mock.patch(
            "app.projects.access.resolve_caller_roles",
            mock.AsyncMock(return_value={role}),
        ),
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
    ):
        await assert_project_access(make_user(role), uuid.UUID(PROJECT_ID))


@pytest.mark.asyncio
async def test_tenant_admin_skips_membership_lookup():
    membership_lookup = mock.AsyncMock(return_value=False)
    with (
        mock.patch(
            "app.projects.access.resolve_caller_roles",
            mock.AsyncMock(return_value={"TENANT_ADMIN"}),
        ),
        mock.patch("app.projects.access.is_project_member", membership_lookup),
    ):
        await assert_project_access(make_user("TENANT_ADMIN"), uuid.UUID(PROJECT_ID))

    membership_lookup.assert_not_awaited()


# ------------------------------------------------------------------------------
# TASK-304-1: ABAC on the real routes (HTTP)
# ------------------------------------------------------------------------------

PROTECTED_ROUTES = [
    (f"/api/v1/projects/{PROJECT_ID}/dora-metrics", Permission.VIEW_PROJECT_DORA),
    (f"/api/v1/projects/{PROJECT_ID}/dashboard-state", Permission.VIEW_PROJECT_DORA),
    (
        f"/api/v1/projects/{PROJECT_ID}/sprints/burndown",
        Permission.VIEW_SPRINT_BURNDOWN_WIP,
    ),
    (
        f"/api/v1/projects/{PROJECT_ID}/flow-metrics",
        Permission.VIEW_SPRINT_BURNDOWN_WIP,
    ),
]


@pytest.mark.asyncio
async def test_unassigned_user_gets_403_on_all_project_endpoints(auth_fixture):
    private_key = auth_fixture["private_key"]
    service_spies = {
        "get_project_dora_metrics_service": mock.AsyncMock(),
        "get_dashboard_state_response": mock.AsyncMock(),
        "get_burndown_response": mock.AsyncMock(),
        "get_flow_metrics_response": mock.AsyncMock(),
    }

    with (
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=False)),
        mock.patch.multiple("app.projects.router", **service_spies),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            for url, permission in PROTECTED_ROUTES:
                role = find_member_role(permission)
                token = make_token(private_key, role)
                response = await client.get(url, headers={"Authorization": f"Bearer {token}"})

                assert response.status_code == 403, f"{url} returned {response.status_code}"
                assert response.json() == FORBIDDEN_RESPONSE

    for spy in service_spies.values():
        spy.assert_not_awaited()


@pytest.mark.asyncio
async def test_assigned_user_reaches_flow_and_dashboard_endpoints(auth_fixture):
    private_key = auth_fixture["private_key"]
    dashboard = DashboardStateResponse(
        project_id=uuid.UUID(PROJECT_ID),
        generated_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
        dora=make_dora_response(),
        active_risks=[],
        last_seq="1710000042000-0",
    )

    with (
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
        mock.patch(
            "app.projects.router.get_dashboard_state_response",
            mock.AsyncMock(return_value=dashboard),
        ),
        mock.patch(
            "app.projects.router.get_flow_metrics_response",
            mock.AsyncMock(return_value={"sprint": None, "burndown": [], "wip": []}),
        ),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            dashboard_role = find_member_role(Permission.VIEW_PROJECT_DORA)
            token = make_token(private_key, dashboard_role)
            response = await client.get(
                f"/api/v1/projects/{PROJECT_ID}/dashboard-state",
                headers={"Authorization": f"Bearer {token}"},
            )
            assert response.status_code == 200
            assert response.json()["last_seq"] == "1710000042000-0"

            flow_role = find_member_role(Permission.VIEW_SPRINT_BURNDOWN_WIP)
            token = make_token(private_key, flow_role)
            response = await client.get(
                f"/api/v1/projects/{PROJECT_ID}/flow-metrics",
                headers={"Authorization": f"Bearer {token}"},
            )
            assert response.status_code == 200


@pytest.mark.asyncio
async def test_unauthenticated_dashboard_state_returns_401():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get(f"/api/v1/projects/{PROJECT_ID}/dashboard-state")
    assert response.status_code == 401


def test_dashboard_state_route_declares_valid_permission():
    from app.auth.permissions import get_route_declared_permissions

    matrix = get_permission_matrix()
    for route in app.routes:
        original = getattr(route, "original_router", None)
        candidates = original.routes if original is not None else [route]
        for candidate in candidates:
            if getattr(candidate, "path", "").endswith("/{project_id}/dashboard-state"):
                declared = get_route_declared_permissions(candidate)
                assert declared, "dashboard-state has no declared permission"
                assert declared <= set(matrix.actions_data.keys())
                return
    pytest.fail("dashboard-state route is not registered")


# ------------------------------------------------------------------------------
# TASK-304-2: last_seq and dashboard state assembly
# ------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_last_seq_is_zero_for_empty_stream():
    fake = FakeRedis(entries=[])
    set_redis(fake)
    try:
        last_seq = await dashboard_state.get_stream_last_seq(uuid.UUID(TENANT_ID))
    finally:
        set_redis(None)

    assert last_seq == "0-0"
    assert fake.requested_keys == [f"tenant_stream:{TENANT_ID}"]


@pytest.mark.asyncio
async def test_last_seq_returns_newest_entry_id_for_bytes_and_text():
    for raw_id in (b"1710000042000-3", "1710000042000-3"):
        set_redis(FakeRedis(entries=[(raw_id, {b"event_type": b"deployment"})]))
        try:
            last_seq = await dashboard_state.get_stream_last_seq(uuid.UUID(TENANT_ID))
        finally:
            set_redis(None)
        assert last_seq == "1710000042000-3"


@pytest.mark.asyncio
async def test_last_seq_returns_503_when_stream_is_unreachable():
    set_redis(FakeRedis(error=ConnectionError("redis down")))
    try:
        with pytest.raises(HTTPException) as error:
            await dashboard_state.get_stream_last_seq(uuid.UUID(TENANT_ID))
    finally:
        set_redis(None)

    assert error.value.status_code == 503


@asynccontextmanager
async def fake_tenant_db(_tenant_id):
    yield mock.AsyncMock()


@pytest.mark.asyncio
async def test_dashboard_state_reads_last_seq_before_database_snapshot():
    call_order: list[str] = []

    async def fake_last_seq(_tenant_id):
        call_order.append("last_seq")
        return "1710000042000-0"

    async def fake_dora(*_args, **_kwargs):
        call_order.append("dora")
        return make_dora_response()

    async def fake_risks(_tenant_id, _project_id):
        call_order.append("risks")
        return [
            DashboardRisk(
                id=uuid.uuid4(),
                type="SCOPE_CREEP",
                severity="HIGH",
                status="OPEN",
                subject_type="sprint",
                subject_id="s-1",
                created_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
            )
        ]

    with (
        mock.patch.object(dashboard_state, "get_tenant_db_context", fake_tenant_db),
        mock.patch.object(dashboard_state, "project_exists", mock.AsyncMock(return_value=True)),
        mock.patch.object(dashboard_state, "get_stream_last_seq", fake_last_seq),
        mock.patch.object(dashboard_state, "get_project_dora_metrics", fake_dora),
        mock.patch.object(dashboard_state, "list_active_risks", fake_risks),
    ):
        state = await dashboard_state.get_dashboard_state_response(
            uuid.UUID(TENANT_ID), uuid.UUID(PROJECT_ID)
        )

    assert call_order[0] == "last_seq"
    assert state.last_seq == "1710000042000-0"
    assert len(state.active_risks) == 1
    assert state.active_risks[0].severity == "HIGH"
    assert state.dora.window == "30d"


@pytest.mark.asyncio
async def test_dashboard_state_returns_404_for_unknown_project():
    with (
        mock.patch.object(dashboard_state, "get_tenant_db_context", fake_tenant_db),
        mock.patch.object(dashboard_state, "project_exists", mock.AsyncMock(return_value=False)),
    ):
        with pytest.raises(HTTPException) as error:
            await dashboard_state.get_dashboard_state_response(
                uuid.UUID(TENANT_ID), uuid.UUID(PROJECT_ID)
            )

    assert error.value.status_code == 404
