#!/usr/bin/env python3
"""SCRUM-643 (TASK-414-1 / US-77): 20-refactoring mutation fidelity corpus & diff-vs-full runner."""

from __future__ import annotations

import argparse
import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
from typing import Any
import uuid

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.verification.mutation_engine import (  # noqa: E402
    DEFAULT_BASELINE_MUTATION_SCORE,
    DEFAULT_FULL_MUTATION_TIMEOUT_SECONDS,
    DEFAULT_LOCAL_SANDBOX_IMAGE,
    DiffTargetedMutationEngine,
    MutationScope,
    MutationVerificationRequest,
    MutationVerificationResult,
    create_local_sandbox_runner,
)
from app.verification.runner import EphemeralSandboxRunner  # noqa: E402
from app.verification.schemas import DEFAULT_SANDBOX_TIMEOUT_SECONDS  # noqa: E402

DEFAULT_CORPUS_DIR = BACKEND_DIR / "tests" / "fixtures" / "mutation_fidelity_corpus"
DEFAULT_FIXTURE_DIR = BACKEND_DIR / "tests" / "fixtures" / "auth_service_sample"
DEFAULT_FULL_PER_MUTANT_TIMEOUT_SECONDS: float = 60.0
_HUNK_RE = re.compile(r"^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@")
_SKIP_COPY_DIRS = frozenset(
    {".git", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"}
)


@dataclass(frozen=True)
class CorpusPatchCase:
    case_id: str
    title: str
    category: str
    expected_verdict: str
    target_file: str
    patch_file: str
    description: str
    defect_kind: str | None = None


def _normalize_patch_relpath(raw_header: str) -> str:
    cleaned = raw_header.split("\t", 1)[0].strip()
    if cleaned.startswith(("a/", "b/")):
        cleaned = cleaned[2:]
    return cleaned.lstrip("./").replace("\\", "/")


def apply_unified_diff(workspace_dir: Path, unified_diff: str) -> list[str]:
    """
    Apply a unified diff cleanly to files inside `workspace_dir` without external `patch` CLI.

    Returns the list of relative POSIX file paths modified.
    """
    ws = workspace_dir.resolve()
    lines = unified_diff.splitlines(keepends=True)
    modified_files: list[str] = []

    idx = 0
    while idx < len(lines):
        line = lines[idx]
        if not line.startswith("--- "):
            idx += 1
            continue
        if idx + 1 >= len(lines) or not lines[idx + 1].startswith("+++ "):
            raise ValueError(f"Malformed unified diff header near line {idx + 1}")

        old_rel = _normalize_patch_relpath(lines[idx][4:])
        new_rel = _normalize_patch_relpath(lines[idx + 1][4:])
        target_rel = new_rel if new_rel != "/dev/null" else old_rel
        target_path = (ws / target_rel).resolve()
        if ws not in target_path.parents or not target_path.is_file():
            raise FileNotFoundError(f"Target file for patch does not exist: {target_rel}")

        orig_lines = target_path.read_text(encoding="utf-8").splitlines(keepends=True)
        idx += 2

        hunks: list[tuple[int, int, list[str]]] = []
        while idx < len(lines) and not lines[idx].startswith("--- "):
            if lines[idx].startswith("diff --git "):
                break
            m = _HUNK_RE.match(lines[idx])
            if not m:
                idx += 1
                continue
            old_start = int(m.group(1))
            old_count = int(m.group(2)) if m.group(2) is not None else 1
            idx += 1
            hunk_body: list[str] = []
            while idx < len(lines):
                cur = lines[idx]
                if cur.startswith(("@@ ", "--- ", "diff --git ")):
                    break
                hunk_body.append(cur)
                idx += 1
            hunks.append((old_start, old_count, hunk_body))

        if not hunks:
            raise ValueError(f"No hunks found for patched file {target_rel}")

        new_lines: list[str] = []
        orig_cursor = 0
        for old_start, _old_count, hunk_body in hunks:
            target_idx = max(0, old_start - 1)
            if target_idx < orig_cursor:
                raise ValueError(f"Overlapping hunks in {target_rel} at line {old_start}")
            new_lines.extend(orig_lines[orig_cursor:target_idx])
            orig_cursor = target_idx

            for hline in hunk_body:
                if hline.startswith("\\"):
                    continue
                prefix = hline[0] if hline else " "
                content = hline[1:] if len(hline) > 1 else ""
                if prefix == " ":
                    if orig_cursor >= len(orig_lines) or orig_lines[orig_cursor] != content:
                        # Allow trailing newline normalization match
                        if orig_cursor >= len(orig_lines) or orig_lines[orig_cursor].rstrip(
                            "\r\n"
                        ) != content.rstrip("\r\n"):
                            raise ValueError(
                                f"Context mismatch in {target_rel} at line {orig_cursor + 1}: "
                                f"expected {content!r}, found {orig_lines[orig_cursor] if orig_cursor < len(orig_lines) else '<EOF>'!r}"
                            )
                    new_lines.append(orig_lines[orig_cursor])
                    orig_cursor += 1
                elif prefix == "-":
                    if orig_cursor >= len(orig_lines) or (
                        orig_lines[orig_cursor] != content
                        and orig_lines[orig_cursor].rstrip("\r\n") != content.rstrip("\r\n")
                    ):
                        raise ValueError(
                            f"Deletion mismatch in {target_rel} at line {orig_cursor + 1}: "
                            f"expected {content!r}"
                        )
                    orig_cursor += 1
                elif prefix == "+":
                    new_lines.append(content)
                else:
                    raise ValueError(f"Unexpected hunk prefix {prefix!r} in {target_rel}")

        new_lines.extend(orig_lines[orig_cursor:])
        target_path.write_text("".join(new_lines), encoding="utf-8")
        modified_files.append(target_rel)

    return modified_files


def load_corpus_manifest(corpus_dir: Path = DEFAULT_CORPUS_DIR) -> list[CorpusPatchCase]:
    manifest_path = corpus_dir / "corpus.json"
    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    cases: list[CorpusPatchCase] = []
    for item in raw.get("cases", []):
        cases.append(CorpusPatchCase(**item))
    return cases


def _copy_fixture(fixture_dir: Path, dst_dir: Path) -> None:
    def _ignore(_dir: str, names: list[str]) -> set[str]:
        return {n for n in names if n in _SKIP_COPY_DIRS}

    shutil.copytree(fixture_dir, dst_dir, dirs_exist_ok=True, ignore=_ignore)


def _format_mode_summary(res: MutationVerificationResult) -> dict[str, Any]:
    return {
        "verdict": res.status.value,
        "passed": res.passed,
        "failure_code": res.failure_code.value if res.failure_code else None,
        "baseline_passed": res.baseline_passed,
        "baseline_mutation_score": res.baseline_mutation_score,
        "mutation_score": res.mutation_score,
        "total_mutants": res.total_mutants,
        "killed_mutants": res.killed_mutants,
        "survived_mutants": res.survived_mutants,
        "timeout_mutants": res.timeout_mutants,
        "duration_ms": res.total_duration_ms,
        "baseline_duration_ms": res.baseline_duration_ms,
        "surviving_mutants": [
            {
                "file_path": m.file_path,
                "line": m.line,
                "operator": m.operator.value,
                "original_code": m.original_code,
                "mutated_code": m.mutated_code,
                "uncovered": m.uncovered,
            }
            for m in res.surviving_mutants
        ],
    }


async def run_fidelity_corpus(
    *,
    corpus_dir: Path = DEFAULT_CORPUS_DIR,
    fixture_dir: Path = DEFAULT_FIXTURE_DIR,
    sandbox_mode: str = "local",
    image: str = DEFAULT_LOCAL_SANDBOX_IMAGE,
    diff_baseline_score: float = DEFAULT_BASELINE_MUTATION_SCORE,
    full_baseline_score: float | None = None,
    diff_timeout_seconds: float = DEFAULT_SANDBOX_TIMEOUT_SECONDS,
    full_timeout_seconds: float = DEFAULT_FULL_MUTATION_TIMEOUT_SECONDS,
    full_per_mutant_timeout_seconds: float = DEFAULT_FULL_PER_MUTANT_TIMEOUT_SECONDS,
    runner: EphemeralSandboxRunner | None = None,
    concurrency: int = 6,
) -> dict[str, Any]:
    """
    Execute all 20 corpus patches under both `DIFF_TARGETED` and `FULL` mutation modes,
    recording verdicts, timings, speedup, and overall agreement rate.
    """
    started_mono = time.monotonic()
    cases = load_corpus_manifest(corpus_dir)

    if runner is not None:
        active_runner = runner
    elif sandbox_mode == "docker":
        active_runner = EphemeralSandboxRunner()
    else:
        active_runner = create_local_sandbox_runner(pinned_image=image)

    engine = DiffTargetedMutationEngine(runner=active_runner)
    effective_full_per_mutant_timeout = min(full_per_mutant_timeout_seconds, full_timeout_seconds)
    tenant_id = uuid.UUID("00000000-0000-0000-0000-000000000414")
    repo_id = uuid.UUID("00000000-0000-0000-0000-000000000415")

    # Measure unmodified fixture full mutation score so full mode enforces non-regression.
    if full_baseline_score is None:
        with tempfile.TemporaryDirectory(prefix="manta-corpus-base-") as tmp_base:
            base_ws = Path(tmp_base) / "auth_service_sample"
            _copy_fixture(fixture_dir, base_ws)
            base_full = await engine.run(
                MutationVerificationRequest(
                    tenant_id=tenant_id,
                    repository_id=repo_id,
                    workspace_path=str(base_ws),
                    scope=MutationScope.FULL,
                    image=image,
                    baseline_mutation_score=0.0,
                    timeout_seconds=full_timeout_seconds,
                    per_mutant_timeout_seconds=effective_full_per_mutant_timeout,
                    test_paths=["tests"],
                    source_roots=["src"],
                )
            )
            if base_full.budget_exhausted or not base_full.baseline_passed:
                raise RuntimeError(
                    "Unmodified fixture FULL baseline failed: "
                    f"failure_code={base_full.failure_code}, message={base_full.failure_message}"
                )
            effective_full_baseline = base_full.mutation_score
            base_full_duration_ms = base_full.total_duration_ms
            base_full_mutants = base_full.total_mutants
    else:
        effective_full_baseline = float(full_baseline_score)
        base_full_duration_ms = 0
        base_full_mutants = 0

    sem = asyncio.Semaphore(max(1, concurrency))

    async def _run_case(case: CorpusPatchCase) -> dict[str, Any]:
        async with sem:
            patch_path = (corpus_dir / case.patch_file).resolve()
            unified_diff = patch_path.read_text(encoding="utf-8")

            with tempfile.TemporaryDirectory(prefix=f"manta-case-{case.case_id}-") as tmp_case:
                case_ws = Path(tmp_case) / "auth_service_sample"
                _copy_fixture(fixture_dir, case_ws)
                modified_files = apply_unified_diff(case_ws, unified_diff)

                diff_res = await engine.run(
                    MutationVerificationRequest(
                        tenant_id=tenant_id,
                        repository_id=repo_id,
                        workspace_path=str(case_ws),
                        unified_diff=unified_diff,
                        scope=MutationScope.DIFF_TARGETED,
                        image=image,
                        baseline_mutation_score=diff_baseline_score,
                        timeout_seconds=diff_timeout_seconds,
                        test_paths=["tests"],
                        source_roots=["src"],
                    )
                )

                full_res = await engine.run(
                    MutationVerificationRequest(
                        tenant_id=tenant_id,
                        repository_id=repo_id,
                        workspace_path=str(case_ws),
                        unified_diff=unified_diff,
                        scope=MutationScope.FULL,
                        image=image,
                        baseline_mutation_score=effective_full_baseline,
                        timeout_seconds=full_timeout_seconds,
                        per_mutant_timeout_seconds=effective_full_per_mutant_timeout,
                        test_paths=["tests"],
                        source_roots=["src"],
                    )
                )

            diff_verdict = diff_res.status.value
            full_verdict = full_res.status.value
            verdicts_agree = diff_verdict == full_verdict
            speedup_ratio = (
                round(full_res.total_duration_ms / max(1, diff_res.total_duration_ms), 2)
                if full_res.total_duration_ms > 0
                else 1.0
            )

            return {
                "case_id": case.case_id,
                "title": case.title,
                "category": case.category,
                "expected_verdict": case.expected_verdict,
                "target_file": case.target_file,
                "modified_files": modified_files,
                "defect_kind": case.defect_kind,
                "diff_verdict": diff_verdict,
                "full_verdict": full_verdict,
                "verdicts_agree": verdicts_agree,
                "diff_matches_expected": diff_verdict == case.expected_verdict,
                "full_matches_expected": full_verdict == case.expected_verdict,
                "speedup_ratio": speedup_ratio,
                "diff_targeted": _format_mode_summary(diff_res),
                "full_mutation": _format_mode_summary(full_res),
            }

    case_records = list(await asyncio.gather(*(_run_case(case) for case in cases)))

    total_cases = len(case_records)
    valid_cases = sum(1 for c in case_records if c["category"] == "valid")
    defective_cases = sum(1 for c in case_records if c["category"] == "defective")
    agreement_count = sum(1 for c in case_records if c["verdicts_agree"])
    diff_correct = sum(1 for c in case_records if c["diff_matches_expected"])
    full_correct = sum(1 for c in case_records if c["full_matches_expected"])
    total_diff_ms = sum(c["diff_targeted"]["duration_ms"] for c in case_records)
    total_full_ms = sum(c["full_mutation"]["duration_ms"] for c in case_records)
    overall_speedup = round(total_full_ms / max(1, total_diff_ms), 2) if total_cases else 1.0

    return {
        "schema_version": "1.0",
        "executed_at": datetime.now(timezone.utc).isoformat(),
        "sandbox_mode": sandbox_mode,
        "image_digest": image,
        "corpus_dir": str(corpus_dir),
        "fixture_dir": str(fixture_dir),
        "diff_baseline_score": diff_baseline_score,
        "diff_timeout_seconds": diff_timeout_seconds,
        "full_timeout_seconds": full_timeout_seconds,
        "repo_full_baseline_score": effective_full_baseline,
        "repo_full_baseline_mutants": base_full_mutants,
        "repo_full_baseline_duration_ms": base_full_duration_ms,
        "summary": {
            "total_cases": total_cases,
            "valid_cases": valid_cases,
            "defective_cases": defective_cases,
            "agreement_count": agreement_count,
            "agreement_rate": round(agreement_count / max(1, total_cases), 4),
            "diff_expected_accuracy": round(diff_correct / max(1, total_cases), 4),
            "full_expected_accuracy": round(full_correct / max(1, total_cases), 4),
            "total_diff_duration_ms": total_diff_ms,
            "total_full_duration_ms": total_full_ms,
            "overall_speedup_ratio": overall_speedup,
            "runner_wall_ms": max(0, int((time.monotonic() - started_mono) * 1000)),
        },
        "cases": case_records,
    }


DEFAULT_FIDELITY_AGREEMENT_THRESHOLD = 0.95


def evaluate_fidelity_gate(
    report: dict[str, Any],
    *,
    min_agreement_rate: float = DEFAULT_FIDELITY_AGREEMENT_THRESHOLD,
) -> bool:
    """
    Evaluate whether a fidelity corpus report satisfies the verdict agreement gate.

    Passes when `agreement_count / total_cases >= min_agreement_rate` (default 19/20 = 0.95),
    and fails at <= 18/20 (0.90) for a 20-case corpus.
    """
    summary = report.get("summary", {})
    total_cases = int(summary.get("total_cases", 0))
    if total_cases <= 0:
        return False
    agreement_count = summary.get("agreement_count")
    if agreement_count is not None:
        rate = int(agreement_count) / total_cases
    else:
        rate = float(summary.get("agreement_rate", 0.0))
    return rate >= min_agreement_rate


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Execute the 20-refactoring auth_service_sample mutation fidelity corpus."
    )
    parser.add_argument("--corpus", type=Path, default=DEFAULT_CORPUS_DIR)
    parser.add_argument("--fixture", type=Path, default=DEFAULT_FIXTURE_DIR)
    parser.add_argument(
        "--sandbox-mode",
        choices=("local", "docker"),
        default="local",
        help="Execution adapter inside EphemeralSandboxRunner.",
    )
    parser.add_argument("--image", default=DEFAULT_LOCAL_SANDBOX_IMAGE)
    parser.add_argument(
        "--diff-baseline-score", type=float, default=DEFAULT_BASELINE_MUTATION_SCORE
    )
    parser.add_argument("--full-baseline-score", type=float, default=None)
    parser.add_argument(
        "--diff-timeout-seconds",
        type=float,
        default=DEFAULT_SANDBOX_TIMEOUT_SECONDS,
        help="Cumulative timeout budget in seconds for DIFF_TARGETED mode (US-57 <= 120s).",
    )
    parser.add_argument(
        "--full-timeout-seconds",
        type=float,
        default=DEFAULT_FULL_MUTATION_TIMEOUT_SECONDS,
        help="Extended cumulative timeout budget in seconds for FULL reference runs.",
    )
    parser.add_argument("--concurrency", type=int, default=6)
    parser.add_argument(
        "--output", type=Path, default=None, help="Optional JSON report output path."
    )
    parser.add_argument("--json", action="store_true", dest="as_json", help="Print JSON summary.")
    args = parser.parse_args(argv)

    report = asyncio.run(
        run_fidelity_corpus(
            corpus_dir=args.corpus,
            fixture_dir=args.fixture,
            sandbox_mode=args.sandbox_mode,
            image=args.image,
            diff_baseline_score=args.diff_baseline_score,
            full_baseline_score=args.full_baseline_score,
            diff_timeout_seconds=args.diff_timeout_seconds,
            full_timeout_seconds=args.full_timeout_seconds,
            concurrency=args.concurrency,
        )
    )

    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")

    if args.as_json:
        print(json.dumps(report, indent=2))
    else:
        s = report["summary"]
        print(
            f"Mutation Fidelity Corpus ({s['total_cases']} cases: "
            f"{s['valid_cases']} valid / {s['defective_cases']} defective)"
        )
        print(
            f"  Repo Full Baseline Score : {report['repo_full_baseline_score']:.4f} "
            f"({report['repo_full_baseline_mutants']} mutants)"
        )
        print(
            f"  Verdict Agreement Rate   : {s['agreement_count']}/{s['total_cases']} "
            f"({s['agreement_rate'] * 100:.1f}%)"
        )
        print(
            f"  Expected Match (Diff/Full): {s['diff_expected_accuracy'] * 100:.1f}% / "
            f"{s['full_expected_accuracy'] * 100:.1f}%"
        )
        print(
            f"  Total Duration (Diff/Full): {s['total_diff_duration_ms']}ms vs "
            f"{s['total_full_duration_ms']}ms ({s['overall_speedup_ratio']}x speedup)"
        )
        for case in report["cases"]:
            d = case["diff_targeted"]
            f = case["full_mutation"]
            mark = "AGREE" if case["verdicts_agree"] else "DISAGREE"
            print(
                f"  [{mark}] {case['case_id']} ({case['category']}): "
                f"diff={d['verdict']} ({d['mutation_score']:.2f}, {d['total_mutants']}m, {d['duration_ms']}ms) | "
                f"full={f['verdict']} ({f['mutation_score']:.2f}, {f['total_mutants']}m, {f['duration_ms']}ms)"
            )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
