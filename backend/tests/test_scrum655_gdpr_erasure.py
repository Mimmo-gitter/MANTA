"""SCRUM-655 (TASK-417-1): GDPR Article 17 Contributor Erasure & Downstream Purge."""

from __future__ import annotations

from collections import defaultdict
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
from sqlalchemy import delete, pool, select, text
from sqlalchemy.ext.asyncio import create_async_engine

from app.ai.reindex_service import ADR_REEMBED_JOB_TYPE
from app.auth.jwks import JWKSClient
from app.auth.permissions import FORBIDDEN_RESPONSE
from app.compliance.service import (
    COMPLIANCE_DESTROY_SALT_JOB_TYPE,
    DELETED_SENTINEL,
    KMSUnavailableError,
)
from app.config import settings
from app.db.models.models import (
    ADRSource,
    AnonymizedADR,
    AuditLog,
    Contributor,
    ContributorPseudonymSalt,
    GithubDiscordMapping,
    GithubSlackMapping,
    MetricSnapshot,
    Project,
    Repository,
    Tenant,
    User,
)
from app.db.session import get_tenant_db_context
from app.integrations.crypto import encryption_service
from app.main import app
from app.outbox.relay import build_stream_key
from workers.worker import QUEUE_HIGH, WorkerSettings, dispatch_worker_job


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


async def _provision_tenant(
    session, *, tenant_id: uuid.UUID, user_id: uuid.UUID, email: str, sub: str, prefix: str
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
            "name": f"{prefix} Tenant {suffix}",
            "slug": f"{prefix.lower()}-{suffix}",
            "email": email,
            "admin_name": f"{prefix} Admin",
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
            await conn.execute(delete(MetricSnapshot).where(MetricSnapshot.tenant_id == tenant_id))
            await conn.execute(
                delete(GithubDiscordMapping).where(GithubDiscordMapping.tenant_id == tenant_id)
            )
            await conn.execute(
                delete(GithubSlackMapping).where(GithubSlackMapping.tenant_id == tenant_id)
            )
            await conn.execute(
                delete(ContributorPseudonymSalt).where(
                    ContributorPseudonymSalt.tenant_id == tenant_id
                )
            )
            await conn.execute(delete(Contributor).where(Contributor.tenant_id == tenant_id))
            await conn.execute(delete(Repository).where(Repository.tenant_id == tenant_id))
            await conn.execute(delete(Project).where(Project.tenant_id == tenant_id))
            await conn.execute(delete(User).where(User.tenant_id == tenant_id))
            await conn.execute(delete(Tenant).where(Tenant.id == tenant_id))
    finally:
        await engine.dispose()


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, Any]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


class _FakeComplianceRedis:
    def __init__(self) -> None:
        self.lists: dict[str, list[str]] = defaultdict(list)
        self.streams: dict[str, list[tuple[str, dict[str, str]]]] = defaultdict(list)

    async def rpush(self, key: str, value: str) -> int:
        self.lists[key].append(value)
        return len(self.lists[key])

    async def scan_iter(self, match: str = "*"):
        prefix = match.rstrip("*")
        for k in list(self.streams.keys()):
            if k.startswith(prefix):
                yield k

    async def xrange(self, key: str, _min: str, _max: str) -> list[tuple[str, dict[str, str]]]:
        return list(self.streams.get(key, []))

    async def xdel(self, key: str, *entry_ids: str) -> int:
        before = len(self.streams.get(key, []))
        id_set = set(entry_ids)
        self.streams[key] = [e for e in self.streams.get(key, []) if e[0] not in id_set]
        return before - len(self.streams[key])


@pytest.fixture
def auth_ctx():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "s655-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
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
    return jwt.encode(claims, private_key, algorithm="RS256", headers={"kid": "s655-key"})


