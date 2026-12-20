"""Focused unit tests for backend API contract fixes (audit items 4.5, 4.6, 4.7)."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any
from unittest import mock
import uuid

from httpx import ASGITransport, AsyncClient
import pytest

from app.auth import middleware as auth_middleware
from app.auth.permissions import Role
from app.auth.schemas import TokenClaims
from app.main import app
from app.notifications.service import ALLOWED_ROLES, InvitationError, create_invitation
from app.projects import router as projects_router
from app.scope_creep import service as scope_service

TENANT_ID = uuid.UUID("11111111-1111-1111-1111-111111111111")
OTHER_TENANT_ID = uuid.UUID("99999999-9999-9999-9999-999999999999")
PROJECT_ID = uuid.UUID("22222222-2222-2222-2222-222222222222")
USER_ID = uuid.UUID("33333333-3333-3333-3333-333333333333")


@pytest.fixture(autouse=True)
def _clear_overrides():
    orig_jwks = getattr(app.state, "jwks_client", None)
    yield
    app.dependency_overrides.clear()
    app.state.jwks_client = orig_jwks


# ------------------------------------------------------------------------------
# 4.5: Scope Alerts pagination (limit / offset)
# ------------------------------------------------------------------------------


def _setup_scope_auth(monkeypatch: pytest.MonkeyPatch) -> None:
    class _FakeJwksClient:
        async def get_signing_key(self, _kid: str) -> str:
            return "fake-key"

    async def _fake_user() -> TokenClaims:
        return TokenClaims(
            sub=str(USER_ID),
            email="pm@acme.test",
            name="PM User",
            tenant_id=str(TENANT_ID),
            roles=["PROJECT_MANAGER"],
            raw={},
        )

    app.state.jwks_client = _FakeJwksClient()
    monkeypatch.setattr(auth_middleware, "read_kid", lambda _token: "fake-kid")
    monkeypatch.setattr(
        auth_middleware,
        "decode_token",
        lambda *_args, **_kwargs: {
            "sub": str(USER_ID),
            "email": "pm@acme.test",
            "name": "PM User",
            "tenant_id": str(TENANT_ID),
            "realm_access": {"roles": ["PROJECT_MANAGER"]},
        },
    )
    app.dependency_overrides[projects_router.require_scope_alert_access] = _fake_user


@pytest.mark.asyncio
async def test_scope_alerts_forwards_default_and_custom_pagination(monkeypatch):
    _setup_scope_auth(monkeypatch)
    spy = mock.AsyncMock(return_value=[])
    monkeypatch.setattr(projects_router, "list_scope_alerts", spy)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp_default = await client.get(
            f"/api/v1/projects/{PROJECT_ID}/scope-alerts",
            headers={"Authorization": "Bearer fake-jwt"},
        )
        assert resp_default.status_code == 200
        assert spy.await_args.kwargs == {
            "include_resolved": False,
            "limit": 100,
            "offset": 0,
        }

        resp_custom = await client.get(
            f"/api/v1/projects/{PROJECT_ID}/scope-alerts?include_resolved=true&limit=500&offset=250",
            headers={"Authorization": "Bearer fake-jwt"},
        )
        assert resp_custom.status_code == 200
        assert spy.await_args.kwargs == {
            "include_resolved": True,
            "limit": 500,
            "offset": 250,
        }


@pytest.mark.asyncio
@pytest.mark.parametrize("query", ["limit=0", "limit=501", "offset=-1"])
async def test_scope_alerts_rejects_invalid_pagination(monkeypatch, query: str):
    _setup_scope_auth(monkeypatch)
    spy = mock.AsyncMock(return_value=[])
    monkeypatch.setattr(projects_router, "list_scope_alerts", spy)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get(
            f"/api/v1/projects/{PROJECT_ID}/scope-alerts?{query}",
            headers={"Authorization": "Bearer fake-jwt"},
        )
    assert resp.status_code == 422
    spy.assert_not_awaited()


# ------------------------------------------------------------------------------
# 4.6: list_scope_alerts enriches reviewer, content_hash, ai_mode, jira_url
# ------------------------------------------------------------------------------


class _FakeResult:
    def __init__(self, rows: list[Any]) -> None:
        self._rows = rows

    def all(self) -> list[Any]:
        return self._rows

    def scalars(self) -> _FakeResult:
        return self


class _FakeScopeListSession:
    def __init__(self, results: list[list[Any]], tenant: Any) -> None:
        self._results = list(results)
        self._tenant = tenant
        self.executed_count = 0

    async def execute(self, _stmt: Any) -> _FakeResult:
        self.executed_count += 1
        return _FakeResult(self._results.pop(0) if self._results else [])

    async def get(self, _model: Any, key: Any) -> Any:
        return self._tenant if key == TENANT_ID else None


@pytest.mark.asyncio
async def test_list_scope_alerts_batches_reviewer_and_metadata(monkeypatch):
    now = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)
    rev_a_id = uuid.uuid4()
    rev_b_id = uuid.uuid4()
    reviewer_id = uuid.uuid4()
    other_reviewer_id = uuid.uuid4()
    change_id = uuid.uuid4()
    change2_id = uuid.uuid4()
    risk_id = uuid.uuid4()

    change1 = SimpleNamespace(
        id=change_id,
        tenant_id=TENANT_ID,
        issue_id=uuid.uuid4(),
        from_version_id=rev_a_id,
        to_version_id=rev_b_id,
        changed_at=now,
        ai_summary="Added CSV export",
        change_types=["requirement_added"],
        reviewed_by=reviewer_id,
        reviewed_at=now,
        constraint_changes=[],
        volume_change_ratio=0.4,
        diff_elapsed_ms=2.5,
        scope_expansion=True,
    )
    change2 = SimpleNamespace(
        id=change2_id,
        tenant_id=TENANT_ID,
        issue_id=uuid.uuid4(),
        from_version_id=rev_a_id,
        to_version_id=rev_b_id,
        changed_at=now,
        ai_summary="Changed polarity",
        change_types=["polarity"],
        reviewed_by=other_reviewer_id,
        reviewed_at=now,
        constraint_changes=[],
        volume_change_ratio=0.0,
        diff_elapsed_ms=1.1,
        scope_expansion=True,
    )
    risk1 = SimpleNamespace(
        id=risk_id,
        project_id=PROJECT_ID,
        severity="HIGH",
        status="ACKNOWLEDGED",
        created_at=now,
    )
    rows = [
        (change1, risk1, "MANTA-42", "Export report", "Core", None, PROJECT_ID),
        (change2, None, "NOKEY", "No Jira key", "Core", None, PROJECT_ID),
    ]
    versions = [
        SimpleNamespace(id=rev_a_id, version=1, content_hash="hash-v1"),
        SimpleNamespace(id=rev_b_id, version=2, content_hash="hash-v2"),
    ]
    reviewers = [
        SimpleNamespace(
            id=reviewer_id,
            tenant_id=TENANT_ID,
            full_name="Ada Lovelace",
            github_handle="adalovelace",
        ),
        SimpleNamespace(
            id=other_reviewer_id,
            tenant_id=OTHER_TENANT_ID,
            full_name="Cross Tenant User",
            github_handle="intruder",
        ),
    ]
    jira_link = SimpleNamespace(external_id="MANTA")
    jira_integration = SimpleNamespace(credentials_encrypted="stub")
    tenant = SimpleNamespace(id=TENANT_ID, ai_processing_mode="local_only")

    session = _FakeScopeListSession(
        [rows, versions, reviewers, [(jira_link, jira_integration)]],
        tenant=tenant,
    )

    @asynccontextmanager
    async def fake_ctx(_tid: uuid.UUID):
        yield session

    monkeypatch.setattr(scope_service, "get_tenant_db_context", fake_ctx)
    monkeypatch.setattr(
        "app.integrations.credentials.decrypt_integration_credentials",
        lambda _integration: {"base_url": "https://acme.atlassian.net/"},
    )

    alerts = await scope_service.list_scope_alerts(TENANT_ID, PROJECT_ID, limit=50, offset=10)
    assert len(alerts) == 2

    first, second = alerts
    assert first.reviewer_name == "Ada Lovelace"
    assert first.reviewer_handle == "adalovelace"
    assert first.content_hash == "hash-v2"
    assert first.ai_mode == "local_only"
    assert first.jira_url == "https://acme.atlassian.net/browse/MANTA-42"
    assert (first.from_version, first.to_version) == (1, 2)

    assert second.reviewer_name is None
    assert second.reviewer_handle is None
    assert second.content_hash == "hash-v2"
    assert second.ai_mode == "local_only"
    assert second.jira_url is None


@pytest.mark.asyncio
async def test_list_scope_alerts_empty_rows_skips_extra_queries(monkeypatch):
    session = _FakeScopeListSession([[]], tenant=None)

    @asynccontextmanager
    async def fake_ctx(_tid: uuid.UUID):
        yield session

    monkeypatch.setattr(scope_service, "get_tenant_db_context", fake_ctx)

    alerts = await scope_service.list_scope_alerts(TENANT_ID, PROJECT_ID)
    assert alerts == []
    assert session.executed_count == 1


# ------------------------------------------------------------------------------
# 4.7: ALLOWED_ROLES includes all 9 canonical roles (incl. QA & DEVOPS)
# ------------------------------------------------------------------------------


def test_allowed_roles_matches_canonical_role_enum():
    assert ALLOWED_ROLES == {r.value for r in Role}
    assert "QA_ENGINEER" in ALLOWED_ROLES
    assert "DEVOPS_ENGINEER" in ALLOWED_ROLES


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["QA_ENGINEER", "devops_engineer"])
async def test_create_invitation_accepts_qa_and_devops_roles(role: str):
    session = mock.AsyncMock()
    raw_token = await create_invitation(session, TENANT_ID, USER_ID, "Eng@Acme.IO", role)
    assert raw_token
    session.execute.assert_awaited_once()
    params = session.execute.await_args.args[1]
    assert params["role"] == role.upper()
    assert params["email"] == "eng@acme.io"


@pytest.mark.asyncio
async def test_create_invitation_unknown_role_preserves_ukrainian_error():
    session = mock.AsyncMock()
    with pytest.raises(InvitationError) as exc:
        await create_invitation(session, TENANT_ID, USER_ID, "user@acme.io", "UNKNOWN_ROLE")
    assert exc.value.status_code == 422
    assert exc.value.message == "Невідома роль"
