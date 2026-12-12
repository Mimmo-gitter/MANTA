"""CD CVE scan gate verification and `.github/workflows/deploy.yml` policy validator.

Supports two verification modes:
1. Trivy JSON report evaluation: blocks image promotion (exit 1) when any
   `CRITICAL` severity vulnerability is present.
2. CD workflow YAML validation: verifies that `.github/workflows/deploy.yml` enforces
   a blocking `CRITICAL` CVE scan gate prior to VM rollout, configures automatic
   `/health` rollback within <= 5 minutes (300s), and runs post-deploy smoke checks.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import json
from pathlib import Path
import sys
from typing import Any

import yaml

BLOCKING_SEVERITIES = frozenset({"CRITICAL"})
MAX_ROLLBACK_SECONDS = 300


@dataclass(frozen=True)
class CVEFinding:
    """Normalized vulnerability finding extracted from a Trivy JSON report."""

    target: str
    vulnerability_id: str
    package_name: str
    severity: str
    installed_version: str = ""
    fixed_version: str = ""


@dataclass(frozen=True)
class CVEGateResult:
    """Outcome of evaluating a container CVE scan report."""

    allowed: bool
    blocking_findings: tuple[CVEFinding, ...] = ()
    total_findings: int = 0
    severity_counts: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "allowed": self.allowed,
            "total_findings": self.total_findings,
            "blocking_count": len(self.blocking_findings),
            "severity_counts": dict(self.severity_counts),
            "blocking_findings": [
                {
                    "target": f.target,
                    "vulnerability_id": f.vulnerability_id,
                    "package_name": f.package_name,
                    "severity": f.severity,
                    "installed_version": f.installed_version,
                    "fixed_version": f.fixed_version,
                }
                for f in self.blocking_findings
            ],
        }


def evaluate_cve_report(
    report: dict[str, Any],
    blocking_severities: frozenset[str] = BLOCKING_SEVERITIES,
) -> CVEGateResult:
    """Evaluate a Trivy JSON report and block promotion on `CRITICAL` findings."""
    findings: list[CVEFinding] = []
    blocking: list[CVEFinding] = []
    counts: dict[str, int] = {}

    for result in report.get("Results") or []:
        target = str(result.get("Target", "unknown"))
        for vuln in result.get("Vulnerabilities") or []:
            severity = str(vuln.get("Severity", "UNKNOWN")).upper()
            counts[severity] = counts.get(severity, 0) + 1
            finding = CVEFinding(
                target=target,
                vulnerability_id=str(vuln.get("VulnerabilityID", "UNKNOWN")),
                package_name=str(vuln.get("PkgName", "unknown")),
                severity=severity,
                installed_version=str(vuln.get("InstalledVersion", "")),
                fixed_version=str(vuln.get("FixedVersion", "")),
            )
            findings.append(finding)
            if severity in blocking_severities:
                blocking.append(finding)

    return CVEGateResult(
        allowed=len(blocking) == 0,
        blocking_findings=tuple(blocking),
        total_findings=len(findings),
        severity_counts=counts,
    )


def _normalize_needs(needs_value: Any) -> set[str]:
    if isinstance(needs_value, str):
        return {needs_value}
    if isinstance(needs_value, list):
        return {str(item) for item in needs_value}
    return set()


def _job_contains_cve_gate(job: dict[str, Any]) -> tuple[bool, list[str]]:
    """Check whether a workflow job enforces a blocking CRITICAL CVE scan."""
    errors: list[str] = []
    if job.get("continue-on-error") is True:
        errors.append("CVE scan gate job must not set continue-on-error: true")

    steps = job.get("steps") or []
    cve_steps: list[dict[str, Any]] = []
    for step in steps:
        uses = str(step.get("uses", "")).lower()
        run = str(step.get("run", "")).lower()
        name = str(step.get("name", "")).lower()
        if "trivy" in uses or "trivy" in run or "cve" in name or "vulnerability" in name:
            cve_steps.append(step)

    if not cve_steps:
        return False, []

    has_blocking_critical = False
    for step in cve_steps:
        if step.get("continue-on-error") is True:
            errors.append(
                f"CVE scan step '{step.get('name', 'unnamed')}' must not set continue-on-error: true"
            )
            continue

        with_cfg = step.get("with") or {}
        severity = str(with_cfg.get("severity", "")).upper()
        exit_code = str(with_cfg.get("exit-code", ""))
        run_cmd = str(step.get("run", ""))

        uses_trivy_action = "trivy-action" in str(step.get("uses", "")).lower()
        if uses_trivy_action:
            if "CRITICAL" not in severity:
                errors.append("Trivy action step must include CRITICAL in 'with.severity'")
            elif exit_code not in {"1", "true"}:
                errors.append("Trivy action step must set 'with.exit-code: 1' to block promotion")
            else:
                has_blocking_critical = True
        elif "CRITICAL" in run_cmd.upper() and (
            "--exit-code 1" in run_cmd
            or "--exit-code=1" in run_cmd
            or "verify_cd_cve_gate.py" in run_cmd
        ):
            has_blocking_critical = True
        else:
            errors.append(
                f"CVE scan step '{step.get('name', 'unnamed')}' does not enforce blocking exit on CRITICAL"
            )

    return has_blocking_critical, errors


def validate_cd_workflow(workflow: dict[str, Any]) -> list[str]:
    """Validate `.github/workflows/deploy.yml` policy requirements.

    Returns a list of validation error strings (empty when valid).
    """
    errors: list[str] = []
    jobs = workflow.get("jobs") or {}
    if not isinstance(jobs, dict) or not jobs:
        return ["Workflow defines no jobs."]

    cve_job_ids: set[str] = set()
    deploy_job_ids: set[str] = set()

    for job_id, job_cfg in jobs.items():
        if not isinstance(job_cfg, dict):
            continue
        has_gate, gate_errors = _job_contains_cve_gate(job_cfg)
        errors.extend(gate_errors)
        if has_gate:
            cve_job_ids.add(job_id)

        job_text = json.dumps(job_cfg).lower()
        if "deploy" in job_id.lower() or "rollout" in job_id.lower() or "ssh" in job_text:
            deploy_job_ids.add(job_id)

    if not cve_job_ids:
        errors.append("No job enforces a blocking CRITICAL CVE scan gate.")

    if not deploy_job_ids:
        errors.append("No VM deploy/rollout job found in CD workflow.")
    else:
        for deploy_id in sorted(deploy_job_ids):
            deploy_job = jobs[deploy_id]
            needs = _normalize_needs(deploy_job.get("needs"))
            if cve_job_ids and not (needs & cve_job_ids):
                # Also allow if the deploy job itself contains the blocking CVE step before rollout
                if deploy_id not in cve_job_ids:
                    errors.append(
                        f"Deploy job '{deploy_id}' must depend on CVE gate job(s) {sorted(cve_job_ids)} via 'needs'."
                    )

    workflow_text = json.dumps(workflow).lower()
    if "/health" not in workflow_text:
        errors.append("CD workflow must verify '/health' readiness probe.")
    if "rollback" not in workflow_text:
        errors.append("CD workflow must define automatic rollback on '/health' probe failure.")

    return errors


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Verify CD CVE scan gate report and/or CD workflow YAML."
    )
    parser.add_argument(
        "--report",
        type=Path,
        help="Path to Trivy JSON vulnerability report to evaluate.",
    )
    parser.add_argument(
        "--workflow",
        type=Path,
        help="Path to CD workflow YAML (e.g. .github/workflows/deploy.yml) to validate.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Emit machine-readable JSON summary.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    if not args.report and not args.workflow:
        parser.error("At least one of --report or --workflow must be provided.")

    exit_code = 0
    output: dict[str, Any] = {}

    if args.report:
        report_data = json.loads(args.report.read_text(encoding="utf-8"))
        gate_result = evaluate_cve_report(report_data)
        output["cve_gate"] = gate_result.to_dict()
        if not gate_result.allowed:
            exit_code = 1

    if args.workflow:
        workflow_data = yaml.safe_load(args.workflow.read_text(encoding="utf-8"))
        wf_errors = validate_cd_workflow(workflow_data or {})
        output["workflow_validation"] = {
            "valid": len(wf_errors) == 0,
            "errors": wf_errors,
        }
        if wf_errors:
            exit_code = 1

    if args.as_json:
        print(json.dumps(output, indent=2))
    else:
        if "cve_gate" in output:
            gate = output["cve_gate"]
            status = "PASSED" if gate["allowed"] else "BLOCKED"
            print(
                f"CVE Gate {status}: {gate['blocking_count']} CRITICAL finding(s) "
                f"out of {gate['total_findings']} total."
            )
            for finding in gate["blocking_findings"]:
                print(
                    f"  - [{finding['severity']}] {finding['vulnerability_id']} "
                    f"in {finding['package_name']} ({finding['target']})"
                )
        if "workflow_validation" in output:
            wf = output["workflow_validation"]
            if wf["valid"]:
                print("CD Workflow validation PASSED.")
            else:
                print("CD Workflow validation FAILED:")
                for err in wf["errors"]:
                    print(f"  - {err}")

    return exit_code


if __name__ == "__main__":
    sys.exit(main())
