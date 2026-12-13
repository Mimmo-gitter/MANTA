"""Automated pytest suite for TASK-410-2 (SCRUM-632 / STORY-410 — US-56).

Verifies running Tiers 1-3 against `auth_service_sample`:
1. Exact Tier 1, Tier 2, and Tier 3 selection counts.
2. Real end-to-end execution of all 3 tiers reporting accurate executed/passed counts.
3. Accurate executed/failed/skipped reporting when a mid-tier (Tier 2) fails.
"""

from __future__ import annotations

from pathlib import Path
import shutil
import uuid

from app.refactoring.scip_codec import ParsedScipIndex, ScipCallEdge, ScipSymbolRecord
from app.refactoring.symbol_graph import InMemorySymbolGraph
from app.verification import (
    DEFAULT_LOCAL_SANDBOX_IMAGE,
    TestRunStatus,
    TieredSelectionRequest,
    TieredTestOrchestrator,
    TieredTestSelector,
    TierName,
    TierStatus,
    create_local_sandbox_runner,
)

FIXTURE_WORKSPACE = Path(__file__).resolve().parent / "fixtures" / "auth_service_sample"


def _build_auth_symbol_graph(workspace: Path) -> InMemorySymbolGraph:
    parsed = ParsedScipIndex(
        tool_name="scip-python",
        tool_version="0.1.0",
        project_root=str(workspace),
        symbols=[
            ScipSymbolRecord(
                symbol="auth_service_sample.token_service#verify_access_token().",
                display_name="verify_access_token",
                file_path="src/auth_service_sample/token_service.py",
                line=85,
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


def _copy_auth_workspace(dest: Path) -> Path:
    shutil.copytree(
        FIXTURE_WORKSPACE,
        dest,
        ignore=shutil.ignore_patterns("__pycache__", ".pytest_cache"),
    )
    return dest


def _make_selection_request(workspace: Path) -> TieredSelectionRequest:
    diff = (
        "diff --git a/src/auth_service_sample/token_service.py "
        "b/src/auth_service_sample/token_service.py\n"
        "--- a/src/auth_service_sample/token_service.py\n"
        "+++ b/src/auth_service_sample/token_service.py\n"
        "@@ -122,3 +122,3 @@ def verify_access_token(\n"
        "-    return claims\n"
        "+    return claims\n"
    )
    return TieredSelectionRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        workspace_path=str(workspace),
        unified_diff=diff,
        changed_files=["src/auth_service_sample/token_service.py"],
        changed_symbols=["verify_access_token"],
        coverage_map={
            "src/auth_service_sample/token_service.py": [
                "tests/test_unit_auth.py::test_issue_and_verify_access_token_lifecycle",
                "tests/test_unit_auth.py::test_invalid_token_signature_rejected",
            ]
        },
        image=DEFAULT_LOCAL_SANDBOX_IMAGE,
    )


def test_tiered_selector_exact_per_tier_selection_counts_on_auth_service_sample() -> None:
    selector = TieredTestSelector(symbol_graph=_build_auth_symbol_graph(FIXTURE_WORKSPACE))
    plan = selector.select(_make_selection_request(FIXTURE_WORKSPACE))

    assert plan.tier_1_targets == [
        "tests/test_unit_auth.py::test_issue_and_verify_access_token_lifecycle",
        "tests/test_unit_auth.py::test_invalid_token_signature_rejected",
    ]
    assert plan.tier_2_targets == ["tests/test_integration_auth.py"]
    assert plan.tier_3_targets == ["tests/test_regression_auth.py"]

    assert len(plan.tier_1_targets) == 2
    assert len(plan.tier_2_targets) == 1
    assert len(plan.tier_3_targets) == 1


async def test_tiered_orchestrator_executes_all_3_tiers_and_reports_exact_counts(
    tmp_path: Path,
) -> None:
    ws = _copy_auth_workspace(tmp_path / "clean_ws")
    orchestrator = TieredTestOrchestrator(
        runner=create_local_sandbox_runner(pinned_image=DEFAULT_LOCAL_SANDBOX_IMAGE),
        selector=TieredTestSelector(symbol_graph=_build_auth_symbol_graph(ws)),
    )
    report = await orchestrator.execute(_make_selection_request(ws))

    assert report.passed is True
    assert report.status == TestRunStatus.PASSED
    assert report.failed_stage is None
    assert len(report.tiers) == 3

    by_tier = {t.tier: t for t in report.tiers}

    t1 = by_tier[TierName.TIER_1]
    assert t1.status == TierStatus.PASSED
    assert len(t1.selected_targets) == 2
    assert t1.executed == 2
    assert t1.passed == 2
    assert t1.failed == 0

    t2 = by_tier[TierName.TIER_2]
    assert t2.status == TierStatus.PASSED
    assert t2.selected_targets == ["tests/test_integration_auth.py"]
    assert t2.executed == 3
    assert t2.passed == 3
    assert t2.failed == 0

    t3 = by_tier[TierName.TIER_3]
    assert t3.status == TierStatus.PASSED
    assert t3.selected_targets == ["tests/test_regression_auth.py"]
    assert t3.executed == 3
    assert t3.passed == 3
    assert t3.failed == 0


async def test_tiered_orchestrator_reports_accurate_counts_when_tier2_fails(
    tmp_path: Path,
) -> None:
    ws = _copy_auth_workspace(tmp_path / "tier2_fail_ws")
    callers_path = ws / "src" / "auth_service_sample" / "callers.py"
    original_callers = callers_path.read_text(encoding="utf-8")
    # Break AdminAuditCaller.unlock_user so Tier 1 (token_service unit tests) passes 2/2
    # while Tier 2 (test_integration_auth.py) fails and Tier 3 is short-circuited.
    broken_callers = original_callers.replace(
        "self._auth_service.unlock_account(target_email)",
        "pass",
        1,
    )
    assert broken_callers != original_callers
    callers_path.write_text(broken_callers, encoding="utf-8")

    orchestrator = TieredTestOrchestrator(
        runner=create_local_sandbox_runner(pinned_image=DEFAULT_LOCAL_SANDBOX_IMAGE),
        selector=TieredTestSelector(symbol_graph=_build_auth_symbol_graph(ws)),
    )
    report = await orchestrator.execute(_make_selection_request(ws))

    assert report.passed is False
    assert report.status == TestRunStatus.VERIFICATION_FAILED
    assert report.failed_stage == "tier_2"
    assert len(report.tiers) == 3

    by_tier = {t.tier: t for t in report.tiers}

    t1 = by_tier[TierName.TIER_1]
    assert t1.status == TierStatus.PASSED
    assert t1.executed == 2
    assert t1.passed == 2
    assert t1.failed == 0

    t2 = by_tier[TierName.TIER_2]
    assert t2.status == TierStatus.FAILED
    assert t2.executed == 3
    assert t2.failed >= 1
    assert t2.passed + t2.failed == t2.executed

    t3 = by_tier[TierName.TIER_3]
    assert t3.status == TierStatus.SKIPPED
    assert t3.selected_targets == ["tests/test_regression_auth.py"]
    assert t3.executed == 0
    assert t3.passed == 0
