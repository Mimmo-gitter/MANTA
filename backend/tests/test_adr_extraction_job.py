"""TASK-314-2 (SCRUM-564 / US-40): Git docs/adr/*.md extraction ARQ job, triggers & RLS tests.

Covers BOTH:
- DB-independent unit & in-memory workflow tests (run everywhere, including offline/no-Docker).
- Live PostgreSQL 16 + FORCE RLS integration tests (run automatically in CI / Docker Postgres).

Verifies:
1. Idempotent `docs/adr/*.md` discovery (ignoring README/template/nested/blank files,
   handling truncated Git trees, URL-encoded paths, and direct commit SHA fetch).
2. Raw ADR Markdown and file paths are stored strictly in tenant-only `adr_sources`,
   while `anonymized_adrs` receives `draft` records with neutral title & source metadata only.
3. Both triggers:
   - GitHub `push` webhook via `process_webhook_job` (post-commit async enqueue, 0 GitHub HTTP
     calls in webhook tx, default-branch guard, best-effort resilience on Redis outage).
   - Manual REST API `POST /api/v1/adrs/extract` (RBAC, 401/403/404/422/503, 202 queue enqueue,
     DB transaction closed strictly before Redis I/O).
4. ARQ worker registration (`WorkerSettings.functions`, `process_adr_extract_arq`,
   `dispatch_worker_job`) and PostgreSQL 16 FORCE RLS cross-tenant isolation.
"""

from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import os
import re
import time
from types import SimpleNamespace
from typing import Any, AsyncIterator
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy import delete, pool, select, text
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import create_async_engine

from app.adr import extraction, extraction_router
from app.adr.extraction import (
    ADR_EXTRACT_JOB_TYPE,
    compute_content_hash,
    draft_title_for_hash,
    enqueue_adr_extract_job,
    extract_push_metadata,
    fetch_adr_files_from_github,
    is_adr_path,
    process_adr_extract_job,
    push_touches_adr_files,
    store_extracted_adrs,
)
from app.adr.generalizer import ADR_GENERALIZE_JOB_TYPE
from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.models.models import (
    ADRSanitizationLog,
    ADRSource,
    AnonymizedADR,
    AuditLog,
    Commit,
    Contributor,
    Integration,
    Project,
    PullRequest,
    Repository,
    User,
    UserRole,
    WebhookEvent,
)
from app.db.session import async_engine, get_tenant_db_context
from app.integrations.crypto import encryption_service
from app.main import app
from app.webhooks import processor as webhook_processor
from app.webhooks.processor import process_webhook_job
from workers.worker import (
    QUEUE_DEFAULT,
    QUEUE_HIGH,
    WorkerSettings,
    dispatch_worker_job,
    process_adr_extract_arq,
)

pytestmark = pytest.mark.usefixtures("bypass_project_abac")


def _is_live_db_available() -> bool:
    """Return True only when MANTA PostgreSQL is reachable and `adr_sources` exists."""
    try:

        async def _probe() -> bool:
            await async_engine.dispose()
            try:
                async with async_engine.connect() as conn:
                    reg = (
                        await conn.execute(text("SELECT to_regclass('public.adr_sources')"))
                    ).scalar_one_or_none()
                    return reg is not None
            finally:
                await async_engine.dispose()

        return asyncio.run(_probe())
    except Exception:
        return False


LIVE_DB_AVAILABLE = _is_live_db_available()
skip_without_live_db = pytest.mark.skipif(
    not LIVE_DB_AVAILABLE,
    reason="MANTA PostgreSQL database with migrated adr_sources not reachable locally",
)


class _FakeAsyncRedis:
    def __init__(
        self,
        *,
        fail_on_rpush: bool = False,
        on_rpush: Any = None,
    ) -> None:
        self.lists: dict[str, list[str]] = {}
        self.fail_on_rpush = fail_on_rpush
        self.on_rpush = on_rpush

    async def rpush(self, key: str, value: str) -> int:
        if callable(self.on_rpush):
            self.on_rpush(key, value)
        if self.fail_on_rpush:
            raise ConnectionError("Valkey unreachable")
        self.lists.setdefault(key, []).append(value)
        return len(self.lists[key])


class _ScalarRes:
    def __init__(self, value: Any) -> None:
        self._value = value

    def scalar_one_or_none(self) -> Any:
        return self._value

    def scalar_one(self) -> Any:
        return self._value

    def scalars(self) -> Any:
        items = self._value if isinstance(self._value, list) else []
        return SimpleNamespace(all=lambda: items)


class _InMemoryADRSession:
    """In-memory SQLAlchemy-compatible AsyncSession double for ADR extraction tests."""

    def __init__(
        self,
        *,
        repositories: list[Any] | None = None,
        sources: list[ADRSource] | None = None,
        adrs: list[AnonymizedADR] | None = None,
        simulate_concurrent_conflict_paths: set[str] | None = None,
    ) -> None:
        self.repositories: list[Any] = list(repositories or [])
        self.sources: list[ADRSource] = list(sources or [])
        self.adrs: list[AnonymizedADR] = list(adrs or [])
        self.simulate_concurrent_conflict_paths = set(simulate_concurrent_conflict_paths or set())
        self.flushed = False
        self.info: dict[str, Any] = {}

    async def execute(self, stmt: Any) -> _ScalarRes:
        compiled = stmt.compile(dialect=postgresql.dialect())
        sql = str(compiled)
        params = compiled.params

        if sql.lstrip().upper().startswith("INSERT INTO ADR_SOURCES"):
            file_path = params["file_path"]
            tenant_id = params["tenant_id"]
            repo_id = params["repository_id"]
            if file_path in self.simulate_concurrent_conflict_paths:
                return _ScalarRes(None)
            exists = any(
                s.tenant_id == tenant_id and s.repository_id == repo_id and s.file_path == file_path
                for s in self.sources
            )
            if exists:
                return _ScalarRes(None)
            src = ADRSource(
                id=params["id"],
                tenant_id=tenant_id,
                project_id=params["project_id"],
                repository_id=repo_id,
                adr_id=params["adr_id"],
                file_path=file_path,
                commit_sha=params["commit_sha"],
                raw_markdown=params["raw_markdown"],
                content_hash=params["content_hash"],
                extracted_at=params["extracted_at"],
                created_at=params["created_at"],
                updated_at=params["updated_at"],
            )
            self.sources.append(src)
            return _ScalarRes(src.id)

        if "FROM adr_sources" in sql:
            tid = params.get("tenant_id_1")
            rid = params.get("repository_id_1")
            fpath = params.get("file_path_1")
            found = next(
                (
                    s
                    for s in self.sources
                    if s.tenant_id == tid and s.repository_id == rid and s.file_path == fpath
                ),
                None,
            )
            return _ScalarRes(found)

        if "FROM anonymized_adrs" in sql:
            tid = params.get("tenant_id_1")
            aid = params.get("id_1")
            found = next((a for a in self.adrs if a.tenant_id == tid and a.id == aid), None)
            return _ScalarRes(found)

        if "FROM repositories" in sql:
            rid = params.get("id_1")
            tid = params.get("tenant_id_1")
            found = next(
                (r for r in self.repositories if r.id == rid and r.tenant_id == tid),
                None,
            )
            if "repositories.full_name" not in sql:
                return _ScalarRes(found.id if found is not None else None)
            return _ScalarRes(found)

        raise AssertionError(f"Unexpected SQL in _InMemoryADRSession: {sql}")

    def add(self, obj: Any) -> None:
        if isinstance(obj, AnonymizedADR):
            self.adrs.append(obj)
        elif isinstance(obj, ADRSource):
            self.sources.append(obj)

    async def flush(self) -> None:
        self.flushed = True


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, object]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "adr-extract-test-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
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
        headers={"kid": "adr-extract-test-key", "alg": "RS256"},
    )


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


