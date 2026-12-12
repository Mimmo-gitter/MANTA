"""Automated pytest suite for TASK-411-2 (SCRUM-635 / STORY-411 — US-57).

Verifies:
1. AST-diff scoping: generated and executed mutants touch only changed AST lines.
2. Passing refactoring (>=85% mutation score) passes within the <120s budget.
3. Injected-defect refactoring (<85% mutation score) fails with surviving mutants listed.
4. Cumulative latency stays within the <120s budget.
"""

from __future__ import annotations

from pathlib import Path
import shutil
import time
import uuid

from app.verification import (
    DEFAULT_BASELINE_MUTATION_SCORE,
    DEFAULT_LOCAL_SANDBOX_IMAGE,
    DiffTargetedMutationEngine,
    MutantStatus,
    MutationOperator,
    MutationVerificationRequest,
    SandboxFailureCode,
    TestRunStatus,
    create_local_sandbox_runner,
    generate_mutants_for_source,
    parse_unified_diff,
)

FIXTURE_DIR = Path(__file__).resolve().parent / "fixtures" / "auth_service_sample"
BUDGET_SECONDS = 120.0


def _copy_auth_fixture(dest: Path) -> Path:
    shutil.copytree(
        FIXTURE_DIR,
        dest,
        ignore=shutil.ignore_patterns("__pycache__", ".pytest_cache"),
    )
    return dest


def test_ast_diff_scoping_targets_only_changed_lines_in_token_service() -> None:
    token_file = FIXTURE_DIR / "src" / "auth_service_sample" / "token_service.py"
    source = token_file.read_text(encoding="utf-8")

    # Target only signature and revocation checks in verify_access_token (lines 107, 122)
    diff = (
        "--- a/src/auth_service_sample/token_service.py\n"
        "+++ b/src/auth_service_sample/token_service.py\n"
        "@@ -107,1 +107,1 @@\n"
        "+    if not hmac.compare_digest(expected_sig, provided_sig):\n"
        "@@ -122,1 +122,1 @@\n"
        "+    if token_store is not None and token_store.is_revoked(str(claims['jti'])):\n"
    )
    parsed = parse_unified_diff(diff)
    assert list(parsed.keys()) == ["src/auth_service_sample/token_service.py"]
    changed_lines = parsed["src/auth_service_sample/token_service.py"]
    assert changed_lines == {107, 122}

    mutants = generate_mutants_for_source(
        "src/auth_service_sample/token_service.py",
        source,
        changed_lines=changed_lines,
    )
    assert mutants, "Expected AST mutants on changed lines 107 and 122"
    assert all(m.file_path == "src/auth_service_sample/token_service.py" for m in mutants)
    assert all(m.line in changed_lines for m in mutants)
    # Untouched functions (TokenStore 20-30, _b64url_* 33-39, issue_access_token 42-82)
    assert all(not (20 <= m.line <= 82) for m in mutants)


async def test_passing_refactoring_meets_85_percent_baseline_within_120s_budget(
    tmp_path: Path,
) -> None:
    ws = _copy_auth_fixture(tmp_path / "passing_ws")
    diff = (
        "--- a/src/auth_service_sample/token_service.py\n"
        "+++ b/src/auth_service_sample/token_service.py\n"
        "@@ -107,1 +107,1 @@\n"
        "+    if not hmac.compare_digest(expected_sig, provided_sig):\n"
        "@@ -122,1 +122,1 @@\n"
        "+    if token_store is not None and token_store.is_revoked(str(claims['jti'])):\n"
    )
    changed_lines = parse_unified_diff(diff)["src/auth_service_sample/token_service.py"]

    engine = DiffTargetedMutationEngine(runner=create_local_sandbox_runner())
    started = time.monotonic()
    res = await engine.run(
        MutationVerificationRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            workspace_path=str(ws),
            unified_diff=diff,
            image=DEFAULT_LOCAL_SANDBOX_IMAGE,
            baseline_mutation_score=DEFAULT_BASELINE_MUTATION_SCORE,
            timeout_seconds=BUDGET_SECONDS,
            test_paths=["tests/test_unit_auth.py"],
        )
    )
    elapsed = time.monotonic() - started

    assert res.baseline_passed is True
    assert res.status == TestRunStatus.PASSED
    assert res.passed is True
    assert res.failure_code is None
    assert res.total_mutants >= 3
    assert res.mutation_score >= 0.85
    assert res.surviving_mutants == []
    assert all(
        m.file_path == "src/auth_service_sample/token_service.py" for m in res.mutant_results
    )
    assert all(m.line in changed_lines for m in res.mutant_results)
    assert all(m.status == MutantStatus.KILLED for m in res.mutant_results)
    assert res.total_duration_ms < int(BUDGET_SECONDS * 1000)
    assert elapsed < BUDGET_SECONDS


async def test_injected_defect_refactoring_fails_below_85_percent_and_lists_surviving_mutants(
    tmp_path: Path,
) -> None:
    ws = _copy_auth_fixture(tmp_path / "defect_ws")
    token_path = ws / "src" / "auth_service_sample" / "token_service.py"
    original_text = token_path.read_text(encoding="utf-8")

    # Inject a subtle refactoring defect: untested upper-bound length guard before
    # revocation check that passes baseline tests while leaving surviving AST mutants.
    target = '    if token_store is not None and token_store.is_revoked(str(claims["jti"])):\n'
    replacement = (
        "    if len(raw_token) > 10_000 and token_store is not None:\n"
        '        token_store.is_revoked("")\n'
        '    if token_store is not None and token_store.is_revoked(str(claims["jti"])):\n'
    )
    assert target in original_text
    token_path.write_text(original_text.replace(target, replacement, 1), encoding="utf-8")

    diff = (
        "--- a/src/auth_service_sample/token_service.py\n"
        "+++ b/src/auth_service_sample/token_service.py\n"
        "@@ -122,1 +122,3 @@\n"
        "+    if len(raw_token) > 10_000 and token_store is not None:\n"
        '+        token_store.is_revoked("")\n'
        '     if token_store is not None and token_store.is_revoked(str(claims["jti"])):\n'
    )
    changed_lines = parse_unified_diff(diff)["src/auth_service_sample/token_service.py"]

    engine = DiffTargetedMutationEngine(runner=create_local_sandbox_runner())
    started = time.monotonic()
    res = await engine.run(
        MutationVerificationRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            workspace_path=str(ws),
            unified_diff=diff,
            image=DEFAULT_LOCAL_SANDBOX_IMAGE,
            baseline_mutation_score=0.85,
            timeout_seconds=BUDGET_SECONDS,
            test_paths=["tests/test_unit_auth.py"],
        )
    )
    elapsed = time.monotonic() - started

    assert res.baseline_passed is True
    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.passed is False
    assert res.failure_code == SandboxFailureCode.MUTATION_SCORE_BELOW_BASELINE
    assert res.mutation_score < 0.85
    assert res.survived_mutants > 0
    assert len(res.surviving_mutants) == res.survived_mutants
    for sm in res.surviving_mutants:
        assert sm.mutant_id
        assert sm.file_path == "src/auth_service_sample/token_service.py"
        assert sm.line in changed_lines
        assert sm.operator in set(MutationOperator)
        assert sm.original_code
        assert sm.mutated_code
    assert res.total_duration_ms < int(BUDGET_SECONDS * 1000)
    assert elapsed < BUDGET_SECONDS
