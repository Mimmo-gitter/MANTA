"""Automated tests for TASK-411-1 (SCRUM-633 / US-57): Diff-targeted AST mutation engine."""

from __future__ import annotations

from pathlib import Path
import time
import uuid

from pydantic import ValidationError
import pytest

from app.verification import (
    DEFAULT_BASELINE_MUTATION_SCORE,
    DEFAULT_LOCAL_SANDBOX_IMAGE,
    MAX_FULL_MUTATION_TIMEOUT_SECONDS,
    MAX_SANDBOX_TIMEOUT_SECONDS,
    DiffTargetedMutationEngine,
    EphemeralSandboxRunner,
    MutantStatus,
    MutationOperator,
    MutationScope,
    MutationVerificationRequest,
    SandboxFailureCode,
    TestRunStatus,
    create_local_sandbox_runner,
    generate_mutants_for_source,
    parse_unified_diff,
)


def _create_sample_project(
    root: Path, *, weak_tests: bool = False, hang_in_test: bool = False
) -> Path:
    (root / "src" / "sample_pkg").mkdir(parents=True, exist_ok=True)
    (root / "tests").mkdir(parents=True, exist_ok=True)

    (root / "src" / "sample_pkg" / "__init__.py").write_text("", encoding="utf-8")
    (root / "src" / "sample_pkg" / "guard.py").write_text(
        "def unchanged_helper(flag: bool) -> int:\n"
        "    if flag:\n"
        "        return 1\n"
        "    return 0\n\n\n"
        "def evaluate_access(attempts: int, max_attempts: int, is_active: bool, bypass: bool) -> bool:\n"
        "    if not is_active:\n"
        "        return False\n"
        "    if attempts >= max_attempts and not bypass:\n"
        "        return False\n"
        "    return True\n",
        encoding="utf-8",
    )

    if hang_in_test:
        test_body = (
            "import time\n"
            "from sample_pkg.guard import evaluate_access, unchanged_helper\n\n"
            "def test_slow_guard() -> None:\n"
            "    time.sleep(0.35)\n"
            "    assert evaluate_access(1, 3, True, False) is True\n"
            "    assert unchanged_helper(True) == 1\n"
        )
    elif weak_tests:
        # Deliberately weak assertions that leave boundary/negation mutants alive
        test_body = (
            "from sample_pkg.guard import evaluate_access, unchanged_helper\n\n"
            "def test_weak_guard() -> None:\n"
            "    evaluate_access(1, 3, True, False)\n"
            "    assert unchanged_helper(True) == 1\n"
        )
    else:
        test_body = (
            "from sample_pkg.guard import evaluate_access, unchanged_helper\n\n"
            "def test_inactive_user_rejected() -> None:\n"
            "    assert evaluate_access(0, 3, False, False) is False\n\n"
            "def test_boundary_lockout() -> None:\n"
            "    assert evaluate_access(2, 3, True, False) is True\n"
            "    assert evaluate_access(3, 3, True, False) is False\n"
            "    assert evaluate_access(3, 3, True, True) is True\n\n"
            "def test_unchanged_helper() -> None:\n"
            "    assert unchanged_helper(True) == 1\n"
            "    assert unchanged_helper(False) == 0\n"
        )

    (root / "tests" / "test_guard.py").write_text(test_body, encoding="utf-8")
    return root


def test_parse_unified_diff_tracks_added_and_modified_python_lines_only() -> None:
    diff = (
        "--- a/README.md\n"
        "+++ b/README.md\n"
        "@@ -1,2 +1,3 @@\n"
        " # Title\n"
        "+New doc line\n"
        "--- a/src/sample_pkg/guard.py\n"
        "+++ b/src/sample_pkg/guard.py\n"
        "@@ -7,5 +7,5 @@\n"
        " def evaluate_access(attempts: int, max_attempts: int, is_active: bool, bypass: bool) -> bool:\n"
        "     if not is_active:\n"
        "         return False\n"
        "-    if attempts > max_attempts and not bypass:\n"
        "+    if attempts >= max_attempts and not bypass:\n"
        "         return False\n"
        "@@ -20,1 +20,2 @@\n"
        "-    return False\n"
        "+    return True\n"
    )
    parsed = parse_unified_diff(diff)
    assert list(parsed.keys()) == ["src/sample_pkg/guard.py"]
    assert parsed["src/sample_pkg/guard.py"] == {10, 20}


def test_generate_mutants_solely_targets_changed_ast_nodes_and_all_operators() -> None:
    source = (
        "def untouched_fn(x: int) -> bool:\n"
        "    if x > 0:\n"
        "        return True\n"
        "    return False\n\n\n"
        "def changed_fn(a: int, b: int, flag: bool, ready: bool) -> bool:\n"
        "    if flag and ready:\n"
        "        if a >= b:\n"
        "            return True\n"
        "    return False\n"
    )
    mutants = generate_mutants_for_source(
        "src/mod.py",
        source,
        changed_lines={8, 9, 10},
    )
    assert mutants, "Expected mutants on changed lines 8-10"
    assert all(m.line in {8, 9, 10} for m in mutants)
    assert all("untouched_fn" not in m.original_code for m in mutants)

    operators = {m.operator for m in mutants}
    assert MutationOperator.CONDITIONAL_INVERSION in operators
    assert MutationOperator.COMPARISON_BOUNDARY_SHIFT in operators
    assert MutationOperator.BOOLEAN_NEGATION in operators
    assert MutationOperator.RETURN_NEGATION in operators


