"""TASK-306-3 (SCRUM-506 / SCRUM-541): pytest RBAC (403 for Developer), CRUD & RLS tests."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import os
import re
import time
from types import SimpleNamespace
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy import delete, pool, text
from sqlalchemy.ext.asyncio import create_async_engine

from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.models.models import GithubSlackMapping, Project
from app.db.session import async_engine, get_tenant_db, get_tenant_db_context
from app.main import app
from app.slack_mappings import service as slack_service


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, object]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "slack-map-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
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
    claims = {
        "sub": str(user_id),
        "email": f"{role.lower()}-{user_id.hex[:6]}@manta.local",
        "tenant_id": str(tenant_id),
        "aud": settings.OIDC_AUDIENCE,
        "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
        "exp": int(time.time()) + 3600,
        "realm_access": {"roles": [role]},
    }
    return jwt.encode(
        claims,
        private_key,
        algorithm="RS256",
        headers={"kid": "slack-map-key", "alg": "RS256"},
    )


@pytest.mark.asyncio
async def test_developer_and_non_admins_receive_403_across_all_slack_mapping_routes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    mapping_id = uuid.uuid4()

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks

    async def _never_called_db():
        raise AssertionError("DB dependency must not be called when RBAC denies access")
        yield  # pragma: no cover

    @asynccontextmanager
    async def _no_db_ctx(_tenant_uuid):
        raise OSError("DB not required for JWT fallback role check")
        yield  # pragma: no cover

    monkeypatch.setattr("app.auth.permissions.get_tenant_db_context", _no_db_ctx)
    app.dependency_overrides[get_tenant_db] = _never_called_db
    try:
        dev_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="DEVELOPER"
        )
        scrum_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="SCRUM_MASTER"
        )
        director_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="DELIVERY_DIRECTOR"
        )
        pm_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="PROJECT_MANAGER"
        )
        arch_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="SOLUTION_ARCHITECT"
        )
        top_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="TOP_MANAGEMENT"
        )

        admin_only_routes_and_bodies = (
            (
                "POST",
                "/api/v1/slack/mappings",
                {"github_login": "octocat", "slack_user_id": "U04K892QA"},
            ),
            (
                "PUT",
                f"/api/v1/slack/mappings/{mapping_id}",
                {"github_login": "octocat", "slack_user_id": "U04K892QA"},
            ),
            ("DELETE", f"/api/v1/slack/mappings/{mapping_id}", None),
            ("GET", f"/api/v1/slack/projects/{project_id}/channel", None),
            (
                "PUT",
                f"/api/v1/slack/projects/{project_id}/channel",
                {"slack_channel_id": "C07PAY91K2"},
            ),
            ("POST", f"/api/v1/slack/projects/{project_id}/test-alert", {}),
            ("GET", "/api/v1/slack/channels", None),
            ("GET", "/api/v1/slack/users", None),
        )
        all_routes_and_bodies = (
            ("GET", "/api/v1/slack/mappings", None),
            *admin_only_routes_and_bodies,
        )

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # Unauthenticated -> 401
            assert (await client.get("/api/v1/slack/mappings")).status_code == 401
            assert (
                await client.put(
                    f"/api/v1/slack/projects/{project_id}/channel",
                    json={"slack_channel_id": "C07PAY91K2"},
                )
            ).status_code == 401

            # DEVELOPER, SOLUTION_ARCHITECT, TOP_MANAGEMENT -> 403 Forbidden on ALL routes (incl. GET /mappings)
            for role_name, token in (
                ("DEVELOPER", dev_token),
                ("SOLUTION_ARCHITECT", arch_token),
                ("TOP_MANAGEMENT", top_token),
            ):
                for method, path, body in all_routes_and_bodies:
                    resp = await client.request(
                        method,
                        path,
                        headers={"Authorization": f"Bearer {token}"},
                        json=body,
                    )
                    assert resp.status_code == 403, (
                        f"Expected 403 for {role_name} on {method} {path}, got {resp.status_code}"
                    )

            # SCRUM_MASTER, DELIVERY_DIRECTOR, PROJECT_MANAGER -> 403 on admin-only write/lookup routes
            for role_name, token in (
                ("SCRUM_MASTER", scrum_token),
                ("DELIVERY_DIRECTOR", director_token),
                ("PROJECT_MANAGER", pm_token),
            ):
                for method, path, body in admin_only_routes_and_bodies:
                    resp = await client.request(
                        method,
                        path,
                        headers={"Authorization": f"Bearer {token}"},
                        json=body,
                    )
                    assert resp.status_code == 403, (
                        f"Expected 403 for {role_name} on {method} {path}, got {resp.status_code}"
                    )

        # TASK-424-1 split RBAC: GET /api/v1/slack/mappings allows manager roles (200)
        from app.slack_mappings import router as slack_router

        async def _empty_list(_db, _tid: uuid.UUID):
            return []

        async def _dummy_db():
            yield object()

        monkeypatch.setattr(slack_router, "list_mappings", _empty_list)
        app.dependency_overrides[get_tenant_db] = _dummy_db
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            for role_name, token in (
                ("SCRUM_MASTER", scrum_token),
                ("DELIVERY_DIRECTOR", director_token),
                ("PROJECT_MANAGER", pm_token),
            ):
                resp = await client.get(
                    "/api/v1/slack/mappings",
                    headers={"Authorization": f"Bearer {token}"},
                )
                assert resp.status_code == 200, (
                    f"Expected 200 for {role_name} on GET /api/v1/slack/mappings, got {resp.status_code}"
                )
                assert resp.json() == []
    finally:
        app.dependency_overrides.pop(get_tenant_db, None)
        app.state.jwks_client = orig_jwks


@pytest.mark.asyncio
async def test_slack_mappings_crud_persistence_and_tenant_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    project_a = uuid.uuid4()

    mappings_store: dict[uuid.UUID, SimpleNamespace] = {}
    projects_store: dict[uuid.UUID, SimpleNamespace] = {
        project_a: SimpleNamespace(
            id=project_a,
            tenant_id=tenant_a,
            name="Core Payment Gateway",
            slug="core-payment-gateway",
            slack_channel_id=None,
        )
    }

    async def _fake_list_mappings(_db, tenant_id: uuid.UUID):
        return sorted(
            [m for m in mappings_store.values() if m.tenant_id == tenant_id],
            key=lambda m: m.github_login,
        )

    async def _fake_create_mapping(
        _db, tenant_id: uuid.UUID, github_login: str, slack_user_id: str
    ):
        for m in mappings_store.values():
            if m.tenant_id == tenant_id and m.github_login == github_login:
                raise slack_service.MappingConflictError(
                    f"GitHub login '{github_login}' is already mapped."
                )
        now = datetime.now(timezone.utc)
        row = SimpleNamespace(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            github_login=github_login,
            slack_user_id=slack_user_id,
            created_at=now,
            updated_at=now,
        )
        mappings_store[row.id] = row
        return row

    async def _fake_update_mapping(
        _db,
        tenant_id: uuid.UUID,
        mapping_id: uuid.UUID,
        github_login: str,
        slack_user_id: str,
    ):
        row = mappings_store.get(mapping_id)
        if row is None or row.tenant_id != tenant_id:
            raise slack_service.MappingNotFoundError()
        for other in mappings_store.values():
            if (
                other.tenant_id == tenant_id
                and other.id != mapping_id
                and other.github_login == github_login
            ):
                raise slack_service.MappingConflictError(
                    f"GitHub login '{github_login}' is already mapped."
                )
        row.github_login = github_login
        row.slack_user_id = slack_user_id
        row.updated_at = datetime.now(timezone.utc)
        return row

    async def _fake_delete_mapping(_db, tenant_id: uuid.UUID, mapping_id: uuid.UUID):
        row = mappings_store.get(mapping_id)
        if row is None or row.tenant_id != tenant_id:
            raise slack_service.MappingNotFoundError()
        del mappings_store[mapping_id]

    async def _fake_get_channel(_db, tenant_id: uuid.UUID, project_id: uuid.UUID):
        proj = projects_store.get(project_id)
        if proj is None or proj.tenant_id != tenant_id:
            raise slack_service.ProjectNotFoundError()
        return proj.slack_channel_id

    async def _fake_set_channel(
        _db, tenant_id: uuid.UUID, project_id: uuid.UUID, channel_id: str | None
    ):
        proj = projects_store.get(project_id)
        if proj is None or proj.tenant_id != tenant_id:
            raise slack_service.ProjectNotFoundError()
        proj.slack_channel_id = channel_id
        return proj.slack_channel_id

    from app.slack_mappings import router as slack_router

    monkeypatch.setattr(slack_router, "list_mappings", _fake_list_mappings)
    monkeypatch.setattr(slack_router, "create_mapping", _fake_create_mapping)
    monkeypatch.setattr(slack_router, "update_mapping", _fake_update_mapping)
    monkeypatch.setattr(slack_router, "delete_mapping", _fake_delete_mapping)
    monkeypatch.setattr(slack_router, "get_project_slack_channel", _fake_get_channel)
    monkeypatch.setattr(slack_router, "set_project_slack_channel", _fake_set_channel)

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks

    async def _dummy_db():
        yield object()

    @asynccontextmanager
    async def _no_db_ctx(_tenant_uuid):
        raise OSError("DB not required for JWT fallback role check")
        yield  # pragma: no cover

    monkeypatch.setattr("app.auth.permissions.get_tenant_db_context", _no_db_ctx)
    app.dependency_overrides[get_tenant_db] = _dummy_db
    try:
        admin_a_token = _create_jwt(
            private_key, tenant_id=tenant_a, user_id=uuid.uuid4(), role="TENANT_ADMIN"
        )
        admin_b_token = _create_jwt(
            private_key, tenant_id=tenant_b, user_id=uuid.uuid4(), role="TENANT_ADMIN"
        )

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # 1. Channel CRUD persistence
            r_put_ch = await client.put(
                f"/api/v1/slack/projects/{project_a}/channel",
                headers={"Authorization": f"Bearer {admin_a_token}"},
                json={"slack_channel_id": "g01sec88z1"},
            )
            assert r_put_ch.status_code == 200
            assert r_put_ch.json()["slack_channel_id"] == "G01SEC88Z1"

            r_get_ch = await client.get(
                f"/api/v1/slack/projects/{project_a}/channel",
                headers={"Authorization": f"Bearer {admin_a_token}"},
            )
            assert r_get_ch.status_code == 200
            assert r_get_ch.json()["slack_channel_id"] == "G01SEC88Z1"

            # 2. Mapping Create -> List -> Conflict -> Update -> Delete
            r_create = await client.post(
                "/api/v1/slack/mappings",
                headers={"Authorization": f"Bearer {admin_a_token}"},
                json={"github_login": "@O-Kovalenko", "slack_user_id": "u04k892qa"},
            )
            assert r_create.status_code == 201
            created = r_create.json()
            assert created["github_login"] == "o-kovalenko"
            assert created["slack_user_id"] == "U04K892QA"
            mapping_id = created["id"]

            r_dup = await client.post(
                "/api/v1/slack/mappings",
                headers={"Authorization": f"Bearer {admin_a_token}"},
                json={"github_login": "o-kovalenko", "slack_user_id": "U04M318LP"},
            )
            assert r_dup.status_code == 409

            r_list_a = await client.get(
                "/api/v1/slack/mappings",
                headers={"Authorization": f"Bearer {admin_a_token}"},
            )
            assert r_list_a.status_code == 200
            assert len(r_list_a.json()) == 1

            r_upd = await client.put(
                f"/api/v1/slack/mappings/{mapping_id}",
                headers={"Authorization": f"Bearer {admin_a_token}"},
                json={"github_login": "o-kovalenko", "slack_user_id": "U04P112ZX"},
            )
            assert r_upd.status_code == 200
            assert r_upd.json()["slack_user_id"] == "U04P112ZX"

            # 3. Cross-tenant isolation: Tenant B TENANT_ADMIN sees 0 mappings & 404 on Tenant A IDs
            r_list_b = await client.get(
                "/api/v1/slack/mappings",
                headers={"Authorization": f"Bearer {admin_b_token}"},
            )
            assert r_list_b.status_code == 200
            assert r_list_b.json() == []

            r_b_upd = await client.put(
                f"/api/v1/slack/mappings/{mapping_id}",
                headers={"Authorization": f"Bearer {admin_b_token}"},
                json={"github_login": "o-kovalenko", "slack_user_id": "U04P112ZX"},
            )
            assert r_b_upd.status_code == 404

            r_b_del = await client.delete(
                f"/api/v1/slack/mappings/{mapping_id}",
                headers={"Authorization": f"Bearer {admin_b_token}"},
            )
            assert r_b_del.status_code == 404

            r_b_ch = await client.get(
                f"/api/v1/slack/projects/{project_a}/channel",
                headers={"Authorization": f"Bearer {admin_b_token}"},
            )
            assert r_b_ch.status_code == 404

            # 4. Delete mapping & clear channel
            r_del = await client.delete(
                f"/api/v1/slack/mappings/{mapping_id}",
                headers={"Authorization": f"Bearer {admin_a_token}"},
            )
            assert r_del.status_code == 204
            r_list_after = await client.get(
                "/api/v1/slack/mappings",
                headers={"Authorization": f"Bearer {admin_a_token}"},
            )
            assert r_list_after.json() == []
    finally:
        app.dependency_overrides.pop(get_tenant_db, None)
        app.state.jwks_client = orig_jwks


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


@pytest.mark.asyncio
async def test_live_pg_slack_mappings_rls_and_crud() -> None:
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    admin_a = uuid.uuid4()
    admin_b = uuid.uuid4()
    project_a = uuid.uuid4()

    try:
        async with get_tenant_db_context(tenant_a) as probe:
            await probe.execute(text("SELECT 1"))
    except Exception as exc:
        pytest.skip(f"Live PostgreSQL database is not reachable on host: {exc}")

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
                    "name": f"Slack RLS A {tenant_a.hex[:6]}",
                    "slug": f"slack-a-{tenant_a.hex[:6]}",
                    "email": f"admin-a-{tenant_a.hex[:6]}@manta.local",
                    "admin_name": "Admin A",
                    "google_sub": str(admin_a),
                    "tenant_id": tenant_a,
                    "user_id": admin_a,
                },
            )
            db.add(
                Project(
                    id=project_a,
                    tenant_id=tenant_a,
                    created_by=admin_a,
                    name="Slack RLS Project",
                    slug=f"slack-proj-{tenant_a.hex[:6]}",
                )
            )
            await db.flush()

            await slack_service.set_project_slack_channel(db, tenant_a, project_a, "C07PAY91K2")
            created = await slack_service.create_mapping(db, tenant_a, "o-kovalenko", "U04K892QA")
            assert (
                await slack_service.get_project_slack_channel(db, tenant_a, project_a)
                == "C07PAY91K2"
            )
            assert len(await slack_service.list_mappings(db, tenant_a)) == 1

        async with get_tenant_db_context(tenant_b) as db_b:
            await db_b.execute(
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
                    "name": f"Slack RLS B {tenant_b.hex[:6]}",
                    "slug": f"slack-b-{tenant_b.hex[:6]}",
                    "email": f"admin-b-{tenant_b.hex[:6]}@manta.local",
                    "admin_name": "Admin B",
                    "google_sub": str(admin_b),
                    "tenant_id": tenant_b,
                    "user_id": admin_b,
                },
            )
            assert await slack_service.list_mappings(db_b, tenant_b) == []
            with pytest.raises(slack_service.MappingNotFoundError):
                await slack_service.delete_mapping(db_b, tenant_b, created.id)
            with pytest.raises(slack_service.ProjectNotFoundError):
                await slack_service.get_project_slack_channel(db_b, tenant_b, project_a)
    finally:
        await async_engine.dispose()
        admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
        try:
            async with admin_engine.begin() as conn:
                for tid in (tenant_a, tenant_b):
                    await conn.execute(
                        delete(GithubSlackMapping).where(GithubSlackMapping.tenant_id == tid)
                    )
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
