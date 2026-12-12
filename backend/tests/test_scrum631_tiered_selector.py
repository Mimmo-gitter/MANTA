"""SCRUM-631 (TASK-410-1 / US-56): 3-Tier Test Selector, SCIP traversal, FlakyTest & Orchestrator tests."""

from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import time
import uuid

import pytest
from sqlalchemy import delete, pool, select, text
from sqlalchemy.ext.asyncio import create_async_engine

from app.config import settings
from app.db.models.models import (
    FlakyTest,
    Project,
    Repository,
    TestResult,
    TestRun,
)
from app.db.session import async_engine, get_tenant_db_context
from app.refactoring.scip_codec import ParsedScipIndex, ScipCallEdge, ScipSymbolRecord
from app.refactoring.symbol_graph import InMemorySymbolGraph
from app.verification.policy import parse_and_validate_pinned_image, resolve_seccomp_profile_path
from app.verification.schemas import (
    SandboxExecutionRequest,
    SandboxExecutionResult,
    SandboxFailureCode,
    SandboxRuntimeMode,
    TestRunStatus,
    VerificationVerdict,
)
from app.verification.service import execute_tiered_verification_run
from app.verification.static_gates import TierStatus
from app.verification.tiered_selector import (
    TieredSelectionRequest,
    TieredTestOrchestrator,
    TieredTestSelector,
    TierName,
)

TESTS_DIR = Path(__file__).resolve().parent
FIXTURE_WORKSPACE = TESTS_DIR / "fixtures" / "auth_service_sample"
PINNED_TEST_IMAGE = "manta-sandbox:test@sha256:" + ("a" * 64)


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


def _sample_symbol_graph() -> InMemorySymbolGraph:
    parsed = ParsedScipIndex(
        tool_name="scip-python",
        tool_version="0.1.0",
        project_root=str(FIXTURE_WORKSPACE),
        symbols=[
            ScipSymbolRecord(
                symbol="auth_service_sample.token_service#verify_access_token().",
                display_name="verify_access_token",
                file_path="src/auth_service_sample/token_service.py",
                line=55,
                kind="function",
            ),
            ScipSymbolRecord(
                symbol="auth_service_sample.callers#ApiGatewayMiddleware.authorize_request().",
                display_name="ApiGatewayMiddleware.authorize_request",
                file_path="src/auth_service_sample/callers.py",
                line=20,
                kind="method",
            ),
            ScipSymbolRecord(
                symbol="auth_service_sample.callers#SessionRefreshWorker.rotate_token().",
                display_name="SessionRefreshWorker.rotate_token",
                file_path="src/auth_service_sample/callers.py",
                line=45,
                kind="method",
            ),
        ],
        edges=[
            ScipCallEdge(
                caller="auth_service_sample.callers#ApiGatewayMiddleware.authorize_request().",
                callee="auth_service_sample.token_service#verify_access_token().",
            ),
            ScipCallEdge(
                caller="auth_service_sample.callers#SessionRefreshWorker.rotate_token().",
                callee="auth_service_sample.token_service#verify_access_token().",
            ),
        ],
    )
    return InMemorySymbolGraph.from_parsed_index(parsed, commit_sha="1" * 40)


def test_selector_resolves_tier1_tier2_scip_and_tier3_on_auth_service_sample() -> None:
    """Verify Tier 1 (AST/coverage unit), Tier 2 (SCIP callers integration), and Tier 3 (regression)."""
    selector = TieredTestSelector(symbol_graph=_sample_symbol_graph())
    diff = """diff --git a/src/auth_service_sample/token_service.py b/src/auth_service_sample/token_service.py
--- a/src/auth_service_sample/token_service.py
+++ b/src/auth_service_sample/token_service.py
@@ -65,3 +65,3 @@ def verify_access_token(
-    return claims
+    return claims
"""
    req = TieredSelectionRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        workspace_path=str(FIXTURE_WORKSPACE),
        unified_diff=diff,
        changed_files=["src/auth_service_sample/token_service.py"],
        changed_symbols=["verify_access_token"],
        coverage_map={
            "src/auth_service_sample/token_service.py": [
                "tests/test_unit_auth.py::test_issue_and_verify_access_token_lifecycle"
            ]
        },
        image=PINNED_TEST_IMAGE,
    )
    plan = selector.select(req)

    assert "src/auth_service_sample/token_service.py" in plan.changed_files
    assert "verify_access_token" in plan.changed_symbols
    assert any("test_unit_auth.py::" in t for t in plan.tier_1_targets)
    assert "src/auth_service_sample/callers.py" in plan.scip_related_files
    assert "tests/test_integration_auth.py" in plan.tier_2_targets
    assert "tests/test_regression_auth.py" in plan.tier_3_targets


