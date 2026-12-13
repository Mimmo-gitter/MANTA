"""Automated tests for TASK-414-1 (SCRUM-643 / US-77): 20-refactoring corpus & diff-vs-full fidelity runner."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import sys

from app.verification import (
    DEFAULT_FULL_MUTATION_TIMEOUT_SECONDS,
    DEFAULT_LOCAL_SANDBOX_IMAGE,
    DEFAULT_SANDBOX_TIMEOUT_SECONDS,
    DiffTargetedMutationEngine,
    MutationScope,
    MutationVerificationRequest,
    MutationVerificationResult,
    SandboxRuntimeMode,
    TestRunStatus,
)
from scripts.run_mutation_fidelity_corpus import (
    DEFAULT_CORPUS_DIR,
    DEFAULT_FIXTURE_DIR,
    apply_unified_diff,
    load_corpus_manifest,
    run_fidelity_corpus,
)


def test_corpus_manifest_has_10_valid_and_10_defective_cleanly_applying_patches(
    tmp_path: Path,
) -> None:
    cases = load_corpus_manifest(DEFAULT_CORPUS_DIR)
    assert len(cases) == 20

    valid_cases = [c for c in cases if c.category == "valid"]
    defective_cases = [c for c in cases if c.category == "defective"]
    assert len(valid_cases) == 10
    assert len(defective_cases) == 10
    assert all(c.expected_verdict == "PASSED" for c in valid_cases)
    assert all(c.expected_verdict == "VERIFICATION_FAILED" for c in defective_cases)

    for case in cases:
        patch_path = (DEFAULT_CORPUS_DIR / case.patch_file).resolve()
        assert patch_path.is_file(), f"Missing patch file: {patch_path}"

        ws = tmp_path / case.case_id
        shutil.copytree(
            DEFAULT_FIXTURE_DIR,
            ws,
            ignore=shutil.ignore_patterns("__pycache__", ".pytest_cache"),
        )
        modified = apply_unified_diff(ws, patch_path.read_text(encoding="utf-8"))
        assert case.target_file in modified


def test_fidelity_corpus_cli_and_all_20_patches_agreement(tmp_path: Path) -> None:
    out_file = tmp_path / "fidelity_report.json"
    script_path = (
        Path(__file__).resolve().parents[1] / "scripts" / "run_mutation_fidelity_corpus.py"
    )
    proc = subprocess.run(
        [
            sys.executable,
            str(script_path),
            "--concurrency",
            "8",
            "--json",
            "--output",
            str(out_file),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert out_file.is_file()

    report = json.loads(proc.stdout)
    summary = report["summary"]
    assert summary["total_cases"] == 20
    assert summary["valid_cases"] == 10
    assert summary["defective_cases"] == 10
    assert summary["agreement_rate"] >= 0.95
    assert summary["diff_expected_accuracy"] >= 0.95
    assert summary["full_expected_accuracy"] >= 0.95
    assert summary["total_diff_duration_ms"] < summary["total_full_duration_ms"]
    assert summary["overall_speedup_ratio"] > 1.0

    for case in report["cases"]:
        assert case["diff_verdict"] in {"PASSED", "VERIFICATION_FAILED"}
        assert case["full_verdict"] in {"PASSED", "VERIFICATION_FAILED"}
        assert case["full_mutation"]["failure_code"] != "SANDBOX_TIMEOUT"
        assert case["verdicts_agree"] is True
        assert case["diff_targeted"]["duration_ms"] >= 0
        assert case["full_mutation"]["duration_ms"] >= 0
        assert case["diff_targeted"]["total_mutants"] <= case["full_mutation"]["total_mutants"]


async def test_fidelity_corpus_uses_extended_full_timeout_and_120s_diff_budget(
    monkeypatch,  # type: ignore[no-untyped-def]
) -> None:
    captured_requests: list[MutationVerificationRequest] = []

    async def _fake_run(
        _self: DiffTargetedMutationEngine,
        request: MutationVerificationRequest,
        *,
        test_run_id=None,  # type: ignore[no-untyped-def]
    ) -> MutationVerificationResult:
        captured_requests.append(request)
        return MutationVerificationResult(
            test_run_id=test_run_id,
            status=TestRunStatus.PASSED,
            passed=True,
            scope=request.scope,
            baseline_passed=True,
            baseline_mutation_score=request.baseline_mutation_score,
            mutation_score=1.0,
            total_mutants=1,
            killed_mutants=1,
            survived_mutants=0,
            timeout_mutants=0,
            baseline_duration_ms=1,
            total_duration_ms=2,
            image_digest=DEFAULT_LOCAL_SANDBOX_IMAGE,
            runtime=SandboxRuntimeMode.RUNSC,
        )

    monkeypatch.setattr(DiffTargetedMutationEngine, "run", _fake_run)

    report = await run_fidelity_corpus(concurrency=4)
    assert report["diff_timeout_seconds"] == DEFAULT_SANDBOX_TIMEOUT_SECONDS
    assert report["full_timeout_seconds"] == DEFAULT_FULL_MUTATION_TIMEOUT_SECONDS

    diff_reqs = [r for r in captured_requests if r.scope == MutationScope.DIFF_TARGETED]
    full_reqs = [r for r in captured_requests if r.scope == MutationScope.FULL]
    assert len(diff_reqs) == 20
    assert len(full_reqs) == 21
    assert all(r.timeout_seconds == DEFAULT_SANDBOX_TIMEOUT_SECONDS for r in diff_reqs)
    assert all(r.timeout_seconds == DEFAULT_FULL_MUTATION_TIMEOUT_SECONDS for r in full_reqs)

    captured_requests.clear()
    custom_report = await run_fidelity_corpus(full_timeout_seconds=1200.0, concurrency=4)
    assert custom_report["full_timeout_seconds"] == 1200.0
    custom_full_reqs = [r for r in captured_requests if r.scope == MutationScope.FULL]
    assert len(custom_full_reqs) == 21
    assert all(r.timeout_seconds == 1200.0 for r in custom_full_reqs)