async def _provision_tenant(
    session,
    *,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    prefix: str,
) -> uuid.UUID:
    suffix = tenant_id.hex[:8]
    result = await session.execute(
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
            "name": f"ADR Extract {prefix} {suffix}",
            "slug": f"adr-ext-{prefix}-{suffix}",
            "email": f"admin-ext-{prefix}-{suffix}@manta.local",
            "admin_name": f"Admin {prefix}",
            "google_sub": str(user_id),
            "tenant_id": tenant_id,
            "user_id": user_id,
        },
    )
    return result.scalar_one()


async def _cleanup_tenants(tenant_ids: list[uuid.UUID]) -> None:
    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
    try:
        async with admin_engine.begin() as conn:
            for tid in tenant_ids:
                await conn.execute(
                    delete(ADRSanitizationLog).where(ADRSanitizationLog.tenant_id == tid)
                )
                await conn.execute(delete(ADRSource).where(ADRSource.tenant_id == tid))
                await conn.execute(delete(AnonymizedADR).where(AnonymizedADR.tenant_id == tid))
                await conn.execute(text(f"DROP TABLE IF EXISTS anonymized_adrs_t_{tid.hex}"))
                await conn.execute(delete(Commit).where(Commit.tenant_id == tid))
                await conn.execute(delete(PullRequest).where(PullRequest.tenant_id == tid))
                await conn.execute(delete(WebhookEvent).where(WebhookEvent.tenant_id == tid))
                await conn.execute(delete(Contributor).where(Contributor.tenant_id == tid))
                await conn.execute(delete(AuditLog).where(AuditLog.tenant_id == tid))
                await conn.execute(delete(Repository).where(Repository.tenant_id == tid))
                await conn.execute(delete(Integration).where(Integration.tenant_id == tid))
                await conn.execute(delete(Project).where(Project.tenant_id == tid))
                await conn.execute(
                    text("DELETE FROM user_roles WHERE tenant_id = :tid"), {"tid": tid}
                )
                await conn.execute(text("DELETE FROM users WHERE tenant_id = :tid"), {"tid": tid})
                await conn.execute(text("DELETE FROM tenants WHERE id = :tid"), {"tid": tid})
    finally:
        await admin_engine.dispose()


# ---------------------------------------------------------------------------
# Offline unit & workflow tests (DB-independent)
# ---------------------------------------------------------------------------


def test_adr_path_discovery_and_push_detection_edge_cases() -> None:
    assert is_adr_path("docs/adr/0001-use-pgbouncer.md") is True
    assert is_adr_path("docs/adr/0002-UPPER.MD") is True
    assert is_adr_path("docs/adr/0003 with spaces.md") is True

    assert is_adr_path("docs/adr/README.md") is False
    assert is_adr_path("docs/adr/readme.MD") is False
    assert is_adr_path("docs/adr/template.md") is False
    assert is_adr_path("docs/adr/nested/0001.md") is False
    assert is_adr_path("docs/other/0001.md") is False
    assert is_adr_path("docs/adr/0001.txt") is False

    # head_commit-only payload (no commits array)
    assert (
        push_touches_adr_files(
            {
                "ref": "refs/heads/main",
                "head_commit": {"id": "a" * 40, "added": ["docs/adr/0004-cache.md"]},
            }
        )
        is True
    )
    # Deleted branch or tag pushes must never trigger extraction
    assert (
        push_touches_adr_files(
            {
                "ref": "refs/heads/main",
                "deleted": True,
                "commits": [{"added": ["docs/adr/0004-cache.md"]}],
            }
        )
        is False
    )
    assert (
        push_touches_adr_files(
            {
                "ref": "refs/tags/v1.0.0",
                "commits": [{"added": ["docs/adr/0004-cache.md"]}],
            }
        )
        is False
    )

    branch, sha = extract_push_metadata(
        {
            "ref": "refs/heads/release/2.0",
            "after": "A" * 40,
        }
    )
    assert branch == "release/2.0"
    assert sha == "a" * 40

    # All-zero after falls back to head_commit.id
    branch2, sha2 = extract_push_metadata(
        {
            "ref": "refs/heads/main",
            "after": "0" * 40,
            "head_commit": {"id": "b" * 40},
        }
    )
    assert branch2 == "main"
    assert sha2 == "b" * 40


@pytest.mark.asyncio
async def test_fetch_adr_files_handles_commit_sha_encoding_truncated_tree_and_404() -> None:
    target_sha = "1" * 40
    seen_urls: list[str] = []

    def truncated_handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        seen_urls.append(url)
        if "/commits/" in url:
            raise AssertionError("Should skip /commits/{branch} when explicit commit_sha is given")
        if f"/git/trees/{target_sha}" in url:
            return httpx.Response(200, json={"truncated": True, "tree": []})
        if f"/contents/docs/adr?ref={target_sha}" in url:
            return httpx.Response(
                200,
                json=[
                    {"type": "file", "path": "docs/adr/0001 my decision.md", "size": 50},
                    {"type": "file", "path": "docs/adr/0002-blank.md", "size": 5},
                    {"type": "file", "path": "docs/adr/README.md", "size": 20},
                    {
                        "type": "file",
                        "path": "docs/adr/0003-too-big.md",
                        "size": extraction.MAX_ADR_FILE_BYTES + 1,
                    },
                ],
            )
        if "/contents/docs/adr/0001%20my%20decision.md" in url:
            encoded = base64.b64encode(b"# Internal Title\nDecision body").decode()
            return httpx.Response(200, json={"encoding": "base64", "content": encoded})
        if "/contents/docs/adr/0002-blank.md" in url:
            encoded = base64.b64encode(b"   \n\t  ").decode()
            return httpx.Response(200, json={"encoding": "base64", "content": encoded})
        return httpx.Response(404, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(truncated_handler)) as client:
        sha, files = await fetch_adr_files_from_github(
            token="ghp_test",
            repo_full_name="acme/core",
            branch="release/2.0",
            commit_sha=target_sha,
            http_client=client,
        )

    assert sha == target_sha
    assert files == [("docs/adr/0001 my decision.md", "# Internal Title\nDecision body")]
    assert not any("/commits/" in u for u in seen_urls)

    # Verify branch encoding + graceful 404 when docs/adr directory does not exist on truncated tree
    seen_missing_urls: list[str] = []

    def missing_dir_handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        seen_missing_urls.append(url)
        if "/commits/release%2F2.0" in url:
            return httpx.Response(200, json={"sha": "2" * 40})
        if "/git/trees/" in url:
            return httpx.Response(200, json={"truncated": True, "tree": []})
        if "/contents/docs/adr" in url:
            return httpx.Response(404, json={"message": "Not Found"})
        return httpx.Response(404, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(missing_dir_handler)) as client:
        sha_missing, files_missing = await fetch_adr_files_from_github(
            token="ghp_test",
            repo_full_name="acme/core",
            branch="release/2.0",
            http_client=client,
        )

    assert sha_missing == "2" * 40
    assert files_missing == []
    assert any("/commits/release%2F2.0" in u for u in seen_missing_urls)


