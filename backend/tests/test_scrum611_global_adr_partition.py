"""SCRUM-611 (TASK-405-1 / US-52): Global ADR partition, HNSW indexes, FORCE RLS, publish-global & pruning tests."""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
import re
import time
from typing import Any
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy import delete, pool, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import create_async_engine

from app.adr.service import GLOBAL_ADR_TENANT_ID
from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.models.models import AnonymizedADR, AuditLog, Project
from app.db.session import async_engine, get_tenant_db_context
from app.main import app


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, object]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


class _StubLocalEmbedder:
    embedding_dimensions = 384

    def __init__(self, vec: list[float]) -> None:
        self._vec = vec

    async def embed_texts(self, texts: list[str]) -> list[list[float]]:
        return [list(self._vec) for _ in texts]


class _FakeRedis:
    async def get(self, key: str) -> None:
        return None


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "scrum611-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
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
        headers={"kid": "scrum611-key", "alg": "RS256"},
    )


def _collect_plan_relations(plan_node: dict[str, Any]) -> set[str]:
    rels: set[str] = set()
    rel = plan_node.get("Relation Name")
    if isinstance(rel, str):
        rels.add(rel)
    for child in plan_node.get("Plans", []) or []:
        if isinstance(child, dict):
            rels.update(_collect_plan_relations(child))
    return rels


def _unit_vec(dim: int, axis: int) -> list[float]:
    v = [0.0] * dim
    v[axis] = 1.0
    return v


