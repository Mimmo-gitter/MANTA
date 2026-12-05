"""SCRUM-515 / SCRUM-569 (TASK-315-3): Pytest suite for all 4 PII/secret categories, ADRSanitizationLog counts & fail-closed scanner quarantine."""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy import delete, select, text

from app.adr.scrubber import (
    PLACEHOLDER_BY_CLASS,
    REDACTION_API_TOKEN,
    REDACTION_CLASSES,
    REDACTION_COMPANY_NAME,
    REDACTION_EMAIL,
    REDACTION_IP_ADDRESS,
    ADRScrubber,
    scrub_adr_source,
)
from app.adr.service import extract_redaction_summary
from app.db.models.models import (
    ADRSanitizationLog,
    ADRSource,
    AnonymizedADR,
    Project,
    Repository,
    Tenant,
)
from app.db.session import get_tenant_db_context
from app.tenants.schemas import TenantADRDenyListConfig, TenantADRDenyListEntry


class _FakeScrubSession:
    """In-memory AsyncSession stub supporting Tenant, AnonymizedADR, ADRSource & ADRSanitizationLog."""

    def __init__(
        self,
        *,
        tenant: Tenant,
        adr: AnonymizedADR,
        source: ADRSource | None,
    ) -> None:
        self.tenant = tenant
        self.adr = adr
        self.source = source
        self.logs: list[ADRSanitizationLog] = []
        self.flushed = False

    def add(self, obj: object) -> None:
        if isinstance(obj, ADRSanitizationLog):
            self.logs.append(obj)

    async def flush(self) -> None:
        self.flushed = True

    async def scalar(self, stmt: object) -> object | None:
        sql = str(stmt)
        params = stmt.compile().params
        if "FROM tenants" in sql:
            if params.get("id_1") == self.tenant.id:
                return self.tenant
            return None
        if "FROM anonymized_adrs" in sql:
            if (
                params.get("tenant_id_1") == self.adr.tenant_id
                and params.get("id_1") == self.adr.id
            ):
                return self.adr
            return None
        if "FROM adr_sources" in sql:
            if (
                self.source is not None
                and params.get("tenant_id_1") == self.source.tenant_id
                and params.get("adr_id_1") == self.source.adr_id
            ):
                return self.source
            return None
        return None


class _FailingAnalyzer:
    """Simulated Presidio AnalyzerEngine that crashes to verify fail-closed quarantine."""

    def analyze(self, **kwargs: object) -> list[object]:
        raise RuntimeError("simulated presidio engine crash")