@pytest.mark.asyncio
async def test_orchestrator_runs_tiers_sequentially_and_handles_flaky_retries() -> None:
    """Verify sequential execution, short-circuit on real failure, and FlakyTest quarantine."""
    selector = TieredTestSelector(symbol_graph=_sample_symbol_graph())
    orchestrator = TieredTestOrchestrator(selector=selector)
    digest = parse_and_validate_pinned_image(PINNED_TEST_IMAGE).canonical

    # Case A: Tier 1 fails with non-flaky test -> Tiers 2 & 3 are short-circuited to SKIPPED
    executed_kinds: list[str] = []

    async def _fail_tier1_executor(req: SandboxExecutionRequest) -> SandboxExecutionResult:
        executed_kinds.append(req.kind)
        return SandboxExecutionResult(
            status=TestRunStatus.VERIFICATION_FAILED,
            exit_code=1,
            duration_ms=25,
            failure_code=SandboxFailureCode.TEST_EXECUTION_FAILED,
            runtime=SandboxRuntimeMode.RUNC,
            fallback_used=True,
            image_digest=digest,
            container_name=f"c-{req.kind}",
            stdout="tests/test_unit_auth.py::test_real_bug FAILED\n1 failed in 0.02s\n",
        )

    base_req = TieredSelectionRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        workspace_path=str(FIXTURE_WORKSPACE),
        changed_files=["src/auth_service_sample/token_service.py"],
        changed_symbols=["verify_access_token"],
        image=PINNED_TEST_IMAGE,
    )
    rep_fail = await orchestrator.execute(
        base_req,
        flaky_rates={"test_real_bug": 0.02},
        sandbox_executor=_fail_tier1_executor,
    )
    assert rep_fail.passed is False
    assert rep_fail.status == TestRunStatus.VERIFICATION_FAILED
    assert rep_fail.failed_stage == "tier_1"
    assert executed_kinds == ["tier_1"]
    tier_map = {t.tier: t for t in rep_fail.tiers}
    assert tier_map[TierName.TIER_1].status == TierStatus.FAILED
    assert tier_map[TierName.TIER_2].status == TierStatus.SKIPPED
    assert tier_map[TierName.TIER_3].status == TierStatus.SKIPPED

    # Case B: Tier 1 fails on a known high-flake test (>= 0.20) -> retried & quarantined, Tiers 2 & 3 pass
    calls_case_b: list[str] = []

    async def _flaky_executor(req: SandboxExecutionRequest) -> SandboxExecutionResult:
        calls_case_b.append(req.kind)
        if req.kind == "tier_1":
            return SandboxExecutionResult(
                status=TestRunStatus.VERIFICATION_FAILED,
                exit_code=1,
                duration_ms=20,
                failure_code=SandboxFailureCode.TEST_EXECUTION_FAILED,
                runtime=SandboxRuntimeMode.RUNC,
                fallback_used=True,
                image_digest=digest,
                container_name="c-t1",
                stdout=(
                    "tests/test_unit_auth.py::test_password_hashing_and_constant_time_verification PASSED\n"
                    "tests/test_unit_auth.py::test_flaky_clock FAILED\n"
                ),
            )
        return SandboxExecutionResult(
            status=TestRunStatus.PASSED,
            exit_code=0,
            duration_ms=15,
            runtime=SandboxRuntimeMode.RUNC,
            fallback_used=True,
            image_digest=digest,
            container_name=f"c-{req.kind}",
            stdout=f"{req.command[-1]}::test_ok PASSED\n1 passed in 0.01s\n",
        )

    rep_flaky = await orchestrator.execute(
        base_req,
        flaky_rates={"test_flaky_clock": 0.40},
        sandbox_executor=_flaky_executor,
    )
    assert rep_flaky.passed is True
    assert rep_flaky.status == TestRunStatus.PASSED
    assert calls_case_b == ["tier_1", "tier_1_retry", "tier_2", "tier_3"]
    flaky_t1 = next(t for t in rep_flaky.tiers if t.tier == TierName.TIER_1)
    assert flaky_t1.retried_flaky == 1
    assert flaky_t1.flaky_quarantined == ["tests/test_unit_auth.py::test_flaky_clock"]


