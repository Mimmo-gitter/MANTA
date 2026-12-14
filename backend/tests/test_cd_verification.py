"""TASK-301-3 (SCRUM-524): Automated CD Verification & Rollback Drill Tests.

Covers:
1. CRITICAL CVE scan gate failure blocking image promotion prior to VM rollout.
2. Fault-injected `/health` readiness probe failure triggering automatic rollback
   to the previous image digest within <= 5 minutes (300 seconds).
3. Deterministic post-deploy `/health` and core API smoke verification.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

from fastapi import FastAPI
from fastapi.responses import JSONResponse
import pytest
import yaml

from app.main import app as manta_app
from scripts.cd_rollback_drill import (
    DEFAULT_CANDIDATE_DIGEST,
    DEFAULT_PREVIOUS_DIGEST,
    ROLLBACK_SLA_SECONDS,
    run_rollback_drill,
)
from scripts.cd_smoke_test import run_smoke_checks_async
from scripts.verify_cd_cve_gate import evaluate_cve_report, validate_cd_workflow

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "backend" / "scripts"
CI_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "ci.yml"
DEPLOY_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "deploy.yml"


def _trivy_report(*severities: str) -> dict:
    vulns = [
        {
            "VulnerabilityID": f"CVE-2026-000{idx}",
            "PkgName": f"pkg-{idx}",
            "InstalledVersion": "1.0.0",
            "FixedVersion": "1.0.1",
            "Severity": sev,
        }
        for idx, sev in enumerate(severities, start=1)
    ]
    return {
        "SchemaVersion": 2,
        "Results": [{"Target": "ghcr.io/mimmo-gitter/manta-backend:sha", "Vulnerabilities": vulns}],
    }


def _valid_cd_workflow_fixture() -> dict:
    return {
        "name": "CD Pipeline",
        "jobs": {
            "build": {
                "runs-on": "ubuntu-latest",
                "steps": [{"name": "Build image", "run": "docker build ."}],
            },
            "cve-scan-gate": {
                "needs": "build",
                "runs-on": "ubuntu-latest",
                "steps": [
                    {
                        "name": "Trivy CRITICAL CVE Gate",
                        "uses": "aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25",
                        "with": {
                            "image-ref": "ghcr.io/mimmo-gitter/manta-backend:${{ github.sha }}",
                            "severity": "CRITICAL",
                            "exit-code": "1",
                        },
                    }
                ],
            },
            "deploy": {
                "needs": ["build", "cve-scan-gate"],
                "runs-on": "ubuntu-latest",
                "steps": [
                    {
                        "name": "Deploy over SSH with /health probe & automatic rollback",
                        "run": (
                            "curl -fsS http://127.0.0.1:8000/health || "
                            "echo 'Triggering rollback to previous digest'"
                        ),
                    }
                ],
            },
        },
    }


# ---------------------------------------------------------------------------
# 1. CRITICAL CVE Scan Gate Blocks Promotion
# ---------------------------------------------------------------------------


def test_critical_cve_finding_blocks_image_promotion() -> None:
    """Any CRITICAL CVE finding must block promotion (allowed=False)."""
    report = _trivy_report("HIGH", "CRITICAL", "MEDIUM")
    result = evaluate_cve_report(report)

    assert result.allowed is False
    assert result.total_findings == 3
    assert len(result.blocking_findings) == 1
    assert result.blocking_findings[0].severity == "CRITICAL"
    assert result.blocking_findings[0].vulnerability_id == "CVE-2026-0002"


def test_non_critical_cves_allow_image_promotion() -> None:
    """HIGH/MEDIUM/LOW findings without CRITICAL must not block promotion."""
    report = _trivy_report("HIGH", "MEDIUM", "LOW")
    result = evaluate_cve_report(report)

    assert result.allowed is True
    assert result.total_findings == 3
    assert result.blocking_findings == ()


def test_cve_gate_cli_blocks_on_critical_and_passes_on_clean(tmp_path: Path) -> None:
    """verify_cd_cve_gate.py CLI exits 1 on CRITICAL CVE and 0 on clean report."""
    critical_file = tmp_path / "trivy-critical.json"
    clean_file = tmp_path / "trivy-clean.json"
    critical_file.write_text(json.dumps(_trivy_report("CRITICAL")), encoding="utf-8")
    clean_file.write_text(json.dumps(_trivy_report("MEDIUM", "LOW")), encoding="utf-8")

    blocked = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "verify_cd_cve_gate.py"),
            "--report",
            str(critical_file),
            "--json",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert blocked.returncode == 1
    blocked_payload = json.loads(blocked.stdout)
    assert blocked_payload["cve_gate"]["allowed"] is False
    assert blocked_payload["cve_gate"]["blocking_count"] == 1

    passed = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "verify_cd_cve_gate.py"),
            "--report",
            str(clean_file),
            "--json",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert passed.returncode == 0
    passed_payload = json.loads(passed.stdout)
    assert passed_payload["cve_gate"]["allowed"] is True


def test_cd_workflow_policy_validator_accepts_blocking_gate_and_rejects_bypasses() -> None:
    """Workflow validator enforces blocking CRITICAL gate before VM rollout."""
    valid_wf = _valid_cd_workflow_fixture()
    assert validate_cd_workflow(valid_wf) == []

    # Bypass 1: continue-on-error: true on Trivy step
    bypass_wf = _valid_cd_workflow_fixture()
    bypass_wf["jobs"]["cve-scan-gate"]["steps"][0]["continue-on-error"] = True
    errors = validate_cd_workflow(bypass_wf)
    assert any("continue-on-error" in err for err in errors)

    # Bypass 2: deploy job does not depend on cve-scan-gate
    unlinked_wf = _valid_cd_workflow_fixture()
    unlinked_wf["jobs"]["deploy"]["needs"] = ["build"]
    errors = validate_cd_workflow(unlinked_wf)
    assert any("must depend on CVE gate job" in err for err in errors)

    # Bypass 3: Trivy exit-code not set to 1
    non_blocking_wf = _valid_cd_workflow_fixture()
    non_blocking_wf["jobs"]["cve-scan-gate"]["steps"][0]["with"]["exit-code"] = "0"
    errors = validate_cd_workflow(non_blocking_wf)
    assert any("exit-code" in err for err in errors)


def test_repo_deploy_workflow_trivy_cve_gate_and_health_integrity() -> None:
    """Validate real Trivy 0-CRITICAL-CVE gate and health/rollback in `.github/workflows/deploy.yml`."""
    assert DEPLOY_WORKFLOW_PATH.exists(), "Expected .github/workflows/deploy.yml to exist"
    deploy_text = DEPLOY_WORKFLOW_PATH.read_text(encoding="utf-8")
    deploy_data = yaml.safe_load(deploy_text)
    assert validate_cd_workflow(deploy_data) == []

    cli_proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "verify_cd_cve_gate.py"),
            "--workflow",
            str(DEPLOY_WORKFLOW_PATH),
            "--json",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli_proc.returncode == 0, cli_proc.stdout + cli_proc.stderr
    cli_payload = json.loads(cli_proc.stdout)
    assert cli_payload["workflow_validation"]["valid"] is True
    assert cli_payload["workflow_validation"]["errors"] == []

    cve_job = deploy_data["jobs"]["cve-scan-gate"]
    assert cve_job.get("continue-on-error") is not True
    scanned_refs = [
        step.get("with", {}).get("image-ref", "")
        for step in cve_job["steps"]
        if "trivy-action" in str(step.get("uses", "")).lower()
    ]
    assert any("manta-backend:" in ref for ref in scanned_refs)
    assert any("manta-web:" in ref for ref in scanned_refs)
    assert any("manta-sandbox-python:" in ref for ref in scanned_refs)
    for step in cve_job["steps"]:
        if "trivy-action" in str(step.get("uses", "")).lower():
            assert step.get("continue-on-error") is not True
            assert "CRITICAL" in str(step["with"]["severity"]).upper()
            assert str(step["with"]["exit-code"]) == "1"

    assert "cve-scan-gate" in deploy_data["jobs"]["deploy"]["needs"]
    assert "/health" in deploy_text
    assert "manta_notification_consumer" in deploy_text


def test_cd_verification_fails_if_trivy_cve_gate_removed_from_deploy_workflow(
    tmp_path: Path,
) -> None:
    """Removing the Trivy CVE gate from deploy.yml must fail policy and CLI validation."""
    deploy_data = yaml.safe_load(DEPLOY_WORKFLOW_PATH.read_text(encoding="utf-8"))

    # Case 1: Remove cve-scan-gate job entirely and unlink from deploy.needs
    no_gate_wf = yaml.safe_load(yaml.safe_dump(deploy_data))
    no_gate_wf["jobs"].pop("cve-scan-gate", None)
    no_gate_wf["jobs"]["deploy"]["needs"] = ["build"]
    errors_no_gate = validate_cd_workflow(no_gate_wf)
    assert errors_no_gate, "Expected validation errors when cve-scan-gate is removed"

    stripped_file = tmp_path / "deploy-no-cve-gate.yml"
    stripped_file.write_text(yaml.safe_dump(no_gate_wf), encoding="utf-8")
    cli_fail = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "verify_cd_cve_gate.py"),
            "--workflow",
            str(stripped_file),
            "--json",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert cli_fail.returncode == 1
    assert json.loads(cli_fail.stdout)["workflow_validation"]["valid"] is False

    # Case 2: Remove trivy-action steps from cve-scan-gate job
    no_trivy_wf = yaml.safe_load(yaml.safe_dump(deploy_data))
    no_trivy_wf["jobs"]["cve-scan-gate"]["steps"] = [
        step
        for step in no_trivy_wf["jobs"]["cve-scan-gate"]["steps"]
        if "trivy" not in str(step.get("uses", "")).lower()
    ]
    assert validate_cd_workflow(no_trivy_wf), "Expected errors when Trivy steps are removed"


def test_ci_workflow_triggers_on_sandbox_and_runs_web_unit_tests() -> None:
    """ci.yml must trigger on sandbox/** changes and run npm run test:unit in web-checks."""
    assert CI_WORKFLOW_PATH.exists(), "Expected .github/workflows/ci.yml to exist"
    ci_data = yaml.safe_load(CI_WORKFLOW_PATH.read_text(encoding="utf-8"))
    filter_step = next(
        step for step in ci_data["jobs"]["changes"]["steps"] if step.get("id") == "filter"
    )
    filters_yaml = yaml.safe_load(filter_step["with"]["filters"])
    assert "sandbox/**" in filters_yaml["backend"]
    assert "sandbox/**" in filters_yaml["backend_security"]
    assert "sandbox/**" in filters_yaml["sandbox_docker"]
    assert "sandbox-docker-build" in ci_data["jobs"]["ci-gate"]["needs"]

    web_steps = ci_data["jobs"]["web-checks"]["steps"]
    assert any("npm run test:unit" in str(step.get("run", "")) for step in web_steps)


# ---------------------------------------------------------------------------
# 2. Fault-Injected /health Failure & Automatic Rollback Drill (<= 5 min)
# ---------------------------------------------------------------------------


def test_health_503_fault_triggers_automatic_rollback_within_sla() -> None:
    """Simulated /health 503 failure triggers rollback to previous digest in <= 5 min."""
    report = run_rollback_drill(
        previous_digest=DEFAULT_PREVIOUS_DIGEST,
        candidate_digest=DEFAULT_CANDIDATE_DIGEST,
        fault_mode="http_503",
        max_probes=3,
        probe_interval_seconds=0.02,
        probe_timeout_seconds=0.5,
        sla_seconds=ROLLBACK_SLA_SECONDS,
    )

    assert report.passed is True
    assert report.rollback_triggered is True
    assert report.failed_probes == 3
    assert report.restored_digest == DEFAULT_PREVIOUS_DIGEST
    assert report.post_rollback_healthy is True
    assert report.within_sla is True
    assert report.elapsed_seconds <= 300.0


def test_health_timeout_fault_triggers_automatic_rollback_within_sla() -> None:
    """Simulated /health timeout failure triggers rollback to previous digest in <= 5 min."""
    report = run_rollback_drill(
        previous_digest=DEFAULT_PREVIOUS_DIGEST,
        candidate_digest=DEFAULT_CANDIDATE_DIGEST,
        fault_mode="timeout",
        max_probes=2,
        probe_interval_seconds=0.01,
        probe_timeout_seconds=0.1,
        sla_seconds=ROLLBACK_SLA_SECONDS,
    )

    assert report.passed is True
    assert report.rollback_triggered is True
    assert report.restored_digest == DEFAULT_PREVIOUS_DIGEST
    assert report.post_rollback_healthy is True
    assert report.within_sla is True
    assert report.elapsed_seconds <= 300.0


def test_rollback_drill_fails_when_digest_is_not_restored() -> None:
    """If rollback fails to restore previous healthy digest, drill must fail."""
    report = run_rollback_drill(
        previous_digest=DEFAULT_PREVIOUS_DIGEST,
        candidate_digest=DEFAULT_CANDIDATE_DIGEST,
        fault_mode="http_503",
        max_probes=2,
        probe_interval_seconds=0.01,
        probe_timeout_seconds=0.2,
        rollback_callback=lambda _digest: None,  # no-op simulates failed rollback
    )

    assert report.passed is False
    assert report.rollback_triggered is True
    assert report.restored_digest == DEFAULT_CANDIDATE_DIGEST
    assert report.post_rollback_healthy is False


def test_rollback_drill_cli_json_output() -> None:
    """cd_rollback_drill.py CLI executes cleanly and reports within_sla=True."""
    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "cd_rollback_drill.py"),
            "--fault-mode",
            "http_503",
            "--max-probes",
            "2",
            "--probe-interval",
            "0.01",
            "--json",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0
    payload = json.loads(proc.stdout)
    assert payload["passed"] is True
    assert payload["within_sla"] is True
    assert payload["elapsed_seconds"] <= 300.0
    assert payload["restored_digest"] == DEFAULT_PREVIOUS_DIGEST


def test_rollback_drill_bypasses_http_proxy_for_loopback_health_probe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Loopback `/health` probes must bypass HTTP_PROXY/HTTPS_PROXY even without NO_PROXY."""
    for var in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        monkeypatch.setenv(var, "http://127.0.0.1:1")
    for var in ("NO_PROXY", "no_proxy"):
        monkeypatch.delenv(var, raising=False)

    report = run_rollback_drill(
        previous_digest=DEFAULT_PREVIOUS_DIGEST,
        candidate_digest=DEFAULT_CANDIDATE_DIGEST,
        fault_mode="http_503",
        max_probes=2,
        probe_interval_seconds=0.01,
        probe_timeout_seconds=0.5,
        sla_seconds=ROLLBACK_SLA_SECONDS,
    )
    assert report.passed is True
    assert report.rollback_triggered is True
    assert report.post_rollback_healthy is True
    assert report.restored_digest == DEFAULT_PREVIOUS_DIGEST

    proxy_env = os.environ.copy()
    for var in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        proxy_env[var] = "http://127.0.0.1:1"
    for var in ("NO_PROXY", "no_proxy"):
        proxy_env.pop(var, None)

    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "cd_rollback_drill.py"),
            "--fault-mode",
            "http_503",
            "--max-probes",
            "2",
            "--probe-interval",
            "0.01",
            "--json",
        ],
        env=proxy_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    payload = json.loads(proc.stdout)
    assert payload["passed"] is True


# ---------------------------------------------------------------------------
# 3. Post-Deploy /health and Core API Smoke Verification
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_post_deploy_health_and_core_api_smoke_checks_pass() -> None:
    """Post-deploy /health, /metrics, /openapi.json, and core API auth-gate checks pass."""
    report = await run_smoke_checks_async(app=manta_app)

    assert report.passed is True
    check_map = {c.name: c for c in report.checks}
    assert check_map["GET /health"].status_code == 200
    assert check_map["GET /metrics"].status_code == 200
    assert check_map["GET /openapi.json"].status_code == 200
    assert check_map["GET /api/v1/auth/me (auth gate)"].status_code == 401
    assert check_map["GET /api/v1/dora/portfolio (auth gate)"].status_code == 401
    assert check_map["GET /api/v1/integrations (auth gate)"].status_code == 401
    assert check_map["GET /api/v1/adrs (auth gate)"].status_code == 401


@pytest.mark.asyncio
async def test_post_deploy_smoke_checks_fail_on_unhealthy_service() -> None:
    """Unhealthy /health (503) must fail the post-deploy smoke verification."""
    unhealthy_app = FastAPI()

    @unhealthy_app.get("/health")
    async def _unhealthy() -> JSONResponse:
        return JSONResponse({"status": "degraded"}, status_code=503)

    report = await run_smoke_checks_async(app=unhealthy_app)
    assert report.passed is False
    assert report.checks[0].name == "GET /health"
    assert report.checks[0].passed is False
    assert report.checks[0].status_code == 503


def test_post_deploy_smoke_cli_asgi_deterministic() -> None:
    """cd_smoke_test.py CLI passes deterministically in ASGI mode."""
    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPTS_DIR / "cd_smoke_test.py"),
            "--mode",
            "asgi",
            "--json",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0
    payload = json.loads(proc.stdout)
    assert payload["passed"] is True
    assert payload["passed_count"] == payload["total"]
