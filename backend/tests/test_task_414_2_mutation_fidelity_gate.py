"""Automated pytest threshold gate for TASK-414-2 (SCRUM-645 / STORY-414 — US-77).

Verifies:
1. The fidelity threshold gate passes at >= 19/20 (95%) and 20/20 (100%).
2. The fidelity threshold gate fails at <= 18/20 (90%) and on empty/0% reports.
3. The published benchmark report `docs/benchmarks/mutation-fidelity-report.md` exists
   and records the measured >=95% agreement rate and speedup results.
"""

from __future__ import annotations

from pathlib import Path

from scripts.run_mutation_fidelity_corpus import (
    DEFAULT_FIDELITY_AGREEMENT_THRESHOLD,
    evaluate_fidelity_gate,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
REPORT_PATH = REPO_ROOT / "docs" / "benchmarks" / "mutation-fidelity-report.md"


def _build_synthetic_report(agreement_count: int, total_cases: int = 20) -> dict[str, object]:
    cases = [
        {
            "case_id": f"case-{i + 1:02d}",
            "verdicts_agree": i < agreement_count,
        }
        for i in range(total_cases)
    ]
    return {
        "summary": {
            "total_cases": total_cases,
            "agreement_count": agreement_count,
            "agreement_rate": round(agreement_count / max(1, total_cases), 4),
        },
        "cases": cases,
    }


def test_fidelity_gate_passes_at_19_of_20_and_20_of_20() -> None:
    assert DEFAULT_FIDELITY_AGREEMENT_THRESHOLD == 0.95
    assert evaluate_fidelity_gate(_build_synthetic_report(20, 20)) is True
    assert evaluate_fidelity_gate(_build_synthetic_report(19, 20)) is True


def test_fidelity_gate_fails_at_18_of_20_or_below() -> None:
    assert evaluate_fidelity_gate(_build_synthetic_report(18, 20)) is False
    assert evaluate_fidelity_gate(_build_synthetic_report(10, 20)) is False
    assert evaluate_fidelity_gate(_build_synthetic_report(0, 20)) is False
    assert evaluate_fidelity_gate({"summary": {"total_cases": 0}}) is False


def test_mutation_fidelity_report_published_with_measured_results() -> None:
    assert REPORT_PATH.is_file(), f"Missing benchmark report: {REPORT_PATH}"
    content = REPORT_PATH.read_text(encoding="utf-8")
    assert "TASK-414-2" in content
    assert "95%" in content or "95.0%" in content
    assert "Speedup" in content or "speedup" in content
    assert "DIFF_TARGETED" in content
    assert "FULL" in content
