"""TASK-423-1: Automated 11-step defense demo runner, OpenAPI 3.1 export & runbook checks."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys

import pytest

from scripts.defense_demo import DefenseDemoConfig, render_markdown_report, run_defense_demo
from scripts.export_openapi import (
    DEFAULT_OUTPUT_PATH,
    REQUIRED_OPENAPI_PATHS,
    generate_openapi_schema,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
RUNBOOK_PATH = REPO_ROOT / "docs" / "defense-demo-runbook.md"
SCRIPTS_DIR = REPO_ROOT / "backend" / "scripts"


@pytest.mark.asyncio
async def test_defense_demo_simulation_passes_all_11_steps_and_discord_showcase(
    tmp_path: Path,
) -> None:
    report = await run_defense_demo(DefenseDemoConfig(mode="simulation"))
    assert report.passed is True
    assert len(report.steps) == 11
    assert [s.step for s in report.steps] == list(range(1, 12))
    assert all(s.status == "PASS" for s in report.steps)

    step8 = next(s for s in report.steps if s.step == 8)
    assert step8.details["parallel_fanout_ms"] < 5000.0
    assert step8.details["discord_nudge_dm"]["delivery_mode"] == "dm"
    assert step8.details["discord_nudge_50007_fallback"]["delivery_mode"] == "channel_mention"
    assert step8.details["discord_nudge_unmapped_status"] == 422

    md_path = tmp_path / "rehearsal.md"
    json_path = tmp_path / "rehearsal.json"
    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "defense_demo.py"),
            "--mode",
            "simulation",
            "--json",
            "--report-out",
            str(json_path),
            "--markdown-report",
            str(md_path),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    payload = json.loads(proc.stdout)
    assert payload["passed"] is True
    assert payload["summary"] == {"total": 11, "passed": 11, "failed": 0, "skipped": 0}
    assert json_path.is_file()
    md_text = md_path.read_text(encoding="utf-8")
    assert "PASSED" in md_text
    assert "Step 8:" in md_text
    assert render_markdown_report(report).startswith("# M.A.N.T.A. 11-Step Defense")


def test_exported_openapi_31_schema_is_valid_and_has_zero_drift() -> None:
    assert DEFAULT_OUTPUT_PATH.is_file(), f"Missing exported OpenAPI file: {DEFAULT_OUTPUT_PATH}"
    schema = json.loads(DEFAULT_OUTPUT_PATH.read_text(encoding="utf-8"))
    assert str(schema.get("openapi", "")).startswith("3.1.")
    paths = schema.get("paths") or {}
    for req_path in REQUIRED_OPENAPI_PATHS:
        assert req_path in paths, f"Exported OpenAPI schema missing {req_path}"

    live_schema = generate_openapi_schema()
    assert schema == live_schema

    proc = subprocess.run(
        [sys.executable, str(SCRIPTS_DIR / "export_openapi.py"), "--check"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_defense_demo_runbook_covers_11_steps_and_has_no_stale_links() -> None:
    assert RUNBOOK_PATH.is_file(), f"Missing defense runbook: {RUNBOOK_PATH}"
    text = RUNBOOK_PATH.read_text(encoding="utf-8")
    for step_idx in range(1, 12):
        assert f"| **{step_idx}** |" in text
    assert "nudge-discord" in text
    assert "50007" in text
    assert "notification-consumer" in text
    assert "Flutter 3.x" not in text
    assert "file:///c:/" not in text.lower()