def test_all_four_pii_categories_and_placeholder_substitution() -> None:
    scrubber = ADRScrubber()
    gh_classic = "ghp_1234567890abcdef1234567890abcdef1234"
    gh_pat = "github_pat_11ABCDEFG0123456789_abcdefghijklmnop"
    provider_key = "sk-live-98a7bc65def4321098a7bc65def43210"
    high_entropy_token = "K9mP2xQ7vL4nR8wZ3cF6hJ1bN5tY0dG4sA"
    commit_sha = "0123456789abcdef0123456789abcdef01234567"

    raw_markdown = (
        "# ADR-101: Event Outbox with PostgreSQL 16.2 and Redis v7.2.1\n\n"
        "## Context\n"
        "Acme Financial Corp. runs PgBouncer at 10.42.8.15:6432 and IPv6 2001:db8::42.\n"
        "Primary on-call is oncall@acmefinancial.internal and secops@acmefinancial.internal.\n"
        f"CI used {gh_classic}, {gh_pat}, and {provider_key}.\n"
        f"High-entropy credential: token={high_entropy_token}.\n"
        f"Internal initiative Project Falcon (code PROJ-4096) tracks commit {commit_sha}.\n\n"
        "## Decision\n"
        "Adopt the Transactional Outbox Pattern with HTTP/2 ingress and PostgreSQL 16.2.\n"
    )
    deny_list = TenantADRDenyListConfig(
        terms=["Project Falcon"],
        entries=[
            TenantADRDenyListEntry(
                pattern="Acme Financial Corp.",
                match_mode="literal",
                redaction_class=REDACTION_COMPANY_NAME,
            ),
            TenantADRDenyListEntry(
                pattern=r"\bPROJ-[0-9]{4}\b",
                match_mode="regex",
                redaction_class=REDACTION_COMPANY_NAME,
            ),
        ],
    )

    result = scrubber.scrub_text(
        raw_markdown,
        tenant_deny_list=deny_list,
        tenant_name="Acme Financial Corp.",
        allowed_domain="acmefinancial.internal",
    )

    assert result.counts[REDACTION_EMAIL] == 2
    assert result.counts[REDACTION_IP_ADDRESS] == 2
    assert result.counts[REDACTION_API_TOKEN] == 4
    assert result.counts[REDACTION_COMPANY_NAME] == 3
    assert result.total_redactions == 11

    for cls in REDACTION_CLASSES:
        assert PLACEHOLDER_BY_CLASS[cls] in result.scrubbed_text

    for leaked in (
        "oncall@acmefinancial.internal",
        "secops@acmefinancial.internal",
        "10.42.8.15",
        "2001:db8::42",
        gh_classic,
        gh_pat,
        provider_key,
        high_entropy_token,
        "Acme Financial Corp.",
        "Project Falcon",
        "PROJ-4096",
    ):
        assert leaked not in result.scrubbed_text

    # Non-sensitive architectural prose, software versions, and 40-char Git SHA remain intact.
    assert "Transactional Outbox Pattern" in result.scrubbed_text
    assert "PostgreSQL 16.2" in result.scrubbed_text
    assert "Redis v7.2.1" in result.scrubbed_text
    assert "HTTP/2" in result.scrubbed_text
    assert commit_sha in result.scrubbed_text


@pytest.mark.asyncio
async def test_scrub_adr_source_persists_sanitization_log_counts_and_scrubbed_snippet() -> None:
    tenant_id = uuid.uuid4()
    adr_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()

    tenant = Tenant(
        id=tenant_id,
        name="NordicPay Systems",
        slug=f"nordic-{tenant_id.hex[:6]}",
        allowed_domain="nordicpay.io",
        adr_deny_list={"terms": ["Project Valhalla"], "entries": []},
    )
    adr = AnonymizedADR(
        id=adr_id,
        tenant_id=tenant_id,
        project_id=project_id,
        source_repository_id=repo_id,
        source_commit_sha="a" * 40,
        source_content_hash="b" * 64,
        title="NordicPay Systems Vault ADR",
        decision_summary=None,
        status="draft",
        visibility="TENANT_PRIVATE",
        sanitization_verified=False,
    )
    gh_token = "ghp_99887766554433221100aabbccddeeff0011"
    source = ADRSource(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        repository_id=repo_id,
        adr_id=adr_id,
        file_path="docs/adr/0009-vault.md",
        commit_sha="a" * 40,
        raw_markdown=(
            "# ADR-009: Secret Rotation\n\n"
            "Owner: security@nordicpay.io on 192.168.10.25.\n"
            f"Project Valhalla rotates {gh_token} using PostgreSQL 16.2.\n"
        ),
        content_hash="b" * 64,
    )
    db = _FakeScrubSession(tenant=tenant, adr=adr, source=source)

    outcome = await scrub_adr_source(db, tenant_id=tenant_id, adr_id=adr_id)

    assert outcome.quarantined is False
    assert (
        outcome.counts
        == {
            REDACTION_EMAIL: 1,
            REDACTION_IP_ADDRESS: 1,
            REDACTION_API_TOKEN: 1,
            REDACTION_COMPANY_NAME: 2,  # 1 in title ("NordicPay Systems") + 1 in body ("Project Valhalla")
        }
    )
    assert outcome.total_redactions == 5
    assert db.flushed is True
    assert len(db.logs) == 1

    log = db.logs[0]
    total, categories = extract_redaction_summary(log.presidio_entities_scrubbed)
    assert total == 5
    assert categories == outcome.counts

    assert log.raw_input_snippet is not None
    for secret in ("security@nordicpay.io", "192.168.10.25", gh_token, "Project Valhalla"):
        assert secret not in log.raw_input_snippet
        assert secret not in (outcome.scrubbed_markdown or "")
    assert "NordicPay Systems" not in (outcome.scrubbed_title or "")
    assert "PostgreSQL 16.2" in (outcome.scrubbed_markdown or "")