@pytest.mark.asyncio
async def test_worker_settings_registers_adr_extract_arq_and_dispatches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert process_adr_extract_arq in WorkerSettings.functions

    captured: list[dict[str, Any]] = []

    async def fake_processor(parsed_payload: dict[str, Any]) -> dict[str, Any]:
        captured.append(parsed_payload)
        return {"status": "ok", "created": 1}

    monkeypatch.setattr("app.adr.extraction.process_adr_extract_job", fake_processor)

    envelope = {
        "job_id": str(uuid.uuid4()),
        "tenant_id": str(uuid.uuid4()),
        "job_type": ADR_EXTRACT_JOB_TYPE,
        "payload": {"repository_id": str(uuid.uuid4()), "trigger": "manual"},
    }
    res_arq = await process_adr_extract_arq({}, envelope)
    res_dispatch = await dispatch_worker_job(envelope)

    assert res_arq == {"status": "ok", "created": 1}
    assert res_dispatch == {"status": "ok", "created": 1}
    assert len(captured) == 2


@pytest.mark.asyncio
async def test_store_extracted_adrs_offline_idempotency_isolation_and_lifecycle() -> None:
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    repo = SimpleNamespace(
        id=repo_id,
        tenant_id=tenant_id,
        project_id=project_id,
        full_name="acme/platform",
        default_branch="main",
    )
    db = _InMemoryADRSession(
        repositories=[repo],
        simulate_concurrent_conflict_paths={"docs/adr/0099-race.md"},
    )

    raw_1 = "# Secret Acme Bank PgBouncer\nHost 10.0.1.9 token ghp_1234567890abcdefghij123456."
    raw_2 = "# Outbox Relay\nUse transactional outbox."

    # Run 1: ignores README/non-ADR/blank/concurrent-conflict, persists 2 sources + 2 draft ADRs
    changed_1: list[uuid.UUID] = []
    stats_1 = await store_extracted_adrs(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        repository=repo,  # type: ignore[arg-type]
        commit_sha="a" * 40,
        files=[
            ("docs/adr/0001-pgbouncer.md", raw_1),
            ("docs/adr/0002-outbox.md", raw_2),
            ("docs/adr/README.md", "# Ignored"),
            ("docs/adr/0003-blank.md", "   \n"),
            ("docs/adr/0099-race.md", "# Concurrent insert race"),
        ],
        changed_adr_ids=changed_1,
    )
    assert stats_1 == {"created": 2, "updated": 0, "unchanged": 1}
    assert len(changed_1) == 2
    assert len(db.sources) == 2
    assert len(db.adrs) == 2
    assert db.flushed is True

    # Strict raw-text / file-path isolation verification
    for src, adr in zip(db.sources, db.adrs):
        digest = compute_content_hash(src.raw_markdown)
        assert adr.id == src.adr_id
        assert adr.status == "draft"
        assert adr.decision_summary is None
        assert adr.visibility == "TENANT_PRIVATE"
        assert adr.sanitization_verified is False
        assert adr.source_repository_id == repo_id
        assert adr.source_commit_sha == "a" * 40
        assert adr.source_content_hash == digest
        assert adr.title == draft_title_for_hash(digest)
        for secret in ("Acme Bank", "10.0.1.9", "ghp_", "docs/adr", "0001-pgbouncer"):
            assert secret not in adr.title

    # Run 2: idempotent re-run skips unchanged files
    changed_2: list[uuid.UUID] = []
    stats_2 = await store_extracted_adrs(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        repository=repo,  # type: ignore[arg-type]
        commit_sha="a" * 40,
        files=[
            ("docs/adr/0001-pgbouncer.md", raw_1),
            ("docs/adr/0002-outbox.md", raw_2),
        ],
        changed_adr_ids=changed_2,
    )
    assert stats_2 == {"created": 0, "updated": 0, "unchanged": 2}
    assert changed_2 == []
    assert len(db.sources) == 2
    assert len(db.adrs) == 2

    # Run 3: approved ADR stays protected; quarantined ADR resets cleanly to draft on source change
    db.adrs[0].status = "approved"
    db.adrs[0].sanitization_verified = True
    db.adrs[0].decision_summary = "Approved decision"
    db.adrs[1].status = "quarantined"
    db.adrs[1].decision_summary = "Old quarantined summary"

    changed_3: list[uuid.UUID] = []
    stats_3 = await store_extracted_adrs(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        repository=repo,  # type: ignore[arg-type]
        commit_sha="b" * 40,
        files=[
            ("docs/adr/0001-pgbouncer.md", "# Mutated approved file"),
            ("docs/adr/0002-outbox.md", "# Updated Outbox v2"),
        ],
        changed_adr_ids=changed_3,
    )
    assert stats_3 == {"created": 0, "updated": 1, "unchanged": 1}
    assert changed_3 == [db.adrs[1].id]
    assert db.sources[0].raw_markdown == raw_1
    assert db.adrs[0].status == "approved"
    assert db.adrs[0].decision_summary == "Approved decision"
    assert db.sources[1].raw_markdown == "# Updated Outbox v2"
    assert db.adrs[1].status == "draft"
    assert db.adrs[1].decision_summary is None
    assert db.adrs[1].sanitization_verified is False

    # Run 4: orphan ADRSource (missing AnonymizedADR) repairs draft row on content update
    db.adrs.pop(1)
    stats_4 = await store_extracted_adrs(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        repository=repo,  # type: ignore[arg-type]
        commit_sha="c" * 40,
        files=[("docs/adr/0002-outbox.md", "# Repaired Outbox v3")],
    )
    assert stats_4 == {"created": 0, "updated": 1, "unchanged": 0}
    repaired = next(a for a in db.adrs if a.id == db.sources[1].adr_id)
    assert repaired.status == "draft"
    assert repaired.source_commit_sha == "c" * 40