@pytest.mark.asyncio
async def test_execute_tiered_verification_run_persists_test_run_and_flaky_rates_in_postgres(
    tmp_path: Path,
) -> None:
    """Verify PostgreSQL RLS persistence of TestRun + per-tier TestResult rows and FlakyTest lookup."""
    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
    repo_copy = tmp_path / "auth_service_sample"
    shutil.copytree(FIXTURE_WORKSPACE, repo_copy)

    try:
        async with admin_engine.begin() as conn:
            suffix = tenant_id.hex[:8]
            await conn.execute(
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
                    "name": f"Tiered Test {suffix}",
                    "slug": f"tiered-{suffix}",
                    "email": f"tiered-{suffix}@manta.local",
                    "admin_name": "Tiered Admin",
                    "google_sub": str(user_id),
                    "tenant_id": tenant_id,
                    "user_id": user_id,
                },
            )

        async with get_tenant_db_context(tenant_id) as db:
            proj = Project(
                tenant_id=tenant_id,
                created_by=user_id,
                name="Tiered Proj",
                slug=f"tiered-proj-{tenant_id.hex[:6]}",
            )
            db.add(proj)
            await db.flush()
            repo = Repository(
                tenant_id=tenant_id,
                project_id=proj.id,
                external_repo_id=int(time.time() * 1000) % 2_000_000_000,
                full_name=f"acme/tiered-{tenant_id.hex[:6]}",
            )
            db.add(repo)
            await db.flush()
            db.add(
                FlakyTest(
                    tenant_id=tenant_id,
                    repository_id=repo.id,
                    test_name="test_known_flake",
                    flake_rate=0.35,
                )
            )
            await db.flush()
            repo_id = repo.id

        digest = parse_and_validate_pinned_image(PINNED_TEST_IMAGE).canonical

        class _MockSandboxRunner:
            def __init__(self) -> None:
                from app.verification.schemas import SandboxConfinementPolicy

                self.seccomp_profile_path = resolve_seccomp_profile_path()
                self.policy = SandboxConfinementPolicy(
                    runtime=SandboxRuntimeMode.RUNC, fallback_used=True
                )

            async def execute(
                self, req: SandboxExecutionRequest, *, test_run_id: uuid.UUID | None = None
            ) -> SandboxExecutionResult:
                return SandboxExecutionResult(
                    status=TestRunStatus.PASSED,
                    exit_code=0,
                    duration_ms=12,
                    runtime=SandboxRuntimeMode.RUNC,
                    fallback_used=True,
                    image_digest=digest,
                    container_name=f"sbx-{req.kind}",
                    stdout=f"{req.command[-1]}::test_sample PASSED\n1 passed in 0.01s\n",
                )

        mock_runner = _MockSandboxRunner()
        report = await execute_tiered_verification_run(
            TieredSelectionRequest(
                tenant_id=tenant_id,
                repository_id=repo_id,
                workspace_path=str(repo_copy),
                changed_files=["src/auth_service_sample/token_service.py"],
                changed_symbols=["verify_access_token"],
                image=PINNED_TEST_IMAGE,
            ),
            runner=mock_runner,  # type: ignore[arg-type]
            symbol_graph=_sample_symbol_graph(),
        )
        assert report.passed is True
        assert [t.tier for t in report.tiers] == [TierName.TIER_1, TierName.TIER_2, TierName.TIER_3]

        async with get_tenant_db_context(tenant_id) as db:
            run_row = (
                await db.scalars(
                    select(TestRun).where(
                        TestRun.tenant_id == tenant_id,
                        TestRun.repository_id == repo_id,
                        TestRun.kind == "tiered",
                    )
                )
            ).one()
            assert run_row.verdict == VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS.value
            results = (
                await db.scalars(
                    select(TestResult).where(
                        TestResult.tenant_id == tenant_id,
                        TestResult.test_run_id == run_row.id,
                    )
                )
            ).all()
            assert {r.test_name for r in results} == {"__tier_1__", "__tier_2__", "__tier_3__"}
    finally:
        async with admin_engine.begin() as conn:
            await conn.execute(delete(TestResult).where(TestResult.tenant_id == tenant_id))
            await conn.execute(delete(TestRun).where(TestRun.tenant_id == tenant_id))
            await conn.execute(delete(FlakyTest).where(FlakyTest.tenant_id == tenant_id))
            await conn.execute(delete(Repository).where(Repository.tenant_id == tenant_id))
            await conn.execute(delete(Project).where(Project.tenant_id == tenant_id))
            await conn.execute(
                text("DELETE FROM user_roles WHERE tenant_id = :tid"), {"tid": tenant_id}
            )
            await conn.execute(text("DELETE FROM users WHERE tenant_id = :tid"), {"tid": tenant_id})
            await conn.execute(text("DELETE FROM tenants WHERE id = :tid"), {"tid": tenant_id})
        await admin_engine.dispose()
        await async_engine.dispose()