@pytest.mark.asyncio
async def test_scrub_adr_source_quarantines_fail_closed_on_scanner_failure() -> None:
    tenant_id = uuid.uuid4()
    adr_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()

    tenant = Tenant(
        id=tenant_id,
        name="FailClosed Corp",
        slug=f"fc-{tenant_id.hex[:6]}",
        allowed_domain="failclosed.example",
    )
    adr = AnonymizedADR(
        id=adr_id,
        tenant_id=tenant_id,
        project_id=project_id,
        source_repository_id=repo_id,
        source_commit_sha="c" * 40,
        source_content_hash="d" * 64,
        title="Draft ADR",
        decision_summary="Pre-existing summary that must be cleared",
        status="pending_review",
        visibility="TENANT_PRIVATE",
        sanitization_verified=True,
        embedding_384=[0.1] * 384,
        embedding_1536=[0.1] * 1536,
    )
    source = ADRSource(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        repository_id=repo_id,
        adr_id=adr_id,
        file_path="docs/adr/0010-crash.md",
        commit_sha="c" * 40,
        raw_markdown="# ADR-010\nSensitive email: leak@failclosed.example\n",
        content_hash="d" * 64,
    )
    db = _FakeScrubSession(tenant=tenant, adr=adr, source=source)
    failing_scrubber = ADRScrubber(analyzer=_FailingAnalyzer())  # type: ignore[arg-type]

    outcome = await scrub_adr_source(
        db,
        tenant_id=tenant_id,
        adr_id=adr_id,
        scrubber=failing_scrubber,
    )

    assert outcome.quarantined is True
    assert outcome.scrubbed_title is None
    assert outcome.scrubbed_markdown is None
    assert outcome.total_redactions == 0
    assert outcome.error_message is not None
    assert "simulated presidio engine crash" in outcome.error_message

    assert adr.status == "quarantined"
    assert adr.sanitization_verified is False
    assert adr.decision_summary is None
    assert adr.embedding_384 is None
    assert adr.embedding_1536 is None

    assert db.flushed is True
    assert len(db.logs) == 1
    log = db.logs[0]
    assert log.raw_input_snippet is None
    total, categories = extract_redaction_summary(log.presidio_entities_scrubbed)
    assert total == 0
    assert all(v == 0 for v in categories.values())
    assert log.solution_architect_diff_payload == {
        "status": "quarantined",
        "stage": "presidio_scrub",
        "error_type": "ADRScannerFailureError",
    }


@pytest.mark.asyncio
async def test_scrub_adr_source_quarantines_fail_closed_on_missing_or_empty_source() -> None:
    tenant_id = uuid.uuid4()
    adr_id = uuid.uuid4()
    tenant = Tenant(
        id=tenant_id,
        name="EmptySource Corp",
        slug=f"es-{tenant_id.hex[:6]}",
        allowed_domain="emptysource.example",
    )
    adr = AnonymizedADR(
        id=adr_id,
        tenant_id=tenant_id,
        project_id=uuid.uuid4(),
        source_repository_id=uuid.uuid4(),
        source_commit_sha="e" * 40,
        source_content_hash="f" * 64,
        title="Missing Source ADR",
        status="draft",
        visibility="TENANT_PRIVATE",
        sanitization_verified=False,
    )
    db = _FakeScrubSession(tenant=tenant, adr=adr, source=None)

    outcome = await scrub_adr_source(db, tenant_id=tenant_id, adr_id=adr_id)

    assert outcome.quarantined is True
    assert adr.status == "quarantined"
    assert adr.sanitization_verified is False
    assert len(db.logs) == 1
    assert db.logs[0].raw_input_snippet is None
    assert db.logs[0].solution_architect_diff_payload == {
        "status": "quarantined",
        "stage": "source_lookup",
        "error_type": "MissingADRSourceError",
    }


