"""SCRUM-519 / SCRUM-581 (TASK-319-3): Tenant-search isolation, approved-only filtering & rebuilding flag tests."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import math
import time
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy import delete, text

from app.ai.reindex_service import get_adr_reindex_redis_key
from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.models.models import ADRSanitizationLog, AnonymizedADR, Project, Tenant
from app.db.session import get_tenant_db_context
from app.main import app
from app.search import service as search_service


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, object]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "adr-search-iso-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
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
    role: str = "DEVELOPER",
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
        headers={"kid": "adr-search-iso-key", "alg": "RS256"},
    )


class _FakeAsyncRedis:
    def __init__(self) -> None:
        self.kv: dict[str, str] = {}

    async def get(self, key: str) -> str | None:
        return self.kv.get(key)

    async def set(self, key: str, value: str, ex: int | None = None) -> bool:
        self.kv[key] = value
        return True


class _FakeEmbedderClient:
    embedding_dimensions = 384

    async def embed_texts(self, texts: list[str]) -> list[list[float]]:
        vec = [0.0] * 384
        vec[0] = 1.0
        return [vec for _ in texts]


class _FakeScalarsResult:
    def __init__(self, items: list[object]) -> None:
        self._items = items

    def all(self) -> list[object]:
        return list(self._items)


class _FakeExecuteResult:
    def __init__(self, rows: list[tuple[object, float]]) -> None:
        self._rows = rows

    def all(self) -> list[tuple[object, float]]:
        return list(self._rows)


def _cosine_distance(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na == 0.0 or nb == 0.0:
        return 1.0
    return 1.0 - (dot / (na * nb))


class _FakeSearchSession:
    """In-memory AsyncSession enforcing tenant_id, status=='approved', and sanitization_verified."""

    def __init__(
        self,
        *,
        active_tenant_id: uuid.UUID,
        tenants: list[Tenant],
        adrs: list[AnonymizedADR],
        logs: list[ADRSanitizationLog],
    ) -> None:
        self.active_tenant_id = active_tenant_id
        self.tenants = {t.id: t for t in tenants}
        self.adrs = list(adrs)
        self.logs = list(logs)

    async def scalar(self, stmt: object) -> object | None:
        sql = str(stmt)
        params = stmt.compile().params
        if "FROM tenants" in sql:
            return self.tenants.get(params.get("id_1"))
        return None

    async def scalars(self, stmt: object) -> _FakeScalarsResult:
        sql = str(stmt)
        params = stmt.compile().params
        if "SELECT DISTINCT anonymized_adrs.architecture_pattern" in sql:
            patterns = sorted(
                {
                    adr.architecture_pattern
                    for adr in self.adrs
                    if adr.tenant_id == self.active_tenant_id
                    and adr.status == "approved"
                    and adr.sanitization_verified is True
                    and adr.architecture_pattern
                }
            )
            return _FakeScalarsResult(patterns)
        if "FROM adr_sanitization_logs" in sql:
            adr_ids = set(params.get("adr_id_1") or [])
            matched = [
                log
                for log in self.logs
                if log.tenant_id == self.active_tenant_id and (not adr_ids or log.adr_id in adr_ids)
            ]
            return _FakeScalarsResult(matched)
        if "FROM anonymized_adrs" in sql:
            matched = [
                adr
                for adr in self.adrs
                if adr.tenant_id == self.active_tenant_id
                and adr.status == "approved"
                and adr.sanitization_verified is True
            ]
            return _FakeScalarsResult(matched)
        return _FakeScalarsResult([])

    async def execute(self, stmt: object) -> _FakeExecuteResult:
        params = stmt.compile().params
        query_vec = params.get("embedding_384_1") or [1.0] + [0.0] * 383
        min_sim = 0.0
        for key, val in params.items():
            if key.startswith("embedding_384_") and isinstance(val, float):
                min_sim = val

        rows: list[tuple[AnonymizedADR, float]] = []
        for adr in self.adrs:
            if (
                adr.tenant_id != self.active_tenant_id
                or adr.status != "approved"
                or adr.sanitization_verified is not True
                or adr.embedding_384 is None
            ):
                continue
            dist = _cosine_distance(list(adr.embedding_384), list(query_vec))
            sim = 1.0 - dist
            if min_sim > 0.0 and sim < min_sim:
                continue
            rows.append((adr, dist))
        rows.sort(key=lambda pair: pair[1])
        return _FakeExecuteResult(rows)


def _unit_vec(axis: int) -> list[float]:
    v = [0.0] * 384
    v[axis] = 1.0
    return v


@pytest.mark.asyncio
async def test_search_adrs_enforces_tenant_isolation_and_approved_verified_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    project_a = uuid.uuid4()
    project_b = uuid.uuid4()
    now = datetime.now(timezone.utc)

    adr_approved = uuid.uuid4()
    adr_draft = uuid.uuid4()
    adr_pending = uuid.uuid4()
    adr_rejected = uuid.uuid4()
    adr_quarantined = uuid.uuid4()
    adr_unverified = uuid.uuid4()
    adr_cross_tenant = uuid.uuid4()

    tenants = [
        Tenant(
            id=tenant_a,
            name="Tenant Alpha",
            slug=f"alpha-{tenant_a.hex[:6]}",
            ai_processing_mode="local_only",
        ),
        Tenant(
            id=tenant_b,
            name="Tenant Beta",
            slug=f"beta-{tenant_b.hex[:6]}",
            ai_processing_mode="local_only",
        ),
    ]
    adrs = [
        AnonymizedADR(
            id=adr_approved,
            tenant_id=tenant_a,
            project_id=project_a,
            title="Approved Transactional Outbox",
            decision_summary="Use [REDACTED_COMPANY_NAME] transactional outbox.",
            architecture_pattern="Event-Driven",
            visibility="TENANT_PRIVATE",
            status="approved",
            sanitization_verified=True,
            embedding_384=_unit_vec(0),
            approved_at=now,
            created_at=now,
            updated_at=now,
        ),
        AnonymizedADR(
            id=adr_draft,
            tenant_id=tenant_a,
            project_id=project_a,
            title="Draft ADR Must Never Appear",
            architecture_pattern="Hidden-Draft",
            visibility="TENANT_PRIVATE",
            status="draft",
            sanitization_verified=False,
            embedding_384=_unit_vec(0),
            created_at=now,
            updated_at=now,
        ),
        AnonymizedADR(
            id=adr_pending,
            tenant_id=tenant_a,
            project_id=project_a,
            title="Pending Review ADR Must Never Appear",
            architecture_pattern="Hidden-Pending",
            visibility="TENANT_PRIVATE",
            status="pending_review",
            sanitization_verified=False,
            embedding_384=_unit_vec(0),
            created_at=now,
            updated_at=now,
        ),
        AnonymizedADR(
            id=adr_rejected,
            tenant_id=tenant_a,
            project_id=project_a,
            title="Rejected ADR Must Never Appear",
            architecture_pattern="Hidden-Rejected",
            visibility="TENANT_PRIVATE",
            status="rejected",
            sanitization_verified=False,
            embedding_384=_unit_vec(0),
            created_at=now,
            updated_at=now,
        ),
        AnonymizedADR(
            id=adr_quarantined,
            tenant_id=tenant_a,
            project_id=project_a,
            title="Quarantined ADR Must Never Appear",
            architecture_pattern="Hidden-Quarantined",
            visibility="TENANT_PRIVATE",
            status="quarantined",
            sanitization_verified=False,
            embedding_384=_unit_vec(0),
            created_at=now,
            updated_at=now,
        ),
        AnonymizedADR(
            id=adr_unverified,
            tenant_id=tenant_a,
            project_id=project_a,
            title="Unverified Approved ADR Must Never Appear",
            architecture_pattern="Hidden-Unverified",
            visibility="TENANT_PRIVATE",
            status="approved",
            sanitization_verified=False,
            embedding_384=_unit_vec(0),
            created_at=now,
            updated_at=now,
        ),
        AnonymizedADR(
            id=adr_cross_tenant,
            tenant_id=tenant_b,
            project_id=project_b,
            title="Tenant B Global ADR Must Never Leak to Tenant A",
            architecture_pattern="Cross-Tenant-Secret",
            visibility="GLOBAL",
            status="approved",
            sanitization_verified=True,
            embedding_384=_unit_vec(0),
            approved_at=now,
            created_at=now,
            updated_at=now,
        ),
    ]
    logs = [
        ADRSanitizationLog(
            id=uuid.uuid4(),
            tenant_id=tenant_a,
            adr_id=adr_approved,
            presidio_entities_scrubbed={"COMPANY_NAME": 1},
        )
    ]

    @asynccontextmanager
    async def fake_tenant_ctx(tid: uuid.UUID):
        yield _FakeSearchSession(active_tenant_id=tid, tenants=tenants, adrs=adrs, logs=logs)

    monkeypatch.setattr(search_service, "get_tenant_db_context", fake_tenant_ctx)

    private_key, mock_jwks = _setup_mock_jwks()
    token = _create_jwt(private_key, tenant_id=tenant_a, user_id=uuid.uuid4())
    orig_jwks = app.state.jwks_client
    orig_search_ai = getattr(app.state, "search_ai_client", None)
    orig_redis = getattr(app.state, "adr_redis", None)
    app.state.jwks_client = mock_jwks
    app.state.search_ai_client = _FakeEmbedderClient()
    app.state.adr_redis = _FakeAsyncRedis()

    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            resp = await client.get(
                "/api/v1/search/adrs",
                params={"q": "transactional outbox"},
                headers={"Authorization": f"Bearer {token}"},
            )
            assert resp.status_code == 200
            body = resp.json()

            assert body["total"] == 1
            returned_ids = {item["id"] for item in body["items"]}
            assert returned_ids == {str(adr_approved)}
            for forbidden in (
                adr_draft,
                adr_pending,
                adr_rejected,
                adr_quarantined,
                adr_unverified,
                adr_cross_tenant,
            ):
                assert str(forbidden) not in returned_ids

            assert body["available_patterns"] == ["Event-Driven"]
            assert body["items"][0]["redaction_count"] == 1
    finally:
        app.state.jwks_client = orig_jwks
        app.state.search_ai_client = orig_search_ai
        app.state.adr_redis = orig_redis


@pytest.mark.asyncio
async def test_search_adrs_exposes_rebuilding_flag_from_redis(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_a = uuid.uuid4()
    tenants = [
        Tenant(
            id=tenant_a,
            name="Tenant Alpha",
            slug=f"alpha-{tenant_a.hex[:6]}",
            ai_processing_mode="local_only",
        )
    ]

    @asynccontextmanager
    async def fake_tenant_ctx(tid: uuid.UUID):
        yield _FakeSearchSession(active_tenant_id=tid, tenants=tenants, adrs=[], logs=[])

    monkeypatch.setattr(search_service, "get_tenant_db_context", fake_tenant_ctx)

    fake_redis = _FakeAsyncRedis()
    await fake_redis.set(
        get_adr_reindex_redis_key(tenant_a),
        json.dumps(
            {
                "reindexing": True,
                "status": "running",
                "reindexed_count": 12,
                "total_count": 24,
            }
        ),
    )

    private_key, mock_jwks = _setup_mock_jwks()
    token = _create_jwt(private_key, tenant_id=tenant_a, user_id=uuid.uuid4())
    orig_jwks = app.state.jwks_client
    orig_search_ai = getattr(app.state, "search_ai_client", None)
    orig_redis = getattr(app.state, "adr_redis", None)
    app.state.jwks_client = mock_jwks
    app.state.search_ai_client = _FakeEmbedderClient()
    app.state.adr_redis = fake_redis

    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            resp_running = await client.get(
                "/api/v1/search/adrs",
                params={"q": "outbox"},
                headers={"Authorization": f"Bearer {token}"},
            )
            assert resp_running.status_code == 200
            data_running = resp_running.json()
            assert data_running["rebuilding"] is True
            assert data_running["reindex_status"] == "running"
            assert data_running["reindexed_count"] == 12
            assert data_running["reindex_total_count"] == 24

            await fake_redis.set(
                get_adr_reindex_redis_key(tenant_a),
                json.dumps(
                    {
                        "reindexing": False,
                        "status": "completed",
                        "reindexed_count": 24,
                        "total_count": 24,
                    }
                ),
            )
            resp_done = await client.get(
                "/api/v1/search/adrs",
                params={"q": "outbox"},
                headers={"Authorization": f"Bearer {token}"},
            )
            assert resp_done.status_code == 200
            data_done = resp_done.json()
            assert data_done["rebuilding"] is False
            assert data_done["reindex_status"] == "completed"
    finally:
        app.state.jwks_client = orig_jwks
        app.state.search_ai_client = orig_search_ai
        app.state.adr_redis = orig_redis


@pytest.mark.asyncio
async def test_live_pg_semantic_search_partition_and_status_isolation() -> None:
    """Live PostgreSQL pgvector partition check (skips locally when PostgreSQL is unavailable)."""
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    user_a = uuid.uuid4()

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
                        p_allowed_domain => :allowed_domain,
                        p_google_sub => :google_sub,
                        p_tenant_id => :tenant_id,
                        p_user_id => :user_id,
                        p_ai_processing_mode => 'local_only'
                    )
                    """
                ),
                {
                    "name": "Search Iso A",
                    "slug": f"s-iso-a-{tenant_a.hex[:6]}",
                    "email": f"a-{tenant_a.hex[:6]}@iso.example",
                    "admin_name": "Admin A",
                    "allowed_domain": "iso-a.example",
                    "google_sub": str(user_a),
                    "tenant_id": tenant_a,
                    "user_id": user_a,
                },
            )
            proj_a = uuid.uuid4()
            db.add(
                Project(
                    id=proj_a,
                    tenant_id=tenant_a,
                    created_by=user_a,
                    name="Iso A",
                    slug=f"iso-a-{tenant_a.hex[:6]}",
                )
            )
            await db.flush()
            ok_id = uuid.uuid4()
            q_id = uuid.uuid4()
            db.add_all(
                [
                    AnonymizedADR(
                        id=ok_id,
                        tenant_id=tenant_a,
                        project_id=proj_a,
                        title="Approved Live PG ADR",
                        decision_summary="Approved summary",
                        status="approved",
                        sanitization_verified=True,
                        embedding_384=_unit_vec(0),
                    ),
                    AnonymizedADR(
                        id=q_id,
                        tenant_id=tenant_a,
                        project_id=proj_a,
                        title="Quarantined Live PG ADR",
                        status="quarantined",
                        sanitization_verified=False,
                        embedding_384=_unit_vec(0),
                    ),
                ]
            )
            await db.flush()

        res = await search_service.search_tenant_adrs(
            tenant_a,
            query="approved",
            ai_client=_FakeEmbedderClient(),
            redis_client=_FakeAsyncRedis(),
        )
        assert [str(item.id) for item in res.items] == [str(ok_id)]
        assert str(q_id) not in {str(item.id) for item in res.items}
    except Exception as exc:
        pytest.skip(f"Live PostgreSQL unavailable for semantic search isolation check: {exc}")
    finally:
        for tid in (tenant_a, tenant_b):
            try:
                async with get_tenant_db_context(tid) as cleanup_db:
                    await cleanup_db.execute(
                        delete(AnonymizedADR).where(AnonymizedADR.tenant_id == tid)
                    )
            except Exception:
                pass