@pytest.mark.asyncio
async def test_process_adr_extract_job_offline_executes_github_outside_db_tx(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    integration_id = uuid.uuid4()
    repo = SimpleNamespace(
        id=repo_id,
        tenant_id=tenant_id,
        project_id=project_id,
        integration_id=integration_id,
        full_name="acme/core",
        default_branch="main",
    )
    db = _InMemoryADRSession(repositories=[repo])
    events: list[str] = []
    db_active = {"open": False}

    @asynccontextmanager
    async def fake_db_ctx(_tid: uuid.UUID) -> AsyncIterator[_InMemoryADRSession]:
        db_active["open"] = True
        events.append("db_enter")
        try:
            yield db
        finally:
            db_active["open"] = False
            events.append("db_exit")

    token_state: dict[str, str | None] = {"token": None}

    async def fake_creds(_db: Any, **kwargs: Any) -> str | None:
        assert kwargs["integration_id"] == integration_id
        return token_state["token"]

    monkeypatch.setattr(extraction, "get_tenant_db_context", fake_db_ctx)
    monkeypatch.setattr(extraction, "load_provider_credentials", fake_creds)

    # 1. Missing repository
    res_missing = await process_adr_extract_job(
        {
            "tenant_id": str(tenant_id),
            "payload": {"repository_id": str(uuid.uuid4()), "trigger": "manual"},
        }
    )
    assert res_missing == {"status": "repository_not_found"}

    # 2. Missing GitHub token
    res_no_token = await process_adr_extract_job(
        {
            "tenant_id": str(tenant_id),
            "payload": {"repository_id": str(repo_id), "trigger": "manual"},
        }
    )
    assert res_no_token == {"status": "no_github_token"}

    # 3. Valid token + mocked GitHub HTTP strictly outside DB tx + default generalize chaining
    token_state["token"] = "ghp_offline_token"
    events.clear()
    target_sha = "e" * 40
    github_files = {"docs/adr/0001-cache.md": "# Cache Strategy\nUse Valkey."}

    def github_handler(request: httpx.Request) -> httpx.Response:
        assert db_active["open"] is False, "GitHub API must never run inside an open DB tx"
        events.append("github_http")
        url = str(request.url)
        if f"/git/trees/{target_sha}" in url:
            return httpx.Response(
                200,
                json={
                    "tree": [
                        {"type": "blob", "path": p, "size": len(b.encode())}
                        for p, b in github_files.items()
                    ]
                },
            )
        for path, body in github_files.items():
            if f"/contents/{path}" in url:
                encoded = base64.b64encode(body.encode()).decode()
                return httpx.Response(200, json={"encoding": "base64", "content": encoded})
        return httpx.Response(404, json={})

    fake_redis = _FakeAsyncRedis(on_rpush=lambda _k, _v: events.append("redis_rpush"))
    job_envelope = {
        "tenant_id": str(tenant_id),
        "payload": {
            "repository_id": str(repo_id),
            "trigger": "push",
            "commit_sha": target_sha,
            "branch": "main",
            "integration_id": str(integration_id),
        },
    }
    async with httpx.AsyncClient(transport=httpx.MockTransport(github_handler)) as client:
        res = await process_adr_extract_job(
            job_envelope,
            http_client=client,
            redis_client=fake_redis,
        )

        assert res["status"] == "ok"
        assert res["commit_sha"] == target_sha
        assert res["created"] == 1
        assert res["generalize_jobs_enqueued"] == 1
        assert len(db.sources) == 1
        assert len(db.adrs) == 1
        assert db.adrs[0].status == "draft"
        assert events == [
            "db_enter",
            "db_exit",
            "github_http",
            "github_http",
            "db_enter",
            "db_exit",
            "redis_rpush",
        ]
        gen_env = json.loads(fake_redis.lists[QUEUE_DEFAULT][0])
        assert gen_env["job_type"] == ADR_GENERALIZE_JOB_TYPE
        assert gen_env["payload"]["adr_id"] == str(db.adrs[0].id)

        # 4. Idempotent re-run must enqueue 0 duplicate adr.generalize jobs
        res_repeat = await process_adr_extract_job(
            job_envelope,
            http_client=client,
            redis_client=fake_redis,
        )
        assert res_repeat["created"] == 0
        assert res_repeat["updated"] == 0
        assert res_repeat["unchanged"] == 1
        assert res_repeat["generalize_jobs_enqueued"] == 0
        assert len(fake_redis.lists[QUEUE_DEFAULT]) == 1

        # 5. Explicit opt-out (enqueue_generalize=False) creates draft without queueing generalize
        github_files["docs/adr/0002-draft-only.md"] = "# Draft Only\nNo auto generalize."
        res_draft_only = await process_adr_extract_job(
            {
                "tenant_id": str(tenant_id),
                "payload": {
                    "repository_id": str(repo_id),
                    "trigger": "manual",
                    "commit_sha": target_sha,
                    "enqueue_generalize": False,
                },
            },
            http_client=client,
            redis_client=fake_redis,
        )
        assert res_draft_only["created"] == 1
        assert res_draft_only["generalize_jobs_enqueued"] == 0
        assert len(fake_redis.lists[QUEUE_DEFAULT]) == 1

        # 6. Redis outage during post-commit generalize enqueue never fails extraction
        github_files["docs/adr/0003-redis-down.md"] = "# Resilient Extract\nBody."
        res_outage = await process_adr_extract_job(
            job_envelope,
            http_client=client,
            redis_client=_FakeAsyncRedis(fail_on_rpush=True),
        )
        assert res_outage["status"] == "ok"
        assert res_outage["created"] == 1
        assert res_outage["generalize_jobs_enqueued"] == 0
        assert len(db.adrs) == 3
        assert db.adrs[-1].status == "draft"


@pytest.mark.asyncio
async def test_manual_extract_api_offline_rbac_validation_and_tx_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    repo_a = uuid.uuid4()
    repo_b = uuid.uuid4()
    arch_id = uuid.uuid4()
    admin_id = uuid.uuid4()
    dev_id = uuid.uuid4()

    db = _InMemoryADRSession(
        repositories=[
            SimpleNamespace(id=repo_a, tenant_id=tenant_a),
            SimpleNamespace(id=repo_b, tenant_id=tenant_b),
        ]
    )
    tx_state = {"open": False}
    call_order: list[str] = []

    @asynccontextmanager
    async def fake_db_ctx(_tid: uuid.UUID) -> AsyncIterator[_InMemoryADRSession]:
        tx_state["open"] = True
        call_order.append("db_open")
        try:
            yield db
        finally:
            tx_state["open"] = False
            call_order.append("db_close")

    async def fake_resolve_roles(user: Any) -> set[str]:
        return {r.upper() for r in user.roles}

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    orig_adr_redis = getattr(app.state, "adr_redis", None)
    fake_redis = _FakeAsyncRedis(
        on_rpush=lambda _k, _v: (
            call_order.append("redis_rpush"),
            tx_state["open"] and (_ for _ in ()).throw(AssertionError("DB tx open during Redis")),
        )
    )
    app.state.jwks_client = mock_jwks
    app.state.adr_redis = fake_redis
    monkeypatch.setattr(extraction_router, "get_tenant_db_context", fake_db_ctx)
    monkeypatch.setattr("app.auth.permissions.resolve_caller_roles", fake_resolve_roles)

    try:
        arch_tok = _create_jwt(
            private_key, tenant_id=tenant_a, user_id=arch_id, role="SOLUTION_ARCHITECT"
        )
        admin_tok = _create_jwt(
            private_key, tenant_id=tenant_a, user_id=admin_id, role="TENANT_ADMIN"
        )
        dev_tok = _create_jwt(private_key, tenant_id=tenant_a, user_id=dev_id, role="DEVELOPER")

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            assert (
                await client.post("/api/v1/adrs/extract", json={"repository_id": str(repo_a)})
            ).status_code == 401
            assert (
                await client.post(
                    "/api/v1/adrs/extract",
                    headers={"Authorization": f"Bearer {dev_tok}"},
                    json={"repository_id": str(repo_a)},
                )
            ).status_code == 403

            call_order.clear()
            r_arch = await client.post(
                "/api/v1/adrs/extract",
                headers={"Authorization": f"Bearer {arch_tok}"},
                json={"repository_id": str(repo_a)},
            )
            assert r_arch.status_code == 202, r_arch.text
            assert call_order == ["db_open", "db_close", "redis_rpush"]
            assert r_arch.json()["queue"] == QUEUE_DEFAULT
            assert r_arch.json()["trigger"] == "manual"
            default_env = json.loads(fake_redis.lists[QUEUE_DEFAULT][0])
            assert default_env["payload"]["enqueue_generalize"] is True

            r_admin = await client.post(
                "/api/v1/adrs/extract",
                headers={"Authorization": f"Bearer {admin_tok}"},
                json={
                    "repository_id": str(repo_a),
                    "branch": "release/v2",
                    "commit_sha": "f" * 40,
                    "priority": "high",
                    "enqueue_generalize": False,
                },
            )
            assert r_admin.status_code == 202
            assert r_admin.json()["queue"] == QUEUE_HIGH
            env = json.loads(fake_redis.lists[QUEUE_HIGH][0])
            assert env["payload"]["branch"] == "release/v2"
            assert env["payload"]["commit_sha"] == "f" * 40
            assert env["payload"]["enqueue_generalize"] is False

            assert (
                await client.post(
                    "/api/v1/adrs/extract",
                    headers={"Authorization": f"Bearer {admin_tok}"},
                    json={"repository_id": str(repo_b)},
                )
            ).status_code == 404
            assert (
                await client.post(
                    "/api/v1/adrs/extract",
                    headers={"Authorization": f"Bearer {admin_tok}"},
                    json={"repository_id": str(repo_a), "unknown": 1},
                )
            ).status_code == 422
            assert (
                await client.post(
                    "/api/v1/adrs/extract",
                    headers={"Authorization": f"Bearer {admin_tok}"},
                    json={"repository_id": str(repo_a), "commit_sha": "0" * 40},
                )
            ).status_code == 422

            app.state.adr_redis = _FakeAsyncRedis(fail_on_rpush=True)
            assert (
                await client.post(
                    "/api/v1/adrs/extract",
                    headers={"Authorization": f"Bearer {admin_tok}"},
                    json={"repository_id": str(repo_a)},
                )
            ).status_code == 503
    finally:
        app.state.jwks_client = orig_jwks
        app.state.adr_redis = orig_adr_redis


@pytest.mark.asyncio
async def test_webhook_push_offline_post_commit_async_enqueue_and_guards(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    integration_id = uuid.uuid4()
    repo = SimpleNamespace(
        id=repo_id,
        tenant_id=tenant_id,
        project_id=project_id,
        default_branch="main",
    )

    events_map: dict[uuid.UUID, Any] = {}
    tx_state = {"open": False}
    timeline: list[str] = []

    class _WebhookSession:
        def __init__(self) -> None:
            self.info: dict[str, Any] = {}

        async def execute(self, stmt: Any) -> _ScalarRes:
            compiled = stmt.compile(dialect=postgresql.dialect())
            sql = str(compiled)
            params = compiled.params
            if "FROM webhook_events" in sql:
                return _ScalarRes(events_map.get(params.get("id_1")))
            if "FROM repositories" in sql:
                return _ScalarRes(repo)
            raise AssertionError(f"Unexpected SQL: {sql}")

    @asynccontextmanager
    async def fake_db_ctx(_tid: uuid.UUID) -> AsyncIterator[_WebhookSession]:
        tx_state["open"] = True
        timeline.append("db_begin")
        try:
            yield _WebhookSession()
        finally:
            tx_state["open"] = False
            timeline.append("db_commit")

    async def fake_cas(_db: Any, _eid: uuid.UUID, *, tenant_id: uuid.UUID) -> bool:
        return True

    async def fake_complete(_db: Any, _eid: uuid.UUID, *, tenant_id: uuid.UUID) -> None:
        return None

    async def fake_handle_push(_db: Any, _ev: Any, _tid: uuid.UUID) -> str:
        return "persisted_push:1"

    async def fake_resolve_repo(*_args: Any, **_kwargs: Any) -> tuple[uuid.UUID, uuid.UUID]:
        return project_id, repo_id

    async def forbidden_http_get(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("Webhook processor must never perform GitHub HTTP requests")

    monkeypatch.setattr(webhook_processor, "get_tenant_db_context", fake_db_ctx)
    monkeypatch.setattr(webhook_processor, "cas_transition_to_processing", fake_cas)
    monkeypatch.setattr(webhook_processor, "complete_webhook_event", fake_complete)
    monkeypatch.setattr(webhook_processor, "handle_push", fake_handle_push)
    monkeypatch.setattr(webhook_processor, "resolve_github_project", fake_resolve_repo)
    monkeypatch.setattr(httpx.AsyncClient, "get", forbidden_http_get)

    def _stage(ref: str, sha: str, added: list[str]) -> uuid.UUID:
        eid = uuid.uuid4()
        events_map[eid] = SimpleNamespace(
            id=eid,
            tenant_id=tenant_id,
            integration_id=integration_id,
            provider="github",
            event_type="push",
            payload={
                "ref": ref,
                "after": sha,
                "repository": {"id": 42, "full_name": "acme/platform"},
                "commits": [{"id": sha, "added": added, "modified": []}],
            },
        )
        return eid

    e_main_adr = _stage("refs/heads/main", "1" * 40, ["docs/adr/0001-outbox.md"])
    e_no_adr = _stage("refs/heads/main", "2" * 40, ["src/app.py"])
    e_feature = _stage("refs/heads/feature/wip", "3" * 40, ["docs/adr/0002-wip.md"])
    e_outage = _stage("refs/heads/main", "4" * 40, ["docs/adr/0003-outage.md"])

    fake_redis = _FakeAsyncRedis(
        on_rpush=lambda _k, _v: (
            timeline.append("redis_rpush"),
            tx_state["open"] and (_ for _ in ()).throw(AssertionError("Enqueued before commit")),
        )
    )

    # 1. Default branch with docs/adr/*.md -> enqueues post-commit
    res1 = await process_webhook_job(
        {"event_id": str(e_main_adr), "tenant_id": str(tenant_id)},
        redis_client=fake_redis,
    )
    assert res1 == "persisted_push:1"
    assert timeline == ["db_begin", "db_commit", "redis_rpush"]
    env = json.loads(fake_redis.lists[QUEUE_DEFAULT][0])
    assert env["job_type"] == ADR_EXTRACT_JOB_TYPE
    assert env["payload"]["repository_id"] == str(repo_id)
    assert env["payload"]["commit_sha"] == "1" * 40
    assert env["payload"]["branch"] == "main"
    assert env["payload"]["integration_id"] == str(integration_id)
    assert env["payload"]["trigger"] == "push"
    assert env["payload"]["enqueue_generalize"] is True

    # 2. Non-ADR push -> 0 additional enqueues
    await process_webhook_job(
        {"event_id": str(e_no_adr), "tenant_id": str(tenant_id)},
        redis_client=fake_redis,
    )
    assert len(fake_redis.lists[QUEUE_DEFAULT]) == 1

    # 3. Feature branch push -> 0 additional enqueues
    await process_webhook_job(
        {"event_id": str(e_feature), "tenant_id": str(tenant_id)},
        redis_client=fake_redis,
    )
    assert len(fake_redis.lists[QUEUE_DEFAULT]) == 1

    # 4. Redis outage -> best-effort does not fail webhook processing
    res4 = await process_webhook_job(
        {"event_id": str(e_outage), "tenant_id": str(tenant_id)},
        redis_client=_FakeAsyncRedis(fail_on_rpush=True),
    )
    assert res4 == "persisted_push:1"


# ---------------------------------------------------------------------------
# Live PostgreSQL 16 + FORCE RLS integration tests (executed in CI / Docker)
# ---------------------------------------------------------------------------


@skip_without_live_db
@pytest.mark.asyncio
async def test_manual_extract_api_rbac_validation_and_queueing() -> None:
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    admin_a = uuid.uuid4()
    arch_a = uuid.uuid4()
    dev_a = uuid.uuid4()
    admin_b = uuid.uuid4()
    project_a = uuid.uuid4()
    project_b = uuid.uuid4()
    repo_a = uuid.uuid4()
    repo_b = uuid.uuid4()

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    orig_adr_redis = getattr(app.state, "adr_redis", None)
    fake_redis = _FakeAsyncRedis()
    app.state.jwks_client = mock_jwks
    app.state.adr_redis = fake_redis

    try:
        async with get_tenant_db_context(tenant_a) as db:
            await _provision_tenant(db, tenant_id=tenant_a, user_id=admin_a, prefix="api-a")
            db.add_all(
                [
                    User(
                        id=arch_a,
                        tenant_id=tenant_a,
                        email=f"arch-{tenant_a.hex[:6]}@manta.local",
                        full_name="Solution Architect",
                        google_sub=str(arch_a),
                        role="SOLUTION_ARCHITECT",
                    ),
                    User(
                        id=dev_a,
                        tenant_id=tenant_a,
                        email=f"dev-{tenant_a.hex[:6]}@manta.local",
                        full_name="Developer",
                        google_sub=str(dev_a),
                        role="DEVELOPER",
                    ),
                ]
            )
            await db.flush()
            db.add_all(
                [
                    UserRole(tenant_id=tenant_a, user_id=arch_a, role_id="SOLUTION_ARCHITECT"),
                    UserRole(tenant_id=tenant_a, user_id=dev_a, role_id="DEVELOPER"),
                ]
            )
            db.add(
                Project(
                    id=project_a,
                    tenant_id=tenant_a,
                    created_by=admin_a,
                    name="Core API",
                    slug=f"core-api-{tenant_a.hex[:6]}",
                )
            )
            await db.flush()
            db.add(
                Repository(
                    id=repo_a,
                    tenant_id=tenant_a,
                    project_id=project_a,
                    external_repo_id=int(tenant_a.int % 1_000_000_000),
                    full_name="acme/core-api",
                    default_branch="main",
                )
            )

        async with get_tenant_db_context(tenant_b) as db:
            await _provision_tenant(db, tenant_id=tenant_b, user_id=admin_b, prefix="api-b")
            db.add(
                Project(
                    id=project_b,
                    tenant_id=tenant_b,
                    created_by=admin_b,
                    name="Tenant B App",
                    slug=f"tb-app-{tenant_b.hex[:6]}",
                )
            )
            await db.flush()
            db.add(
                Repository(
                    id=repo_b,
                    tenant_id=tenant_b,
                    project_id=project_b,
                    external_repo_id=int(tenant_b.int % 1_000_000_000),
                    full_name="other/app",
                    default_branch="main",
                )
            )

        admin_tok = _create_jwt(
            private_key, tenant_id=tenant_a, user_id=admin_a, role="TENANT_ADMIN"
        )
        arch_tok = _create_jwt(
            private_key, tenant_id=tenant_a, user_id=arch_a, role="SOLUTION_ARCHITECT"
        )
        dev_tok = _create_jwt(private_key, tenant_id=tenant_a, user_id=dev_a, role="DEVELOPER")

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            r_unauth = await client.post(
                "/api/v1/adrs/extract", json={"repository_id": str(repo_a)}
            )
            assert r_unauth.status_code == 401

            r_dev = await client.post(
                "/api/v1/adrs/extract",
                headers={"Authorization": f"Bearer {dev_tok}"},
                json={"repository_id": str(repo_a)},
            )
            assert r_dev.status_code == 403

            r_arch = await client.post(
                "/api/v1/adrs/extract",
                headers={"Authorization": f"Bearer {arch_tok}"},
                json={"repository_id": str(repo_a)},
            )
            assert r_arch.status_code == 202, r_arch.text
            body_arch = r_arch.json()
            assert body_arch["repository_id"] == str(repo_a)
            assert body_arch["status"] == "queued"
            assert body_arch["queue"] == QUEUE_DEFAULT
            assert body_arch["trigger"] == "manual"
            assert len(fake_redis.lists[QUEUE_DEFAULT]) == 1

            r_admin = await client.post(
                "/api/v1/adrs/extract",
                headers={"Authorization": f"Bearer {admin_tok}"},
                json={
                    "repository_id": str(repo_a),
                    "branch": "release/v2",
                    "commit_sha": "c" * 40,
                    "priority": "high",
                },
            )
            assert r_admin.status_code == 202, r_admin.text
            assert r_admin.json()["queue"] == QUEUE_HIGH

            r_cross = await client.post(
                "/api/v1/adrs/extract",
                headers={"Authorization": f"Bearer {admin_tok}"},
                json={"repository_id": str(repo_b)},
            )
            assert r_cross.status_code == 404

            r_missing = await client.post(
                "/api/v1/adrs/extract",
                headers={"Authorization": f"Bearer {admin_tok}"},
                json={"repository_id": str(uuid.uuid4())},
            )
            assert r_missing.status_code == 404

            app.state.adr_redis = _FakeAsyncRedis(fail_on_rpush=True)
            r_503 = await client.post(
                "/api/v1/adrs/extract",
                headers={"Authorization": f"Bearer {admin_tok}"},
                json={"repository_id": str(repo_a)},
            )
            assert r_503.status_code == 503
    finally:
        app.state.jwks_client = orig_jwks
        app.state.adr_redis = orig_adr_redis
        await _cleanup_tenants([tenant_a, tenant_b])
        await async_engine.dispose()


@skip_without_live_db
@pytest.mark.asyncio
async def test_webhook_push_triggers_async_adr_extract_without_github_http_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    admin_id = uuid.uuid4()
    project_id = uuid.uuid4()
    integration_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    ext_repo_id = int(tenant_id.int % 1_000_000_000)

    async def forbidden_http_get(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("Webhook push processor must not make synchronous HTTP calls")

    monkeypatch.setattr(httpx.AsyncClient, "get", forbidden_http_get)

    def _make_push_payload(*, ref: str, sha: str, added: list[str]) -> dict[str, Any]:
        return {
            "ref": ref,
            "before": "0" * 40,
            "after": sha,
            "created": True,
            "repository": {"id": ext_repo_id, "full_name": "acme/platform"},
            "commits": [
                {
                    "id": sha,
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                    "author": {
                        "username": "architect",
                        "name": "Alex Architect",
                        "email": "alex@acme.local",
                    },
                    "added": added,
                    "modified": [],
                    "removed": [],
                }
            ],
        }

    ev_default_adr = uuid.uuid4()
    ev_no_adr = uuid.uuid4()
    ev_feature_adr = uuid.uuid4()
    ev_redis_outage = uuid.uuid4()

    try:
        async with get_tenant_db_context(tenant_id) as db:
            await _provision_tenant(db, tenant_id=tenant_id, user_id=admin_id, prefix="wh")
            db.add(
                Project(
                    id=project_id,
                    tenant_id=tenant_id,
                    created_by=admin_id,
                    name="Platform",
                    slug=f"platform-{tenant_id.hex[:6]}",
                )
            )
            await db.flush()
            db.add(
                Integration(
                    id=integration_id,
                    tenant_id=tenant_id,
                    project_id=project_id,
                    provider="github",
                    external_account_id=f"org-{tenant_id.hex[:8]}",
                    webhook_secret_hash="test-webhook-secret-hash",
                    api_credentials_vault_ref=encryption_service.encrypt(
                        json.dumps({"access_token": "ghp_webhook_test"})
                    ),
                    is_active=True,
                )
            )
            await db.flush()
            db.add(
                Repository(
                    id=repo_id,
                    tenant_id=tenant_id,
                    project_id=project_id,
                    integration_id=integration_id,
                    external_repo_id=ext_repo_id,
                    full_name="acme/platform",
                    default_branch="main",
                )
            )
            await db.flush()
            db.add_all(
                [
                    WebhookEvent(
                        id=ev_default_adr,
                        tenant_id=tenant_id,
                        integration_id=integration_id,
                        provider="github",
                        provider_delivery_id=f"del-1-{tenant_id.hex[:6]}",
                        event_type="push",
                        payload=_make_push_payload(
                            ref="refs/heads/main",
                            sha="1" * 40,
                            added=["docs/adr/0001-outbox.md"],
                        ),
                        status="queued",
                    ),
                    WebhookEvent(
                        id=ev_no_adr,
                        tenant_id=tenant_id,
                        integration_id=integration_id,
                        provider="github",
                        provider_delivery_id=f"del-2-{tenant_id.hex[:6]}",
                        event_type="push",
                        payload=_make_push_payload(
                            ref="refs/heads/main",
                            sha="2" * 40,
                            added=["src/service.py"],
                        ),
                        status="queued",
                    ),
                    WebhookEvent(
                        id=ev_feature_adr,
                        tenant_id=tenant_id,
                        integration_id=integration_id,
                        provider="github",
                        provider_delivery_id=f"del-3-{tenant_id.hex[:6]}",
                        event_type="push",
                        payload=_make_push_payload(
                            ref="refs/heads/feature/wip-adr",
                            sha="3" * 40,
                            added=["docs/adr/0002-wip.md"],
                        ),
                        status="queued",
                    ),
                    WebhookEvent(
                        id=ev_redis_outage,
                        tenant_id=tenant_id,
                        integration_id=integration_id,
                        provider="github",
                        provider_delivery_id=f"del-4-{tenant_id.hex[:6]}",
                        event_type="push",
                        payload=_make_push_payload(
                            ref="refs/heads/main",
                            sha="4" * 40,
                            added=["docs/adr/0003-resilient.md"],
                        ),
                        status="queued",
                    ),
                ]
            )

        fake_redis = _FakeAsyncRedis()

        res1 = await process_webhook_job(
            {"event_id": str(ev_default_adr), "tenant_id": str(tenant_id)},
            redis_client=fake_redis,
        )
        assert res1 == "persisted_push:1"
        assert len(fake_redis.lists.get(QUEUE_DEFAULT, [])) == 1
        enqueued = json.loads(fake_redis.lists[QUEUE_DEFAULT][0])
        assert enqueued["job_type"] == ADR_EXTRACT_JOB_TYPE
        assert enqueued["payload"]["repository_id"] == str(repo_id)
        assert enqueued["payload"]["trigger"] == "push"
        assert enqueued["payload"]["commit_sha"] == "1" * 40
        assert enqueued["payload"]["branch"] == "main"

        res2 = await process_webhook_job(
            {"event_id": str(ev_no_adr), "tenant_id": str(tenant_id)},
            redis_client=fake_redis,
        )
        assert res2 == "persisted_push:1"
        assert len(fake_redis.lists[QUEUE_DEFAULT]) == 1

        res3 = await process_webhook_job(
            {"event_id": str(ev_feature_adr), "tenant_id": str(tenant_id)},
            redis_client=fake_redis,
        )
        assert res3 == "persisted_push:1"
        assert len(fake_redis.lists[QUEUE_DEFAULT]) == 1

        res4 = await process_webhook_job(
            {"event_id": str(ev_redis_outage), "tenant_id": str(tenant_id)},
            redis_client=_FakeAsyncRedis(fail_on_rpush=True),
        )
        assert res4 == "persisted_push:1"

        async with get_tenant_db_context(tenant_id) as db:
            saved_commit = (
                await db.execute(select(Commit).where(Commit.sha == "4" * 40))
            ).scalar_one_or_none()
            assert saved_commit is not None
    finally:
        await _cleanup_tenants([tenant_id])
        await async_engine.dispose()


@skip_without_live_db
@pytest.mark.asyncio
async def test_adr_extract_worker_idempotency_raw_isolation_lifecycle_and_rls() -> None:
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    admin_a = uuid.uuid4()
    admin_b = uuid.uuid4()
    project_a = uuid.uuid4()
    integration_a = uuid.uuid4()
    repo_a = uuid.uuid4()
    repo_no_token = uuid.uuid4()

    try:
        async with get_tenant_db_context(tenant_a) as db:
            await _provision_tenant(db, tenant_id=tenant_a, user_id=admin_a, prefix="wrk-a")
            db.add(
                Project(
                    id=project_a,
                    tenant_id=tenant_a,
                    created_by=admin_a,
                    name="Architecture Core",
                    slug=f"arch-core-{tenant_a.hex[:6]}",
                )
            )
            await db.flush()
            db.add(
                Integration(
                    id=integration_a,
                    tenant_id=tenant_a,
                    project_id=project_a,
                    provider="github",
                    external_account_id=f"org-{tenant_a.hex[:8]}",
                    webhook_secret_hash="test-webhook-secret-hash",
                    api_credentials_vault_ref=encryption_service.encrypt(
                        json.dumps({"access_token": "ghp_live_worker_token"})
                    ),
                    is_active=True,
                )
            )
            await db.flush()
            db.add(
                Repository(
                    id=repo_a,
                    tenant_id=tenant_a,
                    project_id=project_a,
                    integration_id=integration_a,
                    external_repo_id=int(tenant_a.int % 1_000_000_000),
                    full_name="acme/architecture-repo",
                    default_branch="main",
                )
            )

        async with get_tenant_db_context(tenant_b) as db:
            await _provision_tenant(db, tenant_id=tenant_b, user_id=admin_b, prefix="wrk-b")
            proj_b = Project(
                tenant_id=tenant_b,
                created_by=admin_b,
                name="Tenant B NoToken",
                slug=f"tb-nt-{tenant_b.hex[:6]}",
            )
            db.add(proj_b)
            await db.flush()
            db.add(
                Repository(
                    id=repo_no_token,
                    tenant_id=tenant_b,
                    project_id=proj_b.id,
                    external_repo_id=int(tenant_b.int % 1_000_000_000),
                    full_name="other/no-token-repo",
                    default_branch="main",
                )
            )

        missing_res = await process_adr_extract_job(
            {
                "tenant_id": str(tenant_a),
                "payload": {"repository_id": str(uuid.uuid4()), "trigger": "manual"},
            }
        )
        assert missing_res == {"status": "repository_not_found"}

        no_tok_res = await process_adr_extract_job(
            {
                "tenant_id": str(tenant_b),
                "payload": {"repository_id": str(repo_no_token), "trigger": "manual"},
            }
        )
        assert no_tok_res == {"status": "no_github_token"}

        raw_adr_1_v1 = (
            "# ADR-0001: PgBouncer for Acme Secret Bank\n\n"
            "Production host 10.240.99.1 with key ghp_SecretToken12345678901234567890."
        )
        raw_adr_2_v1 = "# ADR-0002: Transactional Outbox\n\nInternal service payments.acme.corp."
        github_state: dict[str, Any] = {
            "sha": "a" * 40,
            "files": {
                "docs/adr/0001-pgbouncer.md": raw_adr_1_v1,
                "docs/adr/0002-outbox.md": raw_adr_2_v1,
                "docs/adr/README.md": "# ADR Index",
                "docs/adr/template.md": "# Template",
                "docs/adr/0003-blank.md": "   \n  ",
                "docs/adr/nested/0004-sub.md": "# Nested",
            },
        }

        def github_handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            if "/commits/main" in url:
                return httpx.Response(200, json={"sha": github_state["sha"]})
            if "/git/trees/" in url:
                tree = [
                    {"type": "blob", "path": p, "size": len(body.encode("utf-8"))}
                    for p, body in github_state["files"].items()
                ]
                return httpx.Response(200, json={"tree": tree})
            for path, body in github_state["files"].items():
                if f"/contents/{path}" in url:
                    encoded = base64.b64encode(body.encode("utf-8")).decode("ascii")
                    return httpx.Response(200, json={"encoding": "base64", "content": encoded})
            return httpx.Response(404, json={})

        fake_redis = _FakeAsyncRedis()
        await enqueue_adr_extract_job(
            tenant_id=tenant_a,
            repository_id=repo_a,
            trigger="manual",
            redis_client=fake_redis,
        )
        envelope = json.loads(fake_redis.lists[QUEUE_DEFAULT][0])

        gen_redis = _FakeAsyncRedis()
        async with httpx.AsyncClient(transport=httpx.MockTransport(github_handler)) as http_client:
            res1 = await process_adr_extract_job(
                envelope, http_client=http_client, redis_client=gen_redis
            )
            assert res1["status"] == "ok"
            assert res1["created"] == 2
            assert res1["updated"] == 0
            assert res1["unchanged"] == 0
            assert res1["generalize_jobs_enqueued"] == 2
            assert len(gen_redis.lists[QUEUE_DEFAULT]) == 2
            for raw_gen in gen_redis.lists[QUEUE_DEFAULT]:
                assert json.loads(raw_gen)["job_type"] == ADR_GENERALIZE_JOB_TYPE

            async with get_tenant_db_context(tenant_a) as db:
                sources = list(
                    (await db.scalars(select(ADRSource).order_by(ADRSource.file_path))).all()
                )
                adrs = list((await db.scalars(select(AnonymizedADR))).all())
                assert len(sources) == 2
                assert len(adrs) == 2
                assert [s.file_path for s in sources] == [
                    "docs/adr/0001-pgbouncer.md",
                    "docs/adr/0002-outbox.md",
                ]

                adr_by_id = {a.id: a for a in adrs}
                for src in sources:
                    adr = adr_by_id[src.adr_id]
                    expected_hash = compute_content_hash(src.raw_markdown)
                    assert adr.status == "draft"
                    assert adr.decision_summary is None
                    assert adr.visibility == "TENANT_PRIVATE"
                    assert adr.sanitization_verified is False
                    assert adr.source_repository_id == repo_a
                    assert adr.source_commit_sha == "a" * 40
                    assert adr.source_content_hash == expected_hash
                    assert adr.title == draft_title_for_hash(expected_hash)
                    for forbidden in (
                        "Acme Secret Bank",
                        "10.240.99.1",
                        "ghp_SecretToken",
                        "docs/adr",
                        "0001-pgbouncer",
                    ):
                        assert forbidden not in adr.title

            # Idempotent re-run: 0 changes and 0 duplicate generalize jobs
            res2 = await process_adr_extract_job(
                envelope, http_client=http_client, redis_client=gen_redis
            )
            assert res2["created"] == 0
            assert res2["updated"] == 0
            assert res2["unchanged"] == 2
            assert res2["generalize_jobs_enqueued"] == 0
            assert len(gen_redis.lists[QUEUE_DEFAULT]) == 2

            # Modify 1 file -> in-place update + 1 generalize job
            raw_adr_2_v2 = "# ADR-0002: Transactional Outbox v2\n\nUpdated architecture notes."
            github_state["sha"] = "b" * 40
            github_state["files"]["docs/adr/0002-outbox.md"] = raw_adr_2_v2

            res3 = await process_adr_extract_job(
                envelope, http_client=http_client, redis_client=gen_redis
            )
            assert res3["created"] == 0
            assert res3["updated"] == 1
            assert res3["unchanged"] == 1
            assert res3["generalize_jobs_enqueued"] == 1
            assert len(gen_redis.lists[QUEUE_DEFAULT]) == 3

            # Lifecycle guards: approved protected; quarantined resets to draft + re-enqueues generalize
            async with get_tenant_db_context(tenant_a) as db:
                src1 = (
                    await db.execute(
                        select(ADRSource).where(ADRSource.file_path == "docs/adr/0001-pgbouncer.md")
                    )
                ).scalar_one()
                adr1 = (
                    await db.execute(select(AnonymizedADR).where(AnonymizedADR.id == src1.adr_id))
                ).scalar_one()
                adr1.status = "approved"
                adr1.sanitization_verified = True
                adr1.decision_summary = "Approved generalized pooling pattern."

                src2 = (
                    await db.execute(
                        select(ADRSource).where(ADRSource.file_path == "docs/adr/0002-outbox.md")
                    )
                ).scalar_one()
                adr2 = (
                    await db.execute(select(AnonymizedADR).where(AnonymizedADR.id == src2.adr_id))
                ).scalar_one()
                adr2.status = "quarantined"
                adr2.decision_summary = "Stale summary"

            github_state["sha"] = "c" * 40
            github_state["files"]["docs/adr/0001-pgbouncer.md"] = "# Mutated approved ADR"
            github_state["files"]["docs/adr/0002-outbox.md"] = "# ADR-0002 v3 fixed"

            res4 = await process_adr_extract_job(
                envelope, http_client=http_client, redis_client=gen_redis
            )
            assert res4["created"] == 0
            assert res4["updated"] == 1
            assert res4["unchanged"] == 1
            assert res4["generalize_jobs_enqueued"] == 1
            assert len(gen_redis.lists[QUEUE_DEFAULT]) == 4

            async with get_tenant_db_context(tenant_a) as db:
                src1 = (
                    await db.execute(
                        select(ADRSource).where(ADRSource.file_path == "docs/adr/0001-pgbouncer.md")
                    )
                ).scalar_one()
                adr1 = (
                    await db.execute(select(AnonymizedADR).where(AnonymizedADR.id == src1.adr_id))
                ).scalar_one()
                assert src1.raw_markdown == raw_adr_1_v1
                assert adr1.status == "approved"

                src2 = (
                    await db.execute(
                        select(ADRSource).where(ADRSource.file_path == "docs/adr/0002-outbox.md")
                    )
                ).scalar_one()
                adr2 = (
                    await db.execute(select(AnonymizedADR).where(AnonymizedADR.id == src2.adr_id))
                ).scalar_one()
                assert src2.raw_markdown == "# ADR-0002 v3 fixed"
                assert adr2.status == "draft"
                assert adr2.decision_summary is None

        # Cross-tenant FORCE RLS isolation
        async with get_tenant_db_context(tenant_b) as db:
            assert (await db.scalars(select(ADRSource))).all() == []
            assert (await db.scalars(select(AnonymizedADR))).all() == []
    finally:
        await _cleanup_tenants([tenant_a, tenant_b])
        await async_engine.dispose()
