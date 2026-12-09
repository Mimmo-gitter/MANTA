"""SCRUM-512 / SCRUM-559 (TASK-312-3): HTTP 403 RBAC, GitHub/Slack API & unmapped-user error tests."""

from __future__ import annotations

import json
import time
from types import SimpleNamespace
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest

from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.session import get_tenant_db
from app.main import app
from app.pull_requests import router as pr_router_module
from app.pull_requests import service as pr_service


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, object]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "pr-mitigation-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    return (
        private_key,
        JWKSClient(
            jwks_url="http://mock-idp/certs",
            ttl_seconds=300.0,
            transport=httpx.MockTransport(_MockJWKSServer(jwk).handle_request),
        ),
    )


def _create_jwt(
    private_key: rsa.RSAPrivateKey,
    *,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    role: str,
) -> str:
    now = int(time.time())
    claims = {
        "sub": str(user_id),
        "tenant_id": str(tenant_id),
        "aud": settings.OIDC_AUDIENCE,
        "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
        "exp": now + 3600,
        "realm_access": {"roles": [role]},
    }
    return jwt.encode(
        claims,
        private_key,
        algorithm="RS256",
        headers={"kid": "pr-mitigation-key", "alg": "RS256"},
    )


@pytest.mark.asyncio
async def test_developer_receives_403_on_mitigation_endpoints() -> None:
    tenant_id = uuid.uuid4()
    pr_id = uuid.uuid4()
    private_key, mock_jwks = _setup_mock_jwks()
    dev_token = _create_jwt(
        private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="DEVELOPER"
    )

    orig_jwks = app.state.jwks_client
    orig_db = app.dependency_overrides.get(get_tenant_db)
    app.state.jwks_client = mock_jwks
    app.dependency_overrides[get_tenant_db] = lambda: None

    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            headers = {"Authorization": f"Bearer {dev_token}"}
            r1 = await client.post(
                f"/api/v1/pull-requests/{pr_id}/reassign-reviewer",
                json={"new_reviewer_github_login": "senior-dev"},
                headers=headers,
            )
            assert r1.status_code == 403

            r2 = await client.post(
                f"/api/v1/pull-requests/{pr_id}/nudge-slack",
                json={"reviewer_github_login": "senior-dev"},
                headers=headers,
            )
            assert r2.status_code == 403
    finally:
        app.state.jwks_client = orig_jwks
        if orig_db is None:
            app.dependency_overrides.pop(get_tenant_db, None)
        else:
            app.dependency_overrides[get_tenant_db] = orig_db


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["SCRUM_MASTER", "DELIVERY_DIRECTOR", "TENANT_ADMIN"])
async def test_privileged_roles_reassign_reviewer_and_nudge_slack(
    monkeypatch: pytest.MonkeyPatch,
    role: str,
) -> None:
    tenant_id = uuid.uuid4()
    pr_id = uuid.uuid4()
    pr_obj = SimpleNamespace(id=pr_id, project_id=uuid.uuid4(), external_pr_number=42, title="Fix")
    github_calls: list[tuple[str, str | None]] = []
    slack_calls: list[tuple[str, str | None]] = []

    async def fake_reassign(db, *, tenant_id, pr_id, new_reviewer, remove_reviewer=None):
        github_calls.append((new_reviewer, remove_reviewer))
        return pr_obj, new_reviewer, remove_reviewer

    async def fake_nudge(db, *, tenant_id, pr_id, reviewer_login, message=None):
        slack_calls.append((reviewer_login, message))
        return pr_obj, "U99887766"

    monkeypatch.setattr(pr_router_module, "reassign_reviewer", fake_reassign)
    monkeypatch.setattr(pr_router_module, "nudge_reviewer_in_slack", fake_nudge)

    private_key, mock_jwks = _setup_mock_jwks()
    token = _create_jwt(private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role=role)

    orig_jwks = app.state.jwks_client
    orig_db = app.dependency_overrides.get(get_tenant_db)
    app.state.jwks_client = mock_jwks
    app.dependency_overrides[get_tenant_db] = lambda: None

    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            headers = {"Authorization": f"Bearer {token}"}
            r_reassign = await client.post(
                f"/api/v1/pull-requests/{pr_id}/reassign-reviewer",
                json={
                    "new_reviewer_github_login": "Alice-Dev",
                    "remove_reviewer_github_login": "Bob-Dev",
                },
                headers=headers,
            )
            assert r_reassign.status_code == 200
            assert r_reassign.json()["requested_reviewer"] == "alice-dev"
            assert r_reassign.json()["removed_reviewer"] == "bob-dev"

            r_nudge = await client.post(
                f"/api/v1/pull-requests/{pr_id}/nudge-slack",
                json={"reviewer_github_login": "Alice-Dev", "message": "Please review PR #42"},
                headers=headers,
            )
            assert r_nudge.status_code == 200
            body = r_nudge.json()
            assert body["slack_user_id"] == "U99887766"
            assert body["delivered"] is True

        assert github_calls == [("alice-dev", "bob-dev")]
        assert slack_calls == [("alice-dev", "Please review PR #42")]
    finally:
        app.state.jwks_client = orig_jwks
        if orig_db is None:
            app.dependency_overrides.pop(get_tenant_db, None)
        else:
            app.dependency_overrides[get_tenant_db] = orig_db


@pytest.mark.asyncio
async def test_nudge_unmapped_github_handle_returns_422_and_zero_slack_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    pr_id = uuid.uuid4()
    slack_http_calls: list[str] = []

    class _FakeScalarNone:
        def scalar_one_or_none(self) -> None:
            return None

    class _FakeDb:
        async def execute(self, stmt: object) -> _FakeScalarNone:
            return _FakeScalarNone()

    pr_obj = SimpleNamespace(id=pr_id, project_id=uuid.uuid4(), external_pr_number=77, title="PR")
    repo_obj = SimpleNamespace(id=uuid.uuid4(), full_name="acme/api")

    async def fake_context(db, tenant_id, pr_id):
        return pr_obj, repo_obj

    orig_post = httpx.AsyncClient.post

    async def fake_slack_post(self, url: str, **kwargs: object) -> httpx.Response:
        if "slack.com" in str(url):
            slack_http_calls.append(str(url))
            return httpx.Response(200, json={"ok": True})
        return await orig_post(self, url, **kwargs)

    monkeypatch.setattr(pr_service, "get_pull_request_context", fake_context)
    monkeypatch.setattr(httpx.AsyncClient, "post", fake_slack_post)

    private_key, mock_jwks = _setup_mock_jwks()
    token = _create_jwt(private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="SCRUM_MASTER")

    orig_jwks = app.state.jwks_client
    orig_db = app.dependency_overrides.get(get_tenant_db)
    app.state.jwks_client = mock_jwks
    app.dependency_overrides[get_tenant_db] = lambda: _FakeDb()

    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            resp = await client.post(
                f"/api/v1/pull-requests/{pr_id}/nudge-slack",
                json={"reviewer_github_login": "UnmappedUser"},
                headers={"Authorization": f"Bearer {token}"},
            )
            assert resp.status_code == 422
            detail = resp.json()["detail"]
            assert detail["code"] == "GITHUB_HANDLE_UNMAPPED"
            assert detail["github_login"] == "unmappeduser"
            assert "No Slack message was sent." in detail["message"]
            assert slack_http_calls == []
    finally:
        app.state.jwks_client = orig_jwks
        if orig_db is None:
            app.dependency_overrides.pop(get_tenant_db, None)
        else:
            app.dependency_overrides[get_tenant_db] = orig_db
