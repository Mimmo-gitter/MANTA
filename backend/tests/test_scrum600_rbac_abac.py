"""SCRUM-600 (TASK-401-2): 9-role RBAC, 6 dedicated permissions, cross-router project ABAC & stub cleanup."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
import time
from types import SimpleNamespace
from unittest import mock
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest

from app.auth.jwks import JWKSClient
from app.auth.keycloak_admin import MANTA_SYSTEM_ROLES
from app.auth.permissions import (
    FORBIDDEN_RESPONSE,
    Permission,
    Role,
    get_permission_matrix,
)
from app.config import settings
from app.dead_letters.schemas import DeadLetterItem
from app.dead_letters.service import DeadLetterPage, RedriveResult
from app.main import app

TENANT_ID = uuid.UUID("11111111-1111-1111-1111-111111111111")
PROJECT_ID = uuid.UUID("22222222-2222-2222-2222-222222222222")
REPO_ID = uuid.UUID("33333333-3333-3333-3333-333333333333")


class _MockJWKSServer:
    def __init__(self, jwk: dict) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


@pytest.fixture
def auth_ctx():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "s600-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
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


def _make_jwt(private_key: rsa.RSAPrivateKey, role: str, sub: str | None = None) -> str:
    subject = sub or f"user-{role.lower()}"
    claims = {
        "sub": subject,
        "email": f"{subject}@manta.local",
        "tenant_id": str(TENANT_ID),
        "aud": settings.OIDC_AUDIENCE,
        "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
        "exp": int(time.time()) + 3600,
        "realm_access": {"roles": [role]},
    }
    return jwt.encode(claims, private_key, algorithm="RS256", headers={"kid": "s600-key"})


def test_qa_and_devops_roles_registered_across_enum_matrix_migration_and_keycloak():
    assert Role.QA_ENGINEER == "QA_ENGINEER"
    assert Role.DEVOPS_ENGINEER == "DEVOPS_ENGINEER"
    assert "QA_ENGINEER" in MANTA_SYSTEM_ROLES
    assert "DEVOPS_ENGINEER" in MANTA_SYSTEM_ROLES
    assert "PROJECT_MANAGER" in MANTA_SYSTEM_ROLES
    assert "DELIVERY_DIRECTOR" in MANTA_SYSTEM_ROLES
    assert "TOP_MANAGEMENT" in MANTA_SYSTEM_ROLES

    matrix = get_permission_matrix()
    assert len(matrix.roles_data) == 9
    assert len(matrix.actions_data) == 21
    for p in (
        Permission.DEAD_LETTER_VIEW,
        Permission.DEAD_LETTER_REDRIVE,
        Permission.VIEW_VERIFICATION_EVIDENCE,
        Permission.VIEW_AUDIT_LOG,
        Permission.MANAGE_AI_MODE,
        Permission.ANONYMIZE_CONTRIBUTOR,
    ):
        assert p.value in matrix.actions_data

    mig_path = (
        Path(__file__).resolve().parent.parent
        / "migrations"
        / "versions"
        / "h2b4d6f8a0c1_seed_qa_devops_roles.py"
    )
    assert mig_path.is_file()
    mig_src = mig_path.read_text(encoding="utf-8")
    assert "QA_ENGINEER" in mig_src and "DEVOPS_ENGINEER" in mig_src


@pytest.mark.asyncio
async def test_devops_engineer_can_view_and_redrive_dlq_while_qa_and_dev_denied(auth_ctx):
    devops_tok = _make_jwt(auth_ctx, "DEVOPS_ENGINEER")
    qa_tok = _make_jwt(auth_ctx, "QA_ENGINEER")
    dev_tok = _make_jwt(auth_ctx, "DEVELOPER")

    dl_id = uuid.uuid4()
    ev_id = uuid.uuid4()
    mock_page = DeadLetterPage(
        items=[
            DeadLetterItem(
                id=dl_id,
                original_event_id=ev_id,
                provider="github",
                error_class="RuntimeError",
                stack_trace="trace",
                total_attempts=5,
                payload={"x": 1},
                quarantined_at=datetime.now(timezone.utc),
                is_resolved=False,
                resolved_by=None,
                resolved_at=None,
            )
        ],
        unresolved_count=1,
        total=1,
    )
    mock_redrive = RedriveResult(
        dead_letter_id=dl_id,
        event_id=ev_id,
        tenant_id=TENANT_ID,
        provider="github",
        event_type="push",
        payload={"x": 1},
        resolved_at=datetime.now(timezone.utc),
    )

    class _FakeRedis:
        async def rpush(self, *_a, **_k):
            return 1

    @asynccontextmanager
    async def _db_ctx(_tid):
        yield mock.AsyncMock()

    with (
        mock.patch("app.dead_letters.router.get_tenant_db_context", side_effect=_db_ctx),
        mock.patch("app.dead_letters.router.service.list_dead_letters", return_value=mock_page),
        mock.patch(
            "app.dead_letters.router.service.resolve_user_id",
            mock.AsyncMock(return_value=uuid.uuid4()),
        ),
        mock.patch(
            "app.dead_letters.router.service.redrive_dead_letter", return_value=mock_redrive
        ),
        mock.patch("app.dead_letters.router.enqueue_mod.get_redis", return_value=_FakeRedis()),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            r_list = await ac.get(
                "/api/v1/dead-letters",
                headers={"Authorization": f"Bearer {devops_tok}"},
            )
            assert r_list.status_code == 200
            assert r_list.json()["total"] == 1

            r_redrive = await ac.post(
                f"/api/v1/dead-letters/{dl_id}/redrive",
                headers={"Authorization": f"Bearer {devops_tok}"},
            )
            assert r_redrive.status_code == 202

            for denied_tok in (qa_tok, dev_tok):
                r1 = await ac.get(
                    "/api/v1/dead-letters",
                    headers={"Authorization": f"Bearer {denied_tok}"},
                )
                r2 = await ac.post(
                    f"/api/v1/dead-letters/{dl_id}/redrive",
                    headers={"Authorization": f"Bearer {denied_tok}"},
                )
                assert r1.status_code == 403 and r1.json() == FORBIDDEN_RESPONSE
                assert r2.status_code == 403 and r2.json() == FORBIDDEN_RESPONSE


@pytest.mark.asyncio
async def test_qa_engineer_verification_allowed_and_manage_ai_mode_forbidden(auth_ctx):
    qa_tok = _make_jwt(auth_ctx, "QA_ENGINEER")
    sm_tok = _make_jwt(auth_ctx, "SCRUM_MASTER")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        r_ver_qa = await ac.get(
            "/api/v1/verification/runs",
            headers={"Authorization": f"Bearer {qa_tok}"},
        )
        assert r_ver_qa.status_code not in (401, 403)

        r_ver_sm = await ac.get(
            "/api/v1/verification/runs",
            headers={"Authorization": f"Bearer {sm_tok}"},
        )
        assert r_ver_sm.status_code == 403

        r_ai_qa = await ac.patch(
            "/api/v1/tenants/settings",
            json={"ai_processing_mode": "local_only"},
            headers={"Authorization": f"Bearer {qa_tok}"},
        )
        assert r_ai_qa.status_code == 403 and r_ai_qa.json() == FORBIDDEN_RESPONSE

        r_audit_qa = await ac.get(
            "/api/v1/audit-log",
            headers={"Authorization": f"Bearer {qa_tok}"},
        )
        assert r_audit_qa.status_code == 403


@pytest.mark.asyncio
async def test_cross_router_project_abac_and_orphaned_stub_removed(auth_ctx):
    dev_tok = _make_jwt(auth_ctx, "DEVELOPER", sub="non-member-dev")
    arch_tok = _make_jwt(auth_ctx, "SOLUTION_ARCHITECT", sub="non-member-arch")

    fake_repo_extract_res = mock.MagicMock()
    fake_repo_extract_res.first.return_value = SimpleNamespace(id=REPO_ID, project_id=PROJECT_ID)

    @asynccontextmanager
    async def _extract_db(_tid):
        sess = mock.AsyncMock()
        sess.execute = mock.AsyncMock(return_value=fake_repo_extract_res)
        yield sess

    @asynccontextmanager
    async def _ref_db(_tid):
        sess = mock.AsyncMock()
        sess.scalars = mock.AsyncMock(
            return_value=mock.MagicMock(
                first=mock.MagicMock(
                    return_value=SimpleNamespace(id=REPO_ID, project_id=PROJECT_ID)
                )
            )
        )
        yield sess

    with (
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=False)),
        mock.patch("app.adr.extraction_router.get_tenant_db_context", side_effect=_extract_db),
        mock.patch("app.refactoring.router.get_tenant_db_context", side_effect=_ref_db),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            # 1. dora/router.py ABAC -> 403 for non-member DEVELOPER
            r_dora = await ac.get(
                f"/api/v1/dora/projects/{PROJECT_ID}",
                headers={"Authorization": f"Bearer {dev_tok}"},
            )
            assert r_dora.status_code == 403

            # 2. deployments/router.py ABAC -> 403 for non-member DEVOPS_ENGINEER
            devops_tok = _make_jwt(auth_ctx, "DEVOPS_ENGINEER", sub="non-member-devops")
            r_dep = await ac.post(
                f"/api/v1/projects/{PROJECT_ID}/deployments",
                json={
                    "commit_sha": "a" * 40,
                    "environment": "production",
                    "outcome": "SUCCESS",
                    "deployed_at": "2026-01-01T00:00:00Z",
                },
                headers={"Authorization": f"Bearer {devops_tok}"},
            )
            assert r_dep.status_code == 403

            # 3. refactoring/router.py ABAC -> 403 on project & repo routes for non-member
            r_scip = await ac.get(
                f"/api/v1/refactoring/projects/{PROJECT_ID}/scip-graph",
                headers={"Authorization": f"Bearer {dev_tok}"},
            )
            assert r_scip.status_code == 403

            r_analyze = await ac.post(
                f"/api/v1/refactoring/projects/{PROJECT_ID}/analyze",
                headers={"Authorization": f"Bearer {dev_tok}"},
            )
            assert r_analyze.status_code == 403

            r_repo_idx = await ac.post(
                f"/api/v1/refactoring/repositories/{REPO_ID}/scip-index",
                headers={"Authorization": f"Bearer {dev_tok}"},
            )
            assert r_repo_idx.status_code == 403

            r_callers = await ac.get(
                f"/api/v1/refactoring/repositories/{REPO_ID}/scip-index/callers?symbol=foo",
                headers={"Authorization": f"Bearer {dev_tok}"},
            )
            assert r_callers.status_code == 403

            # 4. adr/extraction_router.py ABAC -> 403 for non-member SOLUTION_ARCHITECT
            r_extract = await ac.post(
                "/api/v1/adrs/extract",
                json={"repository_id": str(REPO_ID)},
                headers={"Authorization": f"Bearer {arch_tok}"},
            )
            assert r_extract.status_code == 403

            # 5. Orphaned stub in app/projects/router.py removed -> 404 Not Found
            admin_tok = _make_jwt(auth_ctx, "TENANT_ADMIN")
            r_orphan = await ac.post(
                f"/api/v1/projects/{PROJECT_ID}/pull-requests/pr-1/reassign-reviewer",
                headers={"Authorization": f"Bearer {admin_tok}"},
            )
            assert r_orphan.status_code == 404
