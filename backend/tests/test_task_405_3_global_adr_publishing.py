"""TASK-405-3 (SCRUM-613 / US-52): Global ADR Publishing, EXPLAIN Partition Pruning & 422/403 Tests.

Verifies:
1. HTTP 403 for DEVELOPER (and all non-global-publisher roles) on `POST /api/v1/adrs/{id}/publish-global`.
2. HTTP 422 for `SOLUTION_ARCHITECT` when ADR is `draft`, `pending_review`, or `sanitization_verified=False`.
3. HTTP 200 when ADR is `approved` and `sanitization_verified=True`.
4. Zero raw text / stripped provenance in `anonymized_adrs_global` schema & `publish_adr_to_global` SQL.
5. Vector search partition-pruning predicate & `EXPLAIN (FORMAT JSON)` verification that Tenant B
   vector search scans ONLY Tenant B + `anonymized_adrs_global` (never Tenant A).
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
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

from app.adr.service import GLOBAL_ADR_TENANT_ID
from app.auth.jwks import JWKSClient
from app.auth.permissions import Permission, Role, get_permission_matrix
from app.config import settings
from app.db.models.models import AnonymizedADR, AuditLog, Project
from app.db.session import get_tenant_db_context
from app.main import app

BACKEND_ROOT = Path(__file__).resolve().parent.parent
TENANT_A = uuid.UUID("11111111-1111-1111-1111-111111111111")
PROJECT_A = uuid.UUID("22222222-2222-2222-2222-222222222222")


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "t405-3-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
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
    user_id: uuid.UUID,
    role: str,
) -> str:
    now = int(time.time())
    return jwt.encode(
        {
            "sub": str(user_id),
            "email": f"{role.lower()}@manta.local",
            "tenant_id": str(tenant_id),
            "aud": settings.OIDC_AUDIENCE,
            "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
            "exp": now + 3600,
            "realm_access": {"roles": [role]},
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "t405-3-key", "alg": "RS256"},
    )


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


def _collect_plan_relations(plan_node: dict[str, Any]) -> set[str]:
    rels: set[str] = set()
    rel = plan_node.get("Relation Name")
    if isinstance(rel, str):
        rels.add(rel)
    for child in plan_node.get("Plans", []) or []:
        if isinstance(child, dict):
            rels.update(_collect_plan_relations(child))
    return rels


# ---------------------------------------------------------------------------
# 1. Negative HTTP 403 (Developer & non-publishers) and HTTP 422 (draft / unverified)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_publish_global_http_403_for_developer_and_non_publisher_roles() -> None:
    """DEVELOPER and all non-PUBLISH_GLOBAL_ADR roles receive HTTP 403 Forbidden."""
    priv_key, jwks_client = _setup_mock_jwks()
    orig_jwks = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = jwks_client
    adr_id = uuid.uuid4()
    matrix = get_permission_matrix()

    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            for role in Role:
                if matrix.is_allowed([role.value], [Permission.PUBLISH_GLOBAL_ADR]):
                    continue
                token = _mint_jwt(
                    priv_key,
                    tenant_id=TENANT_A,
                    user_id=uuid.uuid4(),
                    role=role.value,
                )
                resp = await ac.post(
                    f"/api/v1/adrs/{adr_id}/publish-global",
                    headers={"Authorization": f"Bearer {token}"},
                )
                assert resp.status_code == 403, (
                    f"Expected 403 for {role.value} on publish-global, got {resp.status_code}"
                )
    finally:
        app.state.jwks_client = orig_jwks


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("adr_status", "sanitization_verified"),
    [
        ("draft", True),
        ("pending_review", True),
        ("rejected", True),
        ("quarantined", False),
        ("approved", False),
    ],
)
async def test_publish_global_http_422_on_draft_or_unverified_adr(
    adr_status: str,
    sanitization_verified: bool,
) -> None:
    """SOLUTION_ARCHITECT receives HTTP 422 when ADR is not both approved and sanitization_verified."""
    priv_key, jwks_client = _setup_mock_jwks()
    orig_jwks = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = jwks_client

    adr_id = uuid.uuid4()
    now = datetime.now(timezone.utc)
    adr_row = AnonymizedADR(
        id=adr_id,
        tenant_id=TENANT_A,
        project_id=PROJECT_A,
        title="Unready ADR",
        decision_summary="Not ready for global publication.",
        architecture_pattern="event_driven",
        visibility="TENANT_PRIVATE",
        status=adr_status,
        sanitization_verified=sanitization_verified,
        created_at=now,
        updated_at=now,
    )

    @asynccontextmanager
    async def _fake_tenant_db(_tid: uuid.UUID):
        sess = mock.AsyncMock()
        sess.scalar = mock.AsyncMock(return_value=adr_row)
        yield sess

    arch_token = _mint_jwt(
        priv_key,
        tenant_id=TENANT_A,
        user_id=uuid.uuid4(),
        role="SOLUTION_ARCHITECT",
    )

    try:
        with mock.patch("app.adr.service.get_tenant_db_context", side_effect=_fake_tenant_db):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                resp = await ac.post(
                    f"/api/v1/adrs/{adr_id}/publish-global",
                    headers={"Authorization": f"Bearer {arch_token}"},
                )
        assert resp.status_code == 422, resp.text
        assert "sanitization_verified=true" in resp.json()["detail"]
    finally:
        app.state.jwks_client = orig_jwks


@pytest.mark.asyncio
async def test_publish_global_http_200_for_solution_architect_on_approved_verified_adr() -> None:
    """SOLUTION_ARCHITECT succeeds (HTTP 200) on approved + sanitization_verified ADR."""
    priv_key, jwks_client = _setup_mock_jwks()
    orig_jwks = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = jwks_client

    adr_id = uuid.uuid4()
    actor_id = uuid.uuid4()
    now = datetime.now(timezone.utc)
    adr_row = AnonymizedADR(
        id=adr_id,
        tenant_id=TENANT_A,
        project_id=PROJECT_A,
        title="Approved Global Pattern",
        decision_summary="Sanitized outbox pattern.",
        architecture_pattern="transactional_outbox",
        visibility="TENANT_PRIVATE",
        status="approved",
        sanitization_verified=True,
        created_at=now,
        updated_at=now,
    )
    executed_sqls: list[str] = []

    @asynccontextmanager
    async def _fake_tenant_db(_tid: uuid.UUID):
        sess = mock.AsyncMock()
        sess.scalar = mock.AsyncMock(side_effect=[adr_row, actor_id])

        async def _exec(stmt, _params=None):  # noqa: ANN001
            executed_sqls.append(str(stmt))
            return mock.MagicMock()

        async def _refresh(obj):  # noqa: ANN001
            obj.visibility = "GLOBAL"

        sess.execute = _exec
        sess.refresh = _refresh
        yield sess

    arch_token = _mint_jwt(
        priv_key,
        tenant_id=TENANT_A,
        user_id=actor_id,
        role="SOLUTION_ARCHITECT",
    )

    try:
        with (
            mock.patch("app.adr.service.get_tenant_db_context", side_effect=_fake_tenant_db),
            mock.patch("app.adr.service.record_audit_event", mock.AsyncMock()) as mock_audit,
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                resp = await ac.post(
                    f"/api/v1/adrs/{adr_id}/publish-global",
                    headers={"Authorization": f"Bearer {arch_token}"},
                )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["visibility"] == "GLOBAL"
        assert body["status"] == "approved"
        assert body["sanitization_verified"] is True
        assert any("publish_adr_to_global" in s for s in executed_sqls)
        mock_audit.assert_awaited_once()
    finally:
        app.state.jwks_client = orig_jwks


# ---------------------------------------------------------------------------
# 2. Zero Raw Text & Provenance Stripping + Vector Search Partition Predicate
# ---------------------------------------------------------------------------


def test_global_partition_schema_has_zero_raw_text_and_strips_provenance() -> None:
    """Confirm `anonymized_adrs` / `anonymized_adrs_global` stores zero raw text and strips provenance."""
    col_names = set(AnonymizedADR.__table__.columns.keys())
    forbidden_raw_cols = {
        "raw_text",
        "raw_markdown",
        "raw_content",
        "raw_input",
        "raw_input_snippet",
        "source_code",
        "pii_text",
    }
    assert not (col_names & forbidden_raw_cols), (
        f"AnonymizedADR must not contain raw text columns: {col_names & forbidden_raw_cols}"
    )

    mig_path = (
        BACKEND_ROOT
        / "migrations"
        / "versions"
        / "i3c5e7a9b1d2_global_adr_partition_hnsw_and_rls.py"
    )
    assert mig_path.is_file()
    mig_src = mig_path.read_text(encoding="utf-8")
    assert "CREATE OR REPLACE FUNCTION public.publish_adr_to_global" in mig_src
    # Provenance columns (source_repository_id, source_commit_sha, source_content_hash) set to NULL
    assert "NULL,\n                NULL,\n                NULL," in mig_src
    assert "v_global_tid" in mig_src


def test_vector_search_service_enforces_tenant_and_global_partition_pruning_predicate() -> None:
    """Verify `app/search/service.py` filters `AnonymizedADR.tenant_id.in_([tenant_id, GLOBAL])`."""
    search_src = (BACKEND_ROOT / "app" / "search" / "service.py").read_text(encoding="utf-8")
    assert "GLOBAL_ADR_TENANT_ID" in search_src
    assert "AnonymizedADR.tenant_id.in_(" in search_src


# ---------------------------------------------------------------------------
# 3. Live Postgres EXPLAIN (FORMAT JSON) Partition Pruning & Global Partition Check
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_explain_partition_pruning_scans_only_tenant_b_and_global_partition() -> None:
    """When Postgres is reachable, verify via EXPLAIN (FORMAT JSON) that Tenant B vector search
    scans ONLY `anonymized_adrs_t_<tenant_b>` + `anonymized_adrs_global` (never Tenant A),
    and confirm zero raw text / stripped provenance in `anonymized_adrs_global`.
    """
    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
    try:
        async with admin_engine.connect() as probe_conn:
            await probe_conn.execute(text("SELECT 1"))
    except Exception as exc:  # pragma: no cover - skipped when local DB unavailable
        await admin_engine.dispose()
        pytest.skip(f"Live PostgreSQL not available for EXPLAIN test: {exc}")

    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    user_a = uuid.uuid4()
    user_b = uuid.uuid4()
    adr_id = uuid.uuid4()

    try:
        async with admin_engine.begin() as conn:
            for tid, uid, tag in ((tenant_a, user_a, "a"), (tenant_b, user_b, "b")):
                await conn.execute(
                    text(
                        """
                        SELECT provision_tenant(
                            p_name => :name,
                            p_slug => :slug,
                            p_admin_email => :email,
                            p_admin_name => :admin_name,
                            p_google_sub => :sub,
                            p_tenant_id => :tid,
                            p_user_id => :uid,
                            p_ai_processing_mode => 'local_only'
                        )
                        """
                    ),
                    {
                        "name": f"EXPLAIN {tag} {tid.hex[:6]}",
                        "slug": f"explain-{tag}-{tid.hex[:8]}",
                        "email": f"explain-{tag}-{tid.hex[:8]}@manta.local",
                        "admin_name": f"Admin {tag}",
                        "sub": str(uid),
                        "tid": tid,
                        "uid": uid,
                    },
                )

        now = datetime.now(timezone.utc)
        vec = [1.0] + [0.0] * 383
        async with get_tenant_db_context(tenant_a) as session:
            proj = Project(
                tenant_id=tenant_a,
                created_by=user_a,
                name="EXPLAIN Proj A",
                slug=f"exp-a-{tenant_a.hex[:6]}",
            )
            session.add(proj)
            await session.flush()
            session.add(
                AnonymizedADR(
                    id=adr_id,
                    tenant_id=tenant_a,
                    project_id=proj.id,
                    source_repository_id=uuid.uuid4(),
                    source_commit_sha="a" * 40,
                    source_content_hash="b" * 64,
                    title="Global Outbox Pattern",
                    decision_summary="Sanitized pattern.",
                    architecture_pattern="outbox",
                    visibility="TENANT_PRIVATE",
                    status="approved",
                    sanitization_verified=True,
                    embedding_384=vec,
                    approved_by=user_a,
                    approved_at=now,
                    created_at=now,
                    updated_at=now,
                )
            )
            await session.flush()
            await session.execute(
                text("SELECT public.publish_adr_to_global(:tid, :aid, :uid)"),
                {"tid": tenant_a, "aid": adr_id, "uid": user_a},
            )

        # Confirm zero provenance / raw text in global partition
        async with admin_engine.begin() as conn:
            row = (
                await conn.execute(
                    text(
                        """
                        SELECT tenant_id, project_id, source_repository_id,
                               source_commit_sha, source_content_hash
                        FROM public.anonymized_adrs_global
                        WHERE id = :aid
                        """
                    ),
                    {"aid": adr_id},
                )
            ).one()
            assert row[0] == GLOBAL_ADR_TENANT_ID
            assert row[1] == GLOBAL_ADR_TENANT_ID
            assert row[2] is None and row[3] is None and row[4] is None

        # EXPLAIN (FORMAT JSON) under Tenant B context: ONLY Tenant B + global partition scanned
        qvec_lit = "[" + ",".join(f"{x:.1f}" for x in vec) + "]"
        async with get_tenant_db_context(tenant_b) as session_b:
            plan_json = (
                await session_b.execute(
                    text(
                        f"""
                        EXPLAIN (FORMAT JSON)
                        SELECT id, title
                        FROM public.anonymized_adrs
                        WHERE tenant_id IN ('{tenant_b}'::uuid, '{GLOBAL_ADR_TENANT_ID}'::uuid)
                          AND status = 'approved'
                          AND sanitization_verified IS TRUE
                          AND embedding_384 IS NOT NULL
                        ORDER BY embedding_384 <=> CAST(:qvec AS vector)
                        LIMIT 10
                        """
                    ),
                    {"qvec": qvec_lit},
                )
            ).scalar_one()
            scanned = _collect_plan_relations(plan_json[0]["Plan"])
            allowed_partitions = {
                f"anonymized_adrs_t_{tenant_b.hex}",
                "anonymized_adrs_global",
            }
            assert scanned <= allowed_partitions, (
                f"Unexpected partitions scanned: {scanned - allowed_partitions}"
            )
            assert f"anonymized_adrs_t_{tenant_a.hex}" not in scanned
    finally:
        async with admin_engine.begin() as conn:
            await conn.execute(
                text("DELETE FROM public.anonymized_adrs WHERE tenant_id = :gtid AND id = :aid"),
                {"gtid": GLOBAL_ADR_TENANT_ID, "aid": adr_id},
            )
            for tid in (tenant_a, tenant_b):
                await conn.execute(delete(AuditLog).where(AuditLog.tenant_id == tid))
                await conn.execute(delete(AnonymizedADR).where(AnonymizedADR.tenant_id == tid))
                await conn.execute(text(f"DROP TABLE IF EXISTS public.anonymized_adrs_t_{tid.hex}"))
                await conn.execute(delete(Project).where(Project.tenant_id == tid))
                await conn.execute(
                    text("DELETE FROM user_roles WHERE tenant_id = :tid"), {"tid": tid}
                )
                await conn.execute(text("DELETE FROM users WHERE tenant_id = :tid"), {"tid": tid})
                await conn.execute(text("DELETE FROM tenants WHERE id = :tid"), {"tid": tid})
        await admin_engine.dispose()