async def test_diff_targeted_mutation_engine_passes_with_fast_fail_and_preserves_workspace(
    tmp_path: Path,
) -> None:
    ws = _create_sample_project(tmp_path)
    original_guard = (ws / "src" / "sample_pkg" / "guard.py").read_text(encoding="utf-8")

    diff = (
        "--- a/src/sample_pkg/guard.py\n"
        "+++ b/src/sample_pkg/guard.py\n"
        "@@ -7,5 +7,5 @@\n"
        " def evaluate_access(attempts: int, max_attempts: int, is_active: bool, bypass: bool) -> bool:\n"
        "     if not is_active:\n"
        "         return False\n"
        "-    if attempts > max_attempts and not bypass:\n"
        "+    if attempts >= max_attempts and not bypass:\n"
        "         return False\n"
        "     return True\n"
    )

    runner = create_local_sandbox_runner()
    engine = DiffTargetedMutationEngine(runner=runner)

    req = MutationVerificationRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        workspace_path=str(ws),
        unified_diff=diff,
        image=DEFAULT_LOCAL_SANDBOX_IMAGE,
        baseline_mutation_score=DEFAULT_BASELINE_MUTATION_SCORE,
        test_paths=["tests"],
    )
    res = await engine.run(req)

    assert res.baseline_passed is True
    assert res.status == TestRunStatus.PASSED
    assert res.passed is True
    assert res.failure_code is None
    assert res.total_mutants >= 4
    assert all(m.line == 10 for m in res.mutant_results)
    assert res.mutation_score >= 0.85
    assert res.surviving_mutants == []
    assert res.confinement_verified is True

    # Coverage-filtered execution: test_unchanged_helper never runs for line 10 mutants
    for mres in res.mutant_results:
        assert mres.status == MutantStatus.KILLED
        assert not any("test_unchanged_helper" in t for t in mres.executed_tests)
        assert mres.killed_by_test is not None

    # Original workspace must remain completely untouched
    assert (ws / "src" / "sample_pkg" / "guard.py").read_text(encoding="utf-8") == original_guard


async def test_diff_targeted_mutation_engine_reports_surviving_mutants_below_baseline(
    tmp_path: Path,
) -> None:
    ws = _create_sample_project(tmp_path, weak_tests=True)
    diff = (
        "--- a/src/sample_pkg/guard.py\n"
        "+++ b/src/sample_pkg/guard.py\n"
        "@@ -7,5 +7,5 @@\n"
        " def evaluate_access(attempts: int, max_attempts: int, is_active: bool, bypass: bool) -> bool:\n"
        "-    if not is_active:\n"
        "-        return False\n"
        "+    if not is_active:\n"
        "+        return False\n"
        "+    if attempts >= max_attempts and not bypass:\n"
        "+        return False\n"
        "     return True\n"
    )
    # Use real line 8..11 diff
    diff = (
        "--- a/src/sample_pkg/guard.py\n"
        "+++ b/src/sample_pkg/guard.py\n"
        "@@ -8,4 +8,4 @@\n"
        "+    if not is_active:\n"
        "+        return False\n"
        "+    if attempts >= max_attempts and not bypass:\n"
        "+        return False\n"
    )

    engine = DiffTargetedMutationEngine(runner=create_local_sandbox_runner())
    res = await engine.run(
        MutationVerificationRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            workspace_path=str(ws),
            unified_diff=diff,
            image=DEFAULT_LOCAL_SANDBOX_IMAGE,
            baseline_mutation_score=0.85,
            test_paths=["tests"],
        )
    )

    assert res.baseline_passed is True
    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.passed is False
    assert res.failure_code == SandboxFailureCode.MUTATION_SCORE_BELOW_BASELINE
    assert res.mutation_score < 0.85
    assert res.survived_mutants > 0
    assert len(res.surviving_mutants) == res.survived_mutants
    for sm in res.surviving_mutants:
        assert sm.file_path == "src/sample_pkg/guard.py"
        assert sm.line in {8, 9, 10, 11}
        assert sm.operator in set(MutationOperator)
        assert sm.original_code
        assert sm.mutated_code