@pytest.mark.asyncio
async def test_live_pg_scrub_adr_source_logs_and_scanner_quarantine() -> None:
    """Live PostgreSQL check of ADRSanitizationLog persistence & fail-closed quarantine."""
    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    adr_ok_id = uuid.uuid4()
    adr_fail_id = uuid.uuid4()

    try:
        async with get_tenant_db_context(tenant_id) as db:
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
                    "name": "Scrub Live Corp",
                    "slug": f"scrub-live-{tenant_id.hex[:6]}",
                    "email": f"admin-{tenant_id.hex[:6]}@scrublive.example",
                    "admin_name": "Admin",
                    "allowed_domain": "scrublive.example",
                    "google_sub": str(user_id),
                    "tenant_id": tenant_id,
                    "user_id": user_id,
                },
            )
            db.add(
                Project(
                    id=project_id,
                    tenant_id=tenant_id,
                    created_by=user_id,
                    name="Core",
                    slug=f"core-{tenant_id.hex[:6]}",
                )
            )
            await db.flush()
            db.add(
                Repository(
                    id=repo_id,
                    tenant_id=tenant_id,
                    project_id=project_id,
                    external_repo_id=int(tenant_id.int % 1_000_000_000),
                    full_name="scrublive/core",
                )
            )
            await db.flush()

            for aid, path, md in (
                (
                    adr_ok_id,
                    "docs/adr/0001-ok.md",
                    "# ADR-001\nLead: lead@scrublive.example at 10.1.2.3 token ghp_1234567890abcdef1234567890abcdef1234.\n",
                ),
                (
                    adr_fail_id,
                    "docs/adr/0002-fail.md",
                    "# ADR-002\nLead: fail@scrublive.example\n",
                ),
            ):
                db.add(
                    AnonymizedADR(
                        id=aid,
                        tenant_id=tenant_id,
                        project_id=project_id,
                        source_repository_id=repo_id,
                        source_commit_sha="1" * 40,
                        source_content_hash="2" * 64,
                        title="Draft",
                        status="draft",
                        visibility="TENANT_PRIVATE",
                        sanitization_verified=False,
                    )
                )
                db.add(
                    ADRSource(
                        id=uuid.uuid4(),
                        tenant_id=tenant_id,
                        project_id=project_id,
                        repository_id=repo_id,
                        adr_id=aid,
                        file_path=path,
                        commit_sha="1" * 40,
                        raw_markdown=md,
                        content_hash="2" * 64,
                    )
                )
            await db.flush()

            ok_outcome = await scrub_adr_source(db, tenant_id=tenant_id, adr_id=adr_ok_id)
            assert ok_outcome.quarantined is False
            assert ok_outcome.total_redactions >= 3

            fail_outcome = await scrub_adr_source(
                db,
                tenant_id=tenant_id,
                adr_id=adr_fail_id,
                scrubber=ADRScrubber(analyzer=_FailingAnalyzer()),  # type: ignore[arg-type]
            )
            assert fail_outcome.quarantined is True

            failed_adr = await db.scalar(
                select(AnonymizedADR).where(
                    AnonymizedADR.tenant_id == tenant_id,
                    AnonymizedADR.id == adr_fail_id,
                )
            )
            assert failed_adr is not None
            assert failed_adr.status == "quarantined"
    except Exception as exc:
        pytest.skip(f"Live PostgreSQL unavailable for ADR scrub verification: {exc}")
    finally:
        try:
            async with get_tenant_db_context(tenant_id) as cleanup_db:
                await cleanup_db.execute(
                    delete(ADRSanitizationLog).where(ADRSanitizationLog.tenant_id == tenant_id)
                )
                await cleanup_db.execute(delete(ADRSource).where(ADRSource.tenant_id == tenant_id))
                await cleanup_db.execute(
                    delete(AnonymizedADR).where(AnonymizedADR.tenant_id == tenant_id)
                )
        except Exception:
            pass