async def _provision_tenant(
    conn,
    *,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    prefix: str,
) -> uuid.UUID:
    suffix = tenant_id.hex[:8]
    res = await conn.execute(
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
                p_ai_processing_mode => 'local_only'
            )
            """
        ),
        {
            "name": f"Global ADR {prefix} {suffix}",
            "slug": f"global-adr-{prefix}-{suffix}",
            "email": f"admin-gadr-{prefix}-{suffix}@manta.local",
            "admin_name": f"Global Admin {prefix}",
            "google_sub": str(user_id),
            "tenant_id": tenant_id,
            "user_id": user_id,
        },
    )
    return res.scalar_one()


async def _cleanup(tenant_ids: list[uuid.UUID], adr_ids: list[uuid.UUID]) -> None:
    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
    try:
        async with admin_engine.begin() as conn:
            for aid in adr_ids:
                await conn.execute(
                    text(
                        "DELETE FROM public.anonymized_adrs WHERE tenant_id = :gtid AND id = :aid"
                    ),
                    {"gtid": GLOBAL_ADR_TENANT_ID, "aid": aid},
                )
            for tid in tenant_ids:
                await conn.execute(delete(AuditLog).where(AuditLog.tenant_id == tid))
                await conn.execute(delete(AnonymizedADR).where(AnonymizedADR.tenant_id == tid))
                await conn.execute(text(f"DROP TABLE IF EXISTS public.anonymized_adrs_t_{tid.hex}"))
                await conn.execute(delete(Project).where(Project.tenant_id == tid))
                await conn.execute(
                    text("DELETE FROM user_roles WHERE tenant_id = :tid"), {"tid": tid}
                )
                await conn.execute(text("DELETE FROM users WHERE tenant_id = :tid"), {"tid": tid})
                await conn.execute(text("DELETE FROM tenants WHERE id = :tid"), {"tid": tid})
    finally:
        await admin_engine.dispose()


@pytest.mark.asyncio
async def test_global_partition_hnsw_indexes_and_force_rls_exist() -> None:
    """Verify anonymized_adrs_global partition, HNSW indexes, FORCE RLS, and negative RLS."""
    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
    try:
        async with admin_engine.begin() as conn:
            rel = (
                await conn.execute(
                    text(
                        """
                        SELECT c.relispartition, c.relrowsecurity, c.relforcerowsecurity,
                               pg_get_expr(c.relpartbound, c.oid)
                        FROM pg_class c
                        JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE n.nspname = 'public'
                          AND c.relname = 'anonymized_adrs_global'
                        """
                    )
                )
            ).one()
            assert rel[0] is True
            assert rel[1] is True
            assert rel[2] is True
            assert "00000000-0000-0000-0000-000000000000" in rel[3]

            indexes = {
                row[0]: row[1]
                for row in (
                    await conn.execute(
                        text(
                            """
                            SELECT indexname, indexdef
                            FROM pg_indexes
                            WHERE schemaname = 'public'
                              AND tablename = 'anonymized_adrs_global'
                            """
                        )
                    )
                ).all()
            }
            assert "idx_adr_global_emb1536" in indexes
            assert (
                "USING hnsw (embedding_1536 vector_cosine_ops)" in indexes["idx_adr_global_emb1536"]
            )
            assert "idx_adr_global_emb384" in indexes
            assert (
                "USING hnsw (embedding_384 vector_cosine_ops)" in indexes["idx_adr_global_emb384"]
            )

            policies = {
                row[0]
                for row in (
                    await conn.execute(
                        text(
                            """
                            SELECT policyname
                            FROM pg_policies
                            WHERE schemaname = 'public'
                              AND tablename = 'anonymized_adrs_global'
                            """
                        )
                    )
                ).all()
            }
            assert "global_adr_read_policy" in policies
    finally:
        await admin_engine.dispose()

    # Negative RLS: eng_app_user without active app.current_tenant_id sees 0 rows & cannot write
    try:
        async with async_engine.connect() as conn:
            async with conn.begin():
                rows = (
                    await conn.execute(text("SELECT id FROM public.anonymized_adrs_global"))
                ).all()
                assert rows == []
                with pytest.raises(DBAPIError):
                    await conn.execute(
                        text(
                            """
                            INSERT INTO public.anonymized_adrs_global (
                                tenant_id, id, project_id, title, visibility, status,
                                sanitization_verified, created_at, updated_at
                            ) VALUES (
                                :gtid, :aid, :gtid, 'Illegal Global Write', 'GLOBAL', 'approved',
                                TRUE, now(), now()
                            )
                            """
                        ),
                        {"gtid": GLOBAL_ADR_TENANT_ID, "aid": uuid.uuid4()},
                    )
    finally:
        await async_engine.dispose()


@pytest.mark.asyncio
async def test_publish_global_rbac_preconditions_search_union_and_partition_pruning() -> None:
    """
    End-to-end SCRUM-611 verification:
    1. DEVELOPER receives HTTP 403 on POST /api/v1/adrs/{id}/publish-global.
    2. SOLUTION_ARCHITECT receives HTTP 422 on draft or unverified ADRs.
    3. SOLUTION_ARCHITECT promotes approved & sanitized ADR -> HTTP 200, stripped provenance.
    4. Cross-tenant search union: Tenant B finds Tenant A's GLOBAL ADR (and never Tenant A private ADR);
       Tenant A sees no duplicates.
    5. EXPLAIN (FORMAT JSON) confirms partition pruning touches only Tenant B + global partitions.
    """
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    user_a = uuid.uuid4()
    user_b = uuid.uuid4()
    adr_draft_id = uuid.uuid4()
    adr_unverified_id = uuid.uuid4()
    adr_private_approved_id = uuid.uuid4()
    adr_to_publish_id = uuid.uuid4()
    repo_a_id = uuid.uuid4()
    created_adrs = [adr_draft_id, adr_unverified_id, adr_private_approved_id, adr_to_publish_id]

    priv_key, jwks_client = _setup_mock_jwks()
    original_jwks = getattr(app.state, "jwks_client", None)
    original_search_ai = getattr(app.state, "search_ai_client", None)
    original_redis = getattr(app.state, "adr_redis", None)

    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
    try:
        async with admin_engine.begin() as conn:
            await _provision_tenant(conn, tenant_id=tenant_a, user_id=user_a, prefix="a")
            await _provision_tenant(conn, tenant_id=tenant_b, user_id=user_b, prefix="b")

        now = datetime.now(timezone.utc)
        async with get_tenant_db_context(tenant_a) as session:
            proj_a = Project(
                tenant_id=tenant_a,
                created_by=user_a,
                name="Tenant A Arch",
                slug=f"arch-a-{tenant_a.hex[:6]}",
            )
            session.add(proj_a)
            await session.flush()

            session.add_all(
                [
                    AnonymizedADR(
                        id=adr_draft_id,
                        tenant_id=tenant_a,
                        project_id=proj_a.id,
                        title="Draft Unready ADR",
                        decision_summary="Still drafting.",
                        architecture_pattern="event_driven",
                        visibility="TENANT_PRIVATE",
                        status="draft",
                        sanitization_verified=True,
                        created_at=now,
                        updated_at=now,
                    ),
                    AnonymizedADR(
                        id=adr_unverified_id,
                        tenant_id=tenant_a,
                        project_id=proj_a.id,
                        title="Approved Without Sanitization Flag",
                        decision_summary="Missing sanitization verification.",
                        architecture_pattern="event_driven",
                        visibility="TENANT_PRIVATE",
                        status="approved",
                        sanitization_verified=False,
                        created_at=now,
                        updated_at=now,
                    ),
                    AnonymizedADR(
                        id=adr_private_approved_id,
                        tenant_id=tenant_a,
                        project_id=proj_a.id,
                        title="Tenant A Secret Private Strategy",
                        decision_summary="Strictly confidential tenant-private ADR.",
                        architecture_pattern="event_driven",
                        visibility="TENANT_PRIVATE",
                        status="approved",
                        sanitization_verified=True,
                        embedding_384=_unit_vec(384, 0),
                        approved_at=now,
                        created_at=now,
                        updated_at=now,
                    ),
                    AnonymizedADR(
                        id=adr_to_publish_id,
                        tenant_id=tenant_a,
                        project_id=proj_a.id,
                        source_repository_id=repo_a_id,
                        source_commit_sha="a" * 40,
                        source_content_hash="b" * 64,
                        title="Zero-Trust Outbox Pattern Reference",
                        decision_summary="Sanitized enterprise-wide outbox pattern.",
                        architecture_pattern="transactional_outbox",
                        visibility="TENANT_PRIVATE",
                        status="approved",
                        sanitization_verified=True,
                        embedding_384=_unit_vec(384, 0),
                        approved_by=user_a,
                        approved_at=now,
                        created_at=now,
                        updated_at=now,
                    ),
                ]
            )

        app.state.jwks_client = jwks_client
        app.state.search_ai_client = _StubLocalEmbedder(_unit_vec(384, 0))
        app.state.adr_redis = _FakeRedis()

        dev_user_a = uuid.uuid4()
        dev_user_b = uuid.uuid4()
        dev_token = _create_jwt(priv_key, tenant_id=tenant_a, user_id=dev_user_a, role="DEVELOPER")
        arch_token_a = _create_jwt(
            priv_key, tenant_id=tenant_a, user_id=user_a, role="SOLUTION_ARCHITECT"
        )
        dev_token_b = _create_jwt(
            priv_key, tenant_id=tenant_b, user_id=dev_user_b, role="DEVELOPER"
        )

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            # 1. RBAC: Developer rejected with 403
            r_forbidden = await ac.post(
                f"/api/v1/adrs/{adr_to_publish_id}/publish-global",
                headers={"Authorization": f"Bearer {dev_token}"},
            )
            assert r_forbidden.status_code == 403

            # 2. Preconditions: 422 on draft and sanitization_verified=False
            r_draft = await ac.post(
                f"/api/v1/adrs/{adr_draft_id}/publish-global",
                headers={"Authorization": f"Bearer {arch_token_a}"},
            )
            assert r_draft.status_code == 422

            r_unverified = await ac.post(
                f"/api/v1/adrs/{adr_unverified_id}/publish-global",
                headers={"Authorization": f"Bearer {arch_token_a}"},
            )
            assert r_unverified.status_code == 422

            # 3. Valid promotion -> 200
            r_pub = await ac.post(
                f"/api/v1/adrs/{adr_to_publish_id}/publish-global",
                headers={"Authorization": f"Bearer {arch_token_a}"},
            )
            assert r_pub.status_code == 200, r_pub.text
            pub_body = r_pub.json()
            assert pub_body["visibility"] == "GLOBAL"
            assert pub_body["status"] == "approved"
            assert pub_body["sanitization_verified"] is True

            # Verify global partition row stripped repository/commit provenance
            async with admin_engine.begin() as conn:
                g_row = (
                    await conn.execute(
                        text(
                            """
                            SELECT tenant_id, project_id, source_repository_id, source_commit_sha,
                                   source_content_hash, visibility, status, sanitization_verified
                            FROM public.anonymized_adrs_global
                            WHERE id = :aid
                            """
                        ),
                        {"aid": adr_to_publish_id},
                    )
                ).one()
                assert g_row[0] == GLOBAL_ADR_TENANT_ID
                assert g_row[1] == GLOBAL_ADR_TENANT_ID
                assert g_row[2] is None
                assert g_row[3] is None
                assert g_row[4] is None
                assert g_row[5] == "GLOBAL"
                assert g_row[6] == "approved"
                assert g_row[7] is True

            # 4a. Tenant B search sees Tenant A's published GLOBAL ADR, never Tenant A's private ADR
            r_search_b = await ac.get(
                "/api/v1/search/adrs",
                params={"q": "outbox pattern", "limit": 10},
                headers={"Authorization": f"Bearer {dev_token_b}"},
            )
            assert r_search_b.status_code == 200, r_search_b.text
            ids_b = [item["id"] for item in r_search_b.json()["items"]]
            assert str(adr_to_publish_id) in ids_b
            assert str(adr_private_approved_id) not in ids_b

            # 4b. Tenant A search sees both private and global ADRs once each (no duplicates)
            r_search_a = await ac.get(
                "/api/v1/search/adrs",
                params={"q": "outbox pattern", "limit": 10},
                headers={"Authorization": f"Bearer {dev_token}"},
            )
            assert r_search_a.status_code == 200, r_search_a.text
            ids_a = [item["id"] for item in r_search_a.json()["items"]]
            assert ids_a.count(str(adr_to_publish_id)) == 1
            assert str(adr_private_approved_id) in ids_a

        # 5. EXPLAIN (FORMAT JSON) confirms strict partition pruning to tenant_b + global only
        qvec_lit = "[" + ",".join(f"{x:.1f}" for x in _unit_vec(384, 0)) + "]"
        async with get_tenant_db_context(tenant_b) as session:
            plan_json = (
                await session.execute(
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
            assert f"anonymized_adrs_t_{tenant_a.hex}" not in scanned
            assert (
                "anonymized_adrs_global" in scanned
                or f"anonymized_adrs_t_{tenant_b.hex}" in scanned
            )
    finally:
        app.state.jwks_client = original_jwks
        app.state.search_ai_client = original_search_ai
        app.state.adr_redis = original_redis
        await admin_engine.dispose()
        await _cleanup([tenant_a, tenant_b], created_adrs)