@pytest.mark.asyncio
async def test_full_gdpr_anonymize_contributor_pipeline_and_rbac(auth_ctx):
    tenant_id = uuid.uuid4()
    admin_id = uuid.uuid4()
    user_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    adr_id = uuid.uuid4()
    pseudonym_id = f"pseudo-{tenant_id.hex}"
    now = datetime.now(timezone.utc)

    fake_redis = _FakeComplianceRedis()
    stream_key = build_stream_key(tenant_id)
    fake_redis.streams[stream_key] = [
        ("1000-0", {"payload": f'{{"author":"janedoe","pseudonym":"{pseudonym_id}"}}'}),
        ("1001-0", {"payload": '{"author":"unrelated-user"}'}),
    ]
    orig_redis = getattr(app.state, "compliance_redis", None)
    app.state.compliance_redis = fake_redis

    async with get_tenant_db_context(tenant_id) as db:
        await _provision_tenant(
            db,
            tenant_id=tenant_id,
            user_id=admin_id,
            email=f"admin-{tenant_id.hex[:6]}@gdpr.local",
            sub=f"sub-admin-{tenant_id.hex[:6]}",
            prefix="GDPR",
        )
        db.add(
            User(
                id=user_id,
                tenant_id=tenant_id,
                email="jane.doe@client.com",
                full_name="Jane Doe",
                google_sub=f"sub-jane-{tenant_id.hex[:6]}",
                github_handle="janedoe",
                role="DEVELOPER",
                is_active=True,
            )
        )
        await db.flush()
        db.add(
            Project(
                id=project_id,
                tenant_id=tenant_id,
                name="GDPR Project",
                slug=f"proj-{tenant_id.hex[:8]}",
            )
        )
        await db.flush()
        db.add(
            Repository(
                id=repo_id,
                tenant_id=tenant_id,
                project_id=project_id,
                external_repo_id=int(tenant_id.int % 1_000_000_000),
                full_name="acme/gdpr-repo",
            )
        )
        await db.flush()
        db.add(
            Contributor(
                pseudonym_id=pseudonym_id,
                tenant_id=tenant_id,
                provider="github",
                external_actor_id="424242",
                raw_name=encryption_service.encrypt("Jane Doe"),
                raw_email=encryption_service.encrypt("jane.doe@client.com"),
                raw_handle="janedoe",
                salt_secret=encryption_service.encrypt("a" * 64),
                is_erased=False,
            )
        )
        db.add(
            ContributorPseudonymSalt(
                tenant_id=tenant_id,
                user_id=user_id,
                salt_vault_ref="kms://vault/salts/jane-doe",
                pseudonym_hash=pseudonym_id,
                is_erased=False,
            )
        )
        db.add(
            GithubDiscordMapping(
                tenant_id=tenant_id,
                github_login="JaneDoe",
                discord_user_id="998877665544",
            )
        )
        db.add(
            GithubSlackMapping(
                tenant_id=tenant_id,
                github_login="janedoe",
                slack_user_id="U12345678",
            )
        )
        db.add_all(
            [
                MetricSnapshot(
                    tenant_id=tenant_id,
                    project_id=project_id,
                    metric=f"contributor:{pseudonym_id}:pr_count",
                    granularity="daily",
                    period_start=now,
                    value=3.0,
                ),
                MetricSnapshot(
                    tenant_id=tenant_id,
                    project_id=project_id,
                    metric="dora.deployment_frequency",
                    granularity="daily",
                    period_start=now,
                    value=5.0,
                ),
            ]
        )
        db.add(
            AnonymizedADR(
                id=adr_id,
                tenant_id=tenant_id,
                project_id=project_id,
                title="Auth design by Jane Doe",
                decision_summary="Reviewed by jane.doe@client.com for OAuth flow",
                architecture_pattern="oidc",
                visibility="TENANT_PRIVATE",
                status="approved",
                sanitization_verified=True,
                embedding_384=[0.1] * 384,
            )
        )
        db.add(
            ADRSource(
                tenant_id=tenant_id,
                project_id=project_id,
                repository_id=repo_id,
                adr_id=adr_id,
                file_path="docs/adr/001.md",
                commit_sha="b" * 40,
                raw_markdown="Author: Jane Doe <jane.doe@client.com>",
                content_hash="c" * 64,
            )
        )
        await db.flush()

    admin_tok = _make_jwt(
        auth_ctx,
        tenant_id=tenant_id,
        role="TENANT_ADMIN",
        sub=f"sub-admin-{tenant_id.hex[:6]}",
        email=f"admin-{tenant_id.hex[:6]}@gdpr.local",
    )
    dev_tok = _make_jwt(
        auth_ctx,
        tenant_id=tenant_id,
        role="DEVELOPER",
        sub=f"sub-jane-{tenant_id.hex[:6]}",
        email="jane.doe@client.com",
    )

    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            # 1. DEVELOPER receives HTTP 403
            r_dev = await ac.post(
                "/api/v1/compliance/anonymize-contributor",
                json={"pseudonym_id": pseudonym_id},
                headers={"Authorization": f"Bearer {dev_tok}"},
            )
            assert r_dev.status_code == 403
            assert r_dev.json() == FORBIDDEN_RESPONSE

            # 2. TENANT_ADMIN executes GDPR Art. 17 anonymization
            r_ok = await ac.post(
                "/api/v1/compliance/anonymize-contributor",
                json={"pseudonym_id": pseudonym_id, "reason": "Right to be forgotten"},
                headers={"Authorization": f"Bearer {admin_tok}"},
            )
            assert r_ok.status_code == 200, r_ok.text
            body = r_ok.json()
            assert body["status"] == "ERASED"
            assert body["salt_destroyed"] is True
            assert body["salt_destruction_queued"] is False
            assert body["postgres_pii_overwritten"] is True
            assert body["discord_mappings_scrubbed"] == 1
            assert body["slack_mappings_scrubbed"] == 1
            assert body["metric_snapshots_unlinked"] == 1
            assert body["vectors_purged"] == 1
            assert body["redis_entries_trimmed"] == 1
            assert body["reembed_jobs_queued"] == 1
            assert body["audit_log_id"] is not None

        # Verify PostgreSQL side-effects
        async with get_tenant_db_context(tenant_id) as db:
            c_row = await db.scalar(
                select(Contributor).where(Contributor.pseudonym_id == pseudonym_id)
            )
            assert c_row is not None
            assert c_row.is_erased is True
            assert c_row.raw_name == DELETED_SENTINEL
            assert c_row.raw_email == DELETED_SENTINEL
            assert c_row.raw_handle == DELETED_SENTINEL
            assert c_row.salt_secret == DELETED_SENTINEL

            salt_row = await db.scalar(
                select(ContributorPseudonymSalt).where(
                    ContributorPseudonymSalt.tenant_id == tenant_id,
                    ContributorPseudonymSalt.user_id == user_id,
                )
            )
            assert salt_row is not None
            assert salt_row.is_erased is True
            assert salt_row.salt_vault_ref == DELETED_SENTINEL

            assert (
                await db.scalar(
                    select(GithubDiscordMapping).where(GithubDiscordMapping.tenant_id == tenant_id)
                )
            ) is None
            assert (
                await db.scalar(
                    select(GithubSlackMapping).where(GithubSlackMapping.tenant_id == tenant_id)
                )
            ) is None

            snaps = list(
                (
                    await db.scalars(
                        select(MetricSnapshot).where(MetricSnapshot.tenant_id == tenant_id)
                    )
                ).all()
            )
            assert len(snaps) == 1 and snaps[0].metric == "dora.deployment_frequency"

            adr_row = await db.scalar(select(AnonymizedADR).where(AnonymizedADR.id == adr_id))
            assert adr_row is not None
            assert "Jane Doe" not in adr_row.title
            assert "jane.doe@client.com" not in (adr_row.decision_summary or "")
            assert adr_row.embedding_384 is None and adr_row.embedding_1536 is None

            audit_row = await db.scalar(
                select(AuditLog).where(
                    AuditLog.tenant_id == tenant_id,
                    AuditLog.action == "compliance.contributor.anonymized",
                )
            )
            assert audit_row is not None
            assert "Jane Doe" not in json.dumps(audit_row.payload_after)

        # Verify Redis stream trimmed only contributor entry & re-embed queued
        assert len(fake_redis.streams[stream_key]) == 1
        assert fake_redis.streams[stream_key][0][0] == "1001-0"
        assert len(fake_redis.lists[QUEUE_HIGH]) == 1
        queued_env = json.loads(fake_redis.lists[QUEUE_HIGH][0])
        assert queued_env["job_type"] == ADR_REEMBED_JOB_TYPE
    finally:
        app.state.compliance_redis = orig_redis
        await _cleanup_tenant(tenant_id)


