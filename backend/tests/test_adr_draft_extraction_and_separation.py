"""TASK-314-3 (SCRUM-514 / SCRUM-565): Git ADR draft extraction, separation & RLS tests."""

from __future__ import annotations

import os
import re
from types import SimpleNamespace
import uuid

import pytest
from sqlalchemy import delete, pool, select, text
from sqlalchemy.ext.asyncio import create_async_engine

from app.adr import extraction
from app.config import settings
from app.db.models.models import ADRSource, AnonymizedADR, Project, Repository
from app.db.session import async_engine, get_tenant_db_context


class _ScalarOneOrNoneResult:
    def __init__(self, value: object) -> None:
        self._value = value

    def scalar_one_or_none(self) -> object:
        return self._value


class _FakeExtractionSession:
    """In-memory AsyncSession stub simulating adr_sources & anonymized_adrs persistence."""

    def __init__(self) -> None:
        self.sources: list[ADRSource] = []
        self.adrs: list[AnonymizedADR] = []

    def add(self, obj: object) -> None:
        if isinstance(obj, ADRSource):
            self.sources.append(obj)
        elif isinstance(obj, AnonymizedADR):
            self.adrs.append(obj)

    async def flush(self) -> None:
        return None

    async def execute(self, stmt: object) -> _ScalarOneOrNoneResult:
        sql = str(stmt)
        if "INSERT INTO adr_sources" in sql:
            params = stmt.compile().params
            for existing in self.sources:
                if (
                    existing.tenant_id == params["tenant_id"]
                    and existing.repository_id == params["repository_id"]
                    and existing.file_path == params["file_path"]
                ):
                    return _ScalarOneOrNoneResult(None)
            row = ADRSource(
                id=params["id"],
                tenant_id=params["tenant_id"],
                project_id=params["project_id"],
                repository_id=params["repository_id"],
                adr_id=params["adr_id"],
                file_path=params["file_path"],
                commit_sha=params["commit_sha"],
                raw_markdown=params["raw_markdown"],
                content_hash=params["content_hash"],
                extracted_at=params["extracted_at"],
                created_at=params["created_at"],
                updated_at=params["updated_at"],
            )
            self.sources.append(row)
            return _ScalarOneOrNoneResult(row.id)

        if "FROM adr_sources" in sql:
            params = stmt.compile().params
            tenant_id = params.get("tenant_id_1")
            repo_id = params.get("repository_id_1")
            file_path = params.get("file_path_1")
            for src in self.sources:
                if (
                    src.tenant_id == tenant_id
                    and src.repository_id == repo_id
                    and src.file_path == file_path
                ):
                    return _ScalarOneOrNoneResult(src)
            return _ScalarOneOrNoneResult(None)

        if "FROM anonymized_adrs" in sql:
            params = stmt.compile().params
            tenant_id = params.get("tenant_id_1")
            adr_id = params.get("id_1")
            for adr in self.adrs:
                if adr.tenant_id == tenant_id and adr.id == adr_id:
                    return _ScalarOneOrNoneResult(adr)
            return _ScalarOneOrNoneResult(None)

        return _ScalarOneOrNoneResult(None)


@pytest.mark.asyncio
async def test_store_extracted_adrs_creates_draft_with_strict_separation() -> None:
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    commit_sha = "a" * 40
    repo = SimpleNamespace(id=repo_id, project_id=project_id, full_name="acme/payments")

    raw_markdown = (
        "# Acme Corp Secret PgBouncer Migration\n\n"
        "Connect to 10.240.12.4:6432 using token sk-live-9876543210abcdef.\n"
        "Owner: alex.morgan@acme.internal\n"
    )
    adr_path = "docs/adr/001-acme-secret-migration.md"

    db = _FakeExtractionSession()
    changed_ids: list[uuid.UUID] = []
    stats = await extraction.store_extracted_adrs(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        repository=repo,  # type: ignore[arg-type]
        commit_sha=commit_sha,
        files=[
            (adr_path, raw_markdown),
            ("docs/adr/README.md", "# Ignored README"),
            ("src/main.py", "print('ignored')"),
        ],
        changed_adr_ids=changed_ids,
    )

    assert stats == {"created": 1, "updated": 0, "unchanged": 0}
    assert len(db.sources) == 1
    assert len(db.adrs) == 1
    assert len(changed_ids) == 1

    src = db.sources[0]
    draft = db.adrs[0]
    expected_hash = extraction.compute_content_hash(raw_markdown)

    # adr_sources holds raw Markdown & file path
    assert src.tenant_id == tenant_id
    assert src.project_id == project_id
    assert src.repository_id == repo_id
    assert src.adr_id == draft.id
    assert src.file_path == adr_path
    assert src.raw_markdown == raw_markdown
    assert src.content_hash == expected_hash
    assert src.commit_sha == commit_sha

    # anonymized_adrs holds draft metadata ONLY — zero raw text, zero PII, zero file paths
    assert draft.tenant_id == tenant_id
    assert draft.project_id == project_id
    assert draft.source_repository_id == repo_id
    assert draft.source_commit_sha == commit_sha
    assert draft.source_content_hash == expected_hash
    assert draft.status == "draft"
    assert draft.sanitization_verified is False
    assert draft.decision_summary is None
    assert draft.architecture_pattern is None
    assert draft.title == f"Draft ADR {expected_hash[:8]}"

    # Assert zero leakage of raw source text or file path in any AnonymizedADR field
    serialized_draft = " ".join(
        str(getattr(draft, attr) or "")
        for attr in (
            "title",
            "decision_summary",
            "architecture_pattern",
            "source_commit_sha",
            "source_content_hash",
            "status",
            "visibility",
        )
    )
    for forbidden in ("Acme Corp", "10.240.12.4", "sk-live-", "alex.morgan", adr_path, "docs/adr"):
        assert forbidden not in serialized_draft
    assert not hasattr(AnonymizedADR, "raw_markdown")
    assert not hasattr(AnonymizedADR, "file_path")