async def test_mutation_engine_enforces_budget_timeout_and_baseline_failure(tmp_path: Path) -> None:
    # 1. Baseline failure fails closed
    ws_fail = _create_sample_project(tmp_path / "fail_ws")
    (ws_fail / "tests" / "test_guard.py").write_text(
        "def test_broken() -> None:\n    assert False\n", encoding="utf-8"
    )
    engine = DiffTargetedMutationEngine(runner=create_local_sandbox_runner())
    res_fail = await engine.run(
        MutationVerificationRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            workspace_path=str(ws_fail),
            scope=MutationScope.FULL,
            image=DEFAULT_LOCAL_SANDBOX_IMAGE,
            test_paths=["tests"],
        )
    )
    assert res_fail.status == TestRunStatus.VERIFICATION_FAILED
    assert res_fail.baseline_passed is False
    assert res_fail.failure_code == SandboxFailureCode.MUTATION_BASELINE_FAILED

    # 2. Cumulative budget exhaustion fails closed with SANDBOX_TIMEOUT
    ws_slow = _create_sample_project(tmp_path / "slow_ws", hang_in_test=True)
    diff = (
        "--- a/src/sample_pkg/guard.py\n"
        "+++ b/src/sample_pkg/guard.py\n"
        "@@ -7,6 +7,6 @@\n"
        "+    if not is_active:\n"
        "+        return False\n"
        "+    if attempts >= max_attempts and not bypass:\n"
        "+        return False\n"
    )
    started = time.monotonic()
    res_budget = await engine.run(
        MutationVerificationRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            workspace_path=str(ws_slow),
            unified_diff=diff,
            image=DEFAULT_LOCAL_SANDBOX_IMAGE,
            timeout_seconds=1.1,
            per_mutant_timeout_seconds=0.8,
            test_paths=["tests"],
        )
    )
    elapsed = time.monotonic() - started
    assert elapsed < 5.0
    assert res_budget.status == TestRunStatus.VERIFICATION_FAILED
    assert res_budget.budget_exhausted is True
    assert res_budget.failure_code == SandboxFailureCode.SANDBOX_TIMEOUT


async def test_mutation_engine_enforces_network_none_confinement_via_real_runner_args(
    tmp_path: Path,
) -> None:
    """Verify EphemeralSandboxRunner enforces `--network none`, `--read-only`, and `@sha256`."""
    ws = _create_sample_project(tmp_path)
    recorded_docker_args: list[tuple[str, ...]] = []
    delegate_runner = create_local_sandbox_runner()
    orig_exec = delegate_runner._subprocess_exec

    async def _spying_exec(*args: str):  # type: ignore[no-untyped-def]
        if len(args) >= 2 and args[1] == "run":
            recorded_docker_args.append(tuple(args))
        return await orig_exec(*args)

    spying_runner = EphemeralSandboxRunner(
        preferred_runtime="runsc",
        allow_docker_fallback=True,
        verify_local_digest=True,
        subprocess_exec=_spying_exec,
    )
    engine = DiffTargetedMutationEngine(runner=spying_runner)
    diff = (
        "--- a/src/sample_pkg/guard.py\n"
        "+++ b/src/sample_pkg/guard.py\n"
        "@@ -10,1 +10,1 @@\n"
        "+    if attempts >= max_attempts and not bypass:\n"
    )
    res = await engine.run(
        MutationVerificationRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            workspace_path=str(ws),
            unified_diff=diff,
            image=DEFAULT_LOCAL_SANDBOX_IMAGE,
            test_paths=["tests"],
        )
    )
    assert res.passed is True
    assert len(recorded_docker_args) >= 2
    for call in recorded_docker_args:
        assert "--network" in call and call[call.index("--network") + 1] == "none"
        assert "--read-only" in call
        assert DEFAULT_LOCAL_SANDBOX_IMAGE in call
        assert not any("PYTHONPATH=" in arg for arg in call)


async def test_mutation_request_timeout_bounds_by_scope(tmp_path: Path) -> None:
    ws = _create_sample_project(tmp_path)

    with pytest.raises(ValidationError):
        MutationVerificationRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            workspace_path=str(ws),
            scope=MutationScope.DIFF_TARGETED,
            image=DEFAULT_LOCAL_SANDBOX_IMAGE,
            timeout_seconds=120.1,
            test_paths=["tests"],
        )

    with pytest.raises(ValidationError):
        MutationVerificationRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            workspace_path=str(ws),
            scope=MutationScope.FULL,
            image=DEFAULT_LOCAL_SANDBOX_IMAGE,
            timeout_seconds=MAX_FULL_MUTATION_TIMEOUT_SECONDS + 1.0,
            test_paths=["tests"],
        )

    recorded_timeouts: list[float] = []
    delegate_runner = create_local_sandbox_runner()
    orig_execute = delegate_runner.execute

    async def _spying_execute(sbx_req, *, test_run_id=None):  # type: ignore[no-untyped-def]
        recorded_timeouts.append(sbx_req.timeout_seconds)
        return await orig_execute(sbx_req, test_run_id=test_run_id)

    delegate_runner.execute = _spying_execute  # type: ignore[method-assign]
    engine = DiffTargetedMutationEngine(runner=delegate_runner)

    req = MutationVerificationRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        workspace_path=str(ws),
        scope=MutationScope.FULL,
        image=DEFAULT_LOCAL_SANDBOX_IMAGE,
        timeout_seconds=600.0,
        test_paths=["tests"],
    )
    res = await engine.run(req)

    assert res.passed is True
    assert recorded_timeouts
    assert all(0.0 < t <= MAX_SANDBOX_TIMEOUT_SECONDS for t in recorded_timeouts)