@pytest.mark.asyncio
async def test_kms_unavailable_queues_guaranteed_salt_destruction_retry_and_worker_recovers(
    auth_ctx,
):
    tenant_id = uuid.uuid4()
    admin_id = uuid.uuid4()
    user_id = uuid.uuid4()
    pseudonym_id = f"pseudo-kms-{tenant_id.hex}"

    async with get_tenant_db_context(tenant_id) as db:
        await _provision_tenant(
            db,
            tenant_id=tenant_id,
            user_id=admin_id,
            email="admin@kms.local",
            sub="kms-admin",
            prefix="KMS",
        )
        db.add(
            User(
                id=user_id,
                tenant_id=tenant_id,
                email=f"user-{tenant_id.hex[:6]}@kms.local",
                full_name="KMS User",
                google_sub=f"sub-kms-{tenant_id.hex[:6]}",
                role="DEVELOPER",
                is_active=True,
            )
        )
        await db.flush()
        db.add(
            Contributor(
                pseudonym_id=pseudonym_id,
                tenant_id=tenant_id,
                provider="github",
                external_actor_id="777",
                raw_name=encryption_service.encrypt("KMS Target"),
                raw_email=encryption_service.encrypt("target@kms.local"),
                raw_handle="kmstarget",
                salt_secret=encryption_service.encrypt("b" * 64),
                is_erased=False,
            )
        )
        db.add(
            ContributorPseudonymSalt(
                tenant_id=tenant_id,
                user_id=user_id,
                salt_vault_ref="kms://vault/salts/kms-target",
                pseudonym_hash=pseudonym_id,
                is_erased=False,
            )
        )
        await db.flush()

    fake_redis = _FakeComplianceRedis()

    async def _failing_kms(**_kwargs):
        raise KMSUnavailableError("Vault unreachable")

    orig_kms = getattr(app.state, "kms_destroyer", None)
    orig_redis = getattr(app.state, "compliance_redis", None)
    app.state.kms_destroyer = _failing_kms
    app.state.compliance_redis = fake_redis

    admin_tok = _make_jwt(
        auth_ctx,
        tenant_id=tenant_id,
        role="TENANT_ADMIN",
        sub="kms-admin",
        email="admin@kms.local",
    )

    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            r = await ac.post(
                "/api/v1/compliance/anonymize-contributor",
                json={"pseudonym_id": pseudonym_id},
                headers={"Authorization": f"Bearer {admin_tok}"},
            )
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["salt_destroyed"] is False
            assert body["salt_destruction_queued"] is True
            assert body["postgres_pii_overwritten"] is True

        assert len(fake_redis.lists[QUEUE_HIGH]) == 1
        retry_env = json.loads(fake_redis.lists[QUEUE_HIGH][0])
        assert retry_env["job_type"] == COMPLIANCE_DESTROY_SALT_JOB_TYPE

        # Worker executes retry job once KMS recovers
        assert any(
            fn.__name__ == "process_compliance_destroy_salt_arq" for fn in WorkerSettings.functions
        )
        res_retry = await dispatch_worker_job(retry_env)
        assert res_retry["status"] == "salt_destroyed"

        async with get_tenant_db_context(tenant_id) as db:
            salt_row = await db.scalar(
                select(ContributorPseudonymSalt).where(
                    ContributorPseudonymSalt.tenant_id == tenant_id,
                    ContributorPseudonymSalt.user_id == user_id,
                )
            )
            assert salt_row is not None
            assert salt_row.salt_vault_ref == DELETED_SENTINEL
    finally:
        app.state.kms_destroyer = orig_kms
        app.state.compliance_redis = orig_redis
        await _cleanup_tenant(tenant_id)