@pytest.mark.asyncio
async def test_store_extracted_adrs_idempotency_and_update_resets_draft() -> None:
    tenant_id = uuid.uuid4()
    repo = SimpleNamespace(id=uuid.uuid4(), project_id=uuid.uuid4(), full_name="acme/core")
    adr_path = "docs/adr/002-outbox.md"
    v1_md = "# Outbox v1\nInitial internal draft for Acme."
    v2_md = "# Outbox v2\nUpdated internal draft for Acme."

    db = _FakeExtractionSession()

    # 1. Initial create
    s1 = await extraction.store_extracted_adrs(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        repository=repo,  # type: ignore[arg-type]
        commit_sha="1" * 40,
        files=[(adr_path, v1_md)],
    )
    assert s1 == {"created": 1, "updated": 0, "unchanged": 0}

    # 2. Identical content hash -> unchanged
    s2 = await extraction.store_extracted_adrs(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        repository=repo,  # type: ignore[arg-type]
        commit_sha="2" * 40,
        files=[(adr_path, v1_md)],
    )
    assert s2 == {"created": 0, "updated": 0, "unchanged": 1}
    assert len(db.sources) == 1
    assert len(db.adrs) == 1

    # 3. Modified Markdown on pending_review ADR -> updates adr_sources & resets draft
    db.adrs[0].status = "pending_review"
    db.adrs[0].decision_summary = "Old generalized summary"
    db.adrs[0].sanitization_verified = True
    s3 = await extraction.store_extracted_adrs(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        repository=repo,  # type: ignore[arg-type]
        commit_sha="3" * 40,
        files=[(adr_path, v2_md)],
    )
    assert s3 == {"created": 0, "updated": 1, "unchanged": 0}
    assert db.sources[0].raw_markdown == v2_md
    assert db.adrs[0].status == "draft"
    assert db.adrs[0].decision_summary is None
    assert db.adrs[0].sanitization_verified is False

    # 4. Approved ADR is never overwritten by subsequent Git pushes
    db.adrs[0].status = "approved"
    s4 = await extraction.store_extracted_adrs(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        repository=repo,  # type: ignore[arg-type]
        commit_sha="4" * 40,
        files=[(adr_path, "# Outbox v3\nShould not overwrite approved")],
    )
    assert s4 == {"created": 0, "updated": 0, "unchanged": 1}
    assert db.sources[0].raw_markdown == v2_md


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


@pytest.mark.asyncio
async def test_live_pg_draft_extraction_separation_and_adr_sources_rls() -> None:
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    admin_a = uuid.uuid4()
    admin_b = uuid.uuid4()
    project_a = uuid.uuid4()
    repo_a = uuid.uuid4()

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
                    "name": f"ADR Extract A {tenant_a.hex[:6]}",
                    "slug": f"adr-ext-a-{tenant_a.hex[:6]}",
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
                    name="ADR Extract Project",
                    slug=f"adr-ext-{tenant_a.hex[:6]}",
                )
            )
            await db.flush()
            repo = Repository(
                id=repo_a,
                tenant_id=tenant_a,
                project_id=project_a,
                external_repo_id=int(tenant_a.int % 1_000_000_000),
                full_name="acme/core-adr",
            )
            db.add(repo)
            await db.flush()

            stats = await extraction.store_extracted_adrs(
                db,
                tenant_id=tenant_a,
                repository=repo,
                commit_sha="b" * 40,
                files=[("docs/adr/001-secret.md", "# Secret Acme ADR\nHost 10.1.2.3")],
            )
            assert stats == {"created": 1, "updated": 0, "unchanged": 0}

            src_rows = (await db.scalars(select(ADRSource))).all()
            adr_rows = (await db.scalars(select(AnonymizedADR))).all()
            assert len(src_rows) == 1
            assert len(adr_rows) == 1
            assert src_rows[0].file_path == "docs/adr/001-secret.md"
            assert adr_rows[0].status == "draft"
            assert "Secret Acme" not in adr_rows[0].title

        # Tenant B under RLS must see 0 rows in both adr_sources and anonymized_adrs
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
                    "name": f"ADR Extract B {tenant_b.hex[:6]}",
                    "slug": f"adr-ext-b-{tenant_b.hex[:6]}",
                    "email": f"admin-b-{tenant_b.hex[:6]}@manta.local",
                    "admin_name": "Admin B",
                    "google_sub": str(admin_b),
                    "tenant_id": tenant_b,
                    "user_id": admin_b,
                },
            )
            assert (await db_b.scalars(select(ADRSource))).all() == []
            assert (await db_b.scalars(select(AnonymizedADR))).all() == []
    finally:
        await async_engine.dispose()
        admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
        try:
            async with admin_engine.begin() as conn:
                for tid in (tenant_a, tenant_b):
                    await conn.execute(delete(ADRSource).where(ADRSource.tenant_id == tid))
                    await conn.execute(delete(AnonymizedADR).where(AnonymizedADR.tenant_id == tid))
                    await conn.execute(text(f"DROP TABLE IF EXISTS anonymized_adrs_t_{tid.hex}"))
                    await conn.execute(delete(Repository).where(Repository.tenant_id == tid))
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
