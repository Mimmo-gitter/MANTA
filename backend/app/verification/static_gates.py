"""Stage-0 offline static verification gates (Ruff SAST, Mypy types, offline CVE scan)
executed inside `EphemeralSandboxRunner` (`--network none`, TASK-409-2 / US-73)."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from datetime import datetime, timezone
from enum import StrEnum
import json
import re
import time
from typing import Any, Literal
import uuid

from opentelemetry.trace import SpanKind
from pydantic import BaseModel, Field

from app.config import settings
from app.observability.tracing import start_linked_span
from app.verification.policy import (
    load_and_validate_seccomp_profile,
    parse_and_validate_pinned_image,
    validate_sandbox_env,
    validate_timeout_seconds,
    validate_workspace_path,
)
from app.verification.runner import EphemeralSandboxRunner
from app.verification.schemas import (
    DEFAULT_SANDBOX_TIMEOUT_SECONDS,
    FAILURE_TAIL_BYTES,
    MAX_SANDBOX_TIMEOUT_SECONDS,
    SandboxExecutionRequest,
    SandboxExecutionResult,
    SandboxFailureCode,
    SandboxRuntimeMode,
    TestRunStatus,
)

ALL_VERIFICATION_TIERS: tuple[str, ...] = ("tier_1", "tier_2", "tier_3", "tier_4")
DEFAULT_RUFF_SELECT: tuple[str, ...] = ("E", "F", "W", "S", "B")
DEFAULT_RUFF_IGNORE: tuple[str, ...] = ("E501", "B008", "S101")

_RUFF_TEXT_RE = re.compile(
    r"^(?P<file>.+?):(?P<line>\d+):(?:(?P<col>\d+):)?\s*(?P<code>[A-Z]+\d+)\s+(?:\[\*\]\s+)?(?P<msg>.+)$"
)
_MYPY_TEXT_RE = re.compile(
    r"^(?P<file>.+?):(?P<line>\d+):(?:(?P<col>\d+):)?\s*"
    r"(?P<severity>error|warning|note):\s*(?P<msg>.+?)"
    r"(?:\s+\[(?P<code>[^\]]+)\])?$"
)

# Self-contained offline OSV scanner executed inside `--network none` sandbox containers.
# Works with any image containing `/opt/cve-db/osv-pypi.json` (or `MANTA_OFFLINE_CVE_DB_PATH`).
_SANDBOX_OFFLINE_CVE_SCRIPT = r"""
import json, os, pathlib, re, sys, tomllib

DB_PATH = pathlib.Path(os.environ.get("MANTA_OFFLINE_CVE_DB_PATH", "/opt/cve-db/osv-pypi.json"))
WS = pathlib.Path("/workspace")
EXPLICIT = json.loads(os.environ.get("MANTA_CVE_TARGET_FILES", "[]"))
SKIP = {".git", ".venv", "venv", "__pycache__", "node_modules", ".mypy_cache", ".ruff_cache"}
PEP503 = re.compile(r"[-_.]+")
REQ_RE = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]+\])?\s*(?:([~!<>=]=?|===)\s*([^\s;#,@]+)(.*)?)?$")
SPEC_RE = re.compile(r"(===|~=|==|!=|<=|>=|<|>)\s*([^,\s;]+)")
PEP440_RE = re.compile(
    r"^\s*v?(?:(?P<epoch>\d+)!)?"
    r"(?P<release>\d+(?:\.\d+)*)"
    r"(?:[-_.]?(?P<pre_l>a|alpha|b|beta|rc|c|pre|preview)[-_.]?(?P<pre_n>\d*))?"
    r"(?:[-_.]?(?:post|rev|r)[-_.]?(?P<post>\d*))?"
    r"(?:[-_.]?dev[-_.]?(?P<dev>\d*))?"
    r"(?:\+[A-Za-z0-9.]+)?\s*$",
    re.IGNORECASE,
)

def norm(name):
    return PEP503.sub("-", name.strip().lower())

def parse_ver(v):
    s = v.strip()
    if s.endswith(".*"):
        s = s[:-2]
    m = PEP440_RE.match(s)
    if not m:
        return None
    pre_map = {"a": -3, "alpha": -3, "b": -2, "beta": -2, "c": -1, "rc": -1, "pre": -1, "preview": -1}
    rel = tuple(int(p) for p in m.group("release").split("."))
    pre = (0, pre_map[m.group("pre_l").lower()], int(m.group("pre_n") or 0)) if m.group("pre_l") else (1, 0, 0)
    post = (1, int(m.group("post") or 0)) if m.group("post") is not None else (0, 0)
    dev = (0, int(m.group("dev") or 0)) if m.group("dev") is not None else (1, 0)
    return (int(m.group("epoch") or 0), rel, pre, post, dev)

def cmp_ver(a, b):
    pa, pb = parse_ver(a), parse_ver(b)
    if pa is None or pb is None:
        return None
    n = max(len(pa[1]), len(pb[1]))
    na = (pa[0], pa[1] + (0,) * (n - len(pa[1])), pa[2], pa[3], pa[4])
    nb = (pb[0], pb[1] + (0,) * (n - len(pb[1])), pb[2], pb[3], pb[4])
    return -1 if na < nb else (1 if na > nb else 0)

def affected(ver, adv):
    first_fix = None
    has_git_fix = False
    for r in adv.get("ranges") or []:
        if not isinstance(r, dict):
            continue
        r_type = str(r.get("type", "ECOSYSTEM")).upper()
        events = r.get("events") or []
        if r_type == "GIT":
            if any(isinstance(ev, dict) and "fixed" in ev for ev in events):
                has_git_fix = True
            continue
        if r_type not in ("ECOSYSTEM", "SEMVER"):
            continue
        for ev in events:
            if isinstance(ev, dict) and "fixed" in ev and first_fix is None:
                first_fix = str(ev["fixed"])
    for ev_ver in adv.get("versions") or []:
        if cmp_ver(ver, str(ev_ver)) == 0 or str(ev_ver).strip() == ver.strip():
            return True, first_fix
    for r in adv.get("ranges") or []:
        if not isinstance(r, dict):
            continue
        if str(r.get("type", "ECOSYSTEM")).upper() not in ("ECOSYSTEM", "SEMVER"):
            continue
        events = r.get("events") or []
        has_upper_bound = any(
            isinstance(ev, dict) and ("fixed" in ev or "last_affected" in ev)
            for ev in events
        )
        if not has_upper_bound and has_git_fix:
            continue
        in_rng, matched, fix = False, False, None
        for ev in events:
            if not isinstance(ev, dict):
                continue
            if "introduced" in ev:
                intro = str(ev["introduced"])
                in_rng = (intro == "0") or ((cmp_ver(ver, intro) or -1) >= 0 and cmp_ver(ver, intro) is not None)
            elif "fixed" in ev:
                f = str(ev["fixed"])
                if in_rng and (c := cmp_ver(ver, f)) is not None and c < 0:
                    matched, fix = True, f
                in_rng = False
            elif "last_affected" in ev:
                la = str(ev["last_affected"])
                if in_rng and (c := cmp_ver(ver, la)) is not None and c <= 0:
                    matched = True
                in_rng = False
        if in_rng:
            matched = True
        if matched:
            return True, fix or first_fix
    return False, None

def extract_ver(tail):
    clauses = SPEC_RE.findall(tail)
    if not clauses:
        return "", None
    spec = ",".join(f"{op}{v}" for op, v in clauses)
    for pref in ("==", "===", "~=", ">="):
        for op, v in clauses:
            if op == pref:
                return spec, v
    return spec, clauses[0][1]

if not DB_PATH.is_file():
    print(f"ERROR: Offline CVE DB not found at {DB_PATH}", file=sys.stderr)
    sys.exit(2)

db = json.loads(DB_PATH.read_text(encoding="utf-8"))
files = []
if EXPLICIT:
    ws_r = WS.resolve()
    for rel in EXPLICIT:
        cand = (ws_r / rel).resolve()
        if (ws_r == cand or ws_r in cand.parents) and cand.is_file():
            files.append(cand)
else:
    for root, dirs, fnames in os.walk(WS):
        dirs[:] = sorted(d for d in dirs if d not in SKIP)
        rp = pathlib.Path(root)
        for fn in sorted(fnames):
            lo = fn.lower()
            if lo == "pyproject.toml" or ((lo.startswith("requirements") or lo.startswith("constraints")) and lo.endswith(".txt")):
                files.append(rp / fn)

entries = []
for fp in sorted(set(files)):
    rel = fp.relative_to(WS).as_posix()
    text = fp.read_text(encoding="utf-8", errors="replace")
    lines = text.splitlines()
    if fp.name.lower() == "pyproject.toml":
        try:
            data = tomllib.loads(text)
        except Exception:
            continue
        proj = data.get("project") if isinstance(data, dict) else None
        if not isinstance(proj, dict):
            continue
        raw_deps = [d for d in (proj.get("dependencies") or []) if isinstance(d, str)]
        for grp in (proj.get("optional-dependencies") or {}).values():
            if isinstance(grp, list):
                raw_deps.extend(d for d in grp if isinstance(d, str))
        for dep in raw_deps:
            part = dep.split(";", 1)[0].strip()
            m = REQ_RE.match(part)
            if not m:
                continue
            spec, cand = extract_ver(f"{m.group(2) or ''}{m.group(3) or ''}{m.group(4) or ''}")
            ln = next((i for i, l in enumerate(lines, 1) if dep in l or (m.group(1) in l and ((m.group(3) or "") in l))), 1)
            entries.append((rel, ln, norm(m.group(1)), spec, cand))
    else:
        for ln, raw in enumerate(lines, 1):
            s = raw.split("#", 1)[0].strip()
            if not s or s.startswith(("-r", "--", "-c", "-e", "git+", "http://", "https://")):
                continue
            part = s.split(";", 1)[0].strip()
            m = REQ_RE.match(part)
            if not m:
                continue
            spec, cand = extract_ver(f"{m.group(2) or ''}{m.group(3) or ''}{m.group(4) or ''}")
            entries.append((rel, ln, norm(m.group(1)), spec, cand))

findings = []
for rel, ln, pkg, spec, cand in entries:
    if not cand:
        continue
    for adv in db.get(pkg, []):
        if adv.get("withdrawn"):
            continue
        ok, fix = affected(cand, adv)
        if ok:
            sev = adv.get("severity") or []
            score = str(sev[0].get("score", "UNKNOWN")) if sev and isinstance(sev[0], dict) else "UNKNOWN"
            findings.append({
                "file": rel,
                "line": ln,
                "package": pkg,
                "specifier": spec,
                "installed_or_pinned_version": cand,
                "advisory_id": str(adv.get("id", "")),
                "cve_ids": [str(a) for a in (adv.get("aliases") or [])],
                "fixed_version": fix,
                "severity": score,
                "summary": str(adv.get("summary", "")),
            })

print(json.dumps({
    "scanned_files": [p.relative_to(WS).as_posix() for p in sorted(set(files))],
    "checked_packages": len(entries),
    "db_path": str(DB_PATH),
    "findings": findings,
}))
sys.exit(1 if findings else 0)
""".strip()


class StaticGateName(StrEnum):
    """Canonical Stage-0 static verification gate identifiers."""

    RUFF_SAST = "ruff_sast"
    MYPY_TYPES = "mypy_types"
    OFFLINE_CVE = "offline_cve"


class GateStatus(StrEnum):
    """Execution status of an individual Stage-0 gate."""

    PASSED = "PASSED"
    FAILED = "FAILED"
    SKIPPED = "SKIPPED"
    ERROR = "ERROR"


class TierStatus(StrEnum):
    """Downstream verification tier execution state."""

    PENDING = "PENDING"
    PASSED = "PASSED"
    FAILED = "FAILED"
    SKIPPED = "SKIPPED"


class StaticGateFinding(BaseModel):
    """Structured diagnostic emitted by a Stage-0 gate (file/line or package/CVE)."""

    gate: StaticGateName
    rule_id: str
    severity: str = "ERROR"
    message: str
    file_path: str | None = None
    line: int | None = None
    column: int | None = None
    package_name: str | None = None
    package_version: str | None = None
    fixed_version: str | None = None
    cve_ids: list[str] = Field(default_factory=list)


class StaticGateStageResult(BaseModel):
    """Structured result for a single Stage-0 verification gate inside the sandbox."""

    gate: StaticGateName
    status: GateStatus
    exit_code: int | None = None
    duration_ms: int = Field(default=0, ge=0)
    findings: list[StaticGateFinding] = Field(default_factory=list)
    command: list[str] = Field(default_factory=list)
    container_name: str | None = None
    image_digest: str | None = None
    runtime: SandboxRuntimeMode | None = None
    network_mode: str = "none"
    timed_out: bool = False
    error_message: str | None = None
    stdout_tail: str = ""
    stderr_tail: str = ""


class Stage0VerificationRequest(BaseModel):
    """Input payload for running Stage-0 static gates inside `EphemeralSandboxRunner`."""

    tenant_id: uuid.UUID
    repository_id: uuid.UUID
    workspace_path: str = Field(..., min_length=1)
    suggestion_id: uuid.UUID | None = None
    image: str | None = None
    target_paths: list[str] = Field(default_factory=lambda: ["."])
    ruff_select: list[str] = Field(default_factory=lambda: list(DEFAULT_RUFF_SELECT))
    ruff_ignore: list[str] = Field(default_factory=lambda: list(DEFAULT_RUFF_IGNORE))
    mypy_args: list[str] = Field(default_factory=list)
    dependency_files: list[str] | None = None
    timeout_seconds: float = Field(
        default=DEFAULT_SANDBOX_TIMEOUT_SECONDS,
        gt=0.0,
        le=MAX_SANDBOX_TIMEOUT_SECONDS,
    )
    stop_on_first_gate_failure: bool = False
    env: dict[str, str] = Field(default_factory=dict)


class Stage0VerificationResult(BaseModel):
    """Aggregate Stage-0 outcome including Tiers 1-4 short-circuit decisions."""

    test_run_id: uuid.UUID | None = None
    stage: Literal["stage_0"] = "stage_0"
    status: TestRunStatus
    passed: bool
    failed_gate: StaticGateName | None = None
    failure_code: SandboxFailureCode | None = None
    gates: list[StaticGateStageResult] = Field(default_factory=list)
    findings: list[StaticGateFinding] = Field(default_factory=list)
    tiers_skipped: list[str] = Field(default_factory=list)
    tier_statuses: dict[str, TierStatus] = Field(default_factory=dict)
    proceed_to_tier_1: bool = False
    total_duration_ms: int = Field(default=0, ge=0)
    confinement_verified: bool = True
    image_digest: str
    runtime: SandboxRuntimeMode
    executed_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


class TieredVerificationResult(BaseModel):
    """Pipeline outcome pairing Stage-0 gates with downstream Tiers 1-4 execution."""

    stage0: Stage0VerificationResult
    executed_tiers: list[str] = Field(default_factory=list)
    skipped_tiers: list[str] = Field(default_factory=list)
    tier_outputs: dict[str, Any] = Field(default_factory=dict)
    status: TestRunStatus


def _normalize_workspace_file(raw_path: str | None) -> str | None:
    if not raw_path:
        return None
    cleaned = raw_path.strip().replace("\\", "/")
    if cleaned.startswith("/workspace/"):
        return cleaned[len("/workspace/") :]
    if cleaned == "/workspace":
        return "."
    return cleaned


def _tail(text: str, limit: int = FAILURE_TAIL_BYTES) -> str:
    if len(text) <= limit:
        return text
    return text[-limit:]


def build_ruff_sast_command(
    target_paths: Sequence[str] = (".",),
    ruff_select: Sequence[str] = DEFAULT_RUFF_SELECT,
    ruff_ignore: Sequence[str] = DEFAULT_RUFF_IGNORE,
) -> list[str]:
    """Build deterministic Ruff SAST + lint CLI invocation inside `/workspace`."""
    targets = [t.strip() for t in target_paths if t.strip()] or ["."]
    rules = ",".join(r.strip() for r in ruff_select if r.strip()) or ",".join(DEFAULT_RUFF_SELECT)
    ignores = ",".join(r.strip() for r in ruff_ignore if r.strip())
    cmd = [
        "ruff",
        "check",
        "--output-format",
        "concise",
        "--cache-dir",
        "/tmp/.ruff_cache",
        "--extend-select",
        rules,
    ]
    if ignores:
        cmd.extend(["--extend-ignore", ignores])
    cmd.extend(targets)
    return cmd


def build_mypy_command(
    target_paths: Sequence[str] = (".",),
    mypy_args: Sequence[str] = (),
) -> list[str]:
    """Build deterministic Mypy type-checking CLI invocation inside `/workspace`."""
    targets = [t.strip() for t in target_paths if t.strip()] or ["."]
    extra = [a.strip() for a in mypy_args if a.strip()]
    return [
        "mypy",
        "--cache-dir",
        "/tmp/.mypy_cache",
        "--show-column-numbers",
        "--show-error-codes",
        "--no-color-output",
        "--ignore-missing-imports",
        "--disable-error-code=import-untyped",
        "--explicit-package-bases",
        *extra,
        *targets,
    ]


def build_offline_cve_command(dependency_files: Sequence[str] | None = None) -> list[str]:
    """Build self-contained `--network none` offline OSV PyPI dependency scan command."""
    _ = dependency_files  # explicit file filter is passed via MANTA_CVE_TARGET_FILES env var
    return ["python", "-c", _SANDBOX_OFFLINE_CVE_SCRIPT]


def _ruff_finding_from_json_item(item: dict[str, Any]) -> StaticGateFinding:
    loc = item.get("location") or {}
    code = str(item.get("code") or "RUFF_ERROR")
    return StaticGateFinding(
        gate=StaticGateName.RUFF_SAST,
        rule_id=code,
        severity="ERROR",
        message=str(item.get("message") or "Ruff violation"),
        file_path=_normalize_workspace_file(item.get("filename")),
        line=int(loc["row"]) if loc.get("row") is not None else None,
        column=int(loc["column"]) if loc.get("column") is not None else None,
    )


def _decode_truncated_ruff_json_array(stripped: str) -> list[StaticGateFinding]:
    """Recover complete JSON diagnostic objects from a truncated Ruff JSON array."""
    findings: list[StaticGateFinding] = []
    decoder = json.JSONDecoder()
    idx = 1  # skip opening '['
    length = len(stripped)
    while idx < length:
        while idx < length and stripped[idx] in " \t\r\n,":
            idx += 1
        if idx >= length or stripped[idx] == "]":
            break
        try:
            item, next_idx = decoder.raw_decode(stripped, idx)
        except json.JSONDecodeError:
            break
        if isinstance(item, dict):
            findings.append(_ruff_finding_from_json_item(item))
        idx = next_idx
    return findings


def parse_ruff_output(stdout: str, stderr: str = "") -> list[StaticGateFinding]:
    """Parse Ruff JSON (including truncated arrays) or concise/plain-text output into findings."""
    findings: list[StaticGateFinding] = []
    stripped = stdout.strip()
    if stripped:
        try:
            payload = json.loads(stripped)
            if isinstance(payload, list):
                return [
                    _ruff_finding_from_json_item(item) for item in payload if isinstance(item, dict)
                ]
        except json.JSONDecodeError:
            if stripped.startswith("["):
                recovered = _decode_truncated_ruff_json_array(stripped)
                if recovered:
                    return recovered

    for line in f"{stdout}\n{stderr}".splitlines():
        match = _RUFF_TEXT_RE.match(line.strip())
        if match:
            findings.append(
                StaticGateFinding(
                    gate=StaticGateName.RUFF_SAST,
                    rule_id=match.group("code"),
                    severity="ERROR",
                    message=match.group("msg").strip(),
                    file_path=_normalize_workspace_file(match.group("file")),
                    line=int(match.group("line")),
                    column=int(match.group("col")) if match.group("col") else None,
                )
            )
    return findings


def parse_mypy_output(stdout: str, stderr: str = "") -> list[StaticGateFinding]:
    """Parse Mypy JSON-lines or classic text output into structured findings."""
    findings: list[StaticGateFinding] = []
    notes: list[StaticGateFinding] = []
    combined = f"{stdout}\n{stderr}".strip()
    if not combined:
        return findings

    for raw_line in combined.splitlines():
        line = raw_line.strip()
        if not line:
            continue

        if line.startswith("{") and line.endswith("}"):
            try:
                obj = json.loads(line)
                if isinstance(obj, dict) and "file" in obj and "message" in obj:
                    sev = str(obj.get("severity", "error")).upper()
                    finding = StaticGateFinding(
                        gate=StaticGateName.MYPY_TYPES,
                        rule_id=str(obj.get("code") or "mypy"),
                        severity=sev,
                        message=str(obj["message"]),
                        file_path=_normalize_workspace_file(str(obj["file"])),
                        line=int(obj["line"]) if obj.get("line") is not None else None,
                        column=int(obj["column"]) if obj.get("column") is not None else None,
                    )
                    if sev == "NOTE":
                        notes.append(finding)
                    else:
                        findings.append(finding)
                    continue
            except (json.JSONDecodeError, ValueError):
                pass

        match = _MYPY_TEXT_RE.match(line)
        if match:
            sev = match.group("severity").upper()
            finding = StaticGateFinding(
                gate=StaticGateName.MYPY_TYPES,
                rule_id=match.group("code") or "mypy",
                severity=sev,
                message=match.group("msg").strip(),
                file_path=_normalize_workspace_file(match.group("file")),
                line=int(match.group("line")),
                column=int(match.group("col")) if match.group("col") else None,
            )
            if sev == "NOTE":
                notes.append(finding)
            else:
                findings.append(finding)

    return findings if findings else notes


def parse_offline_cve_output(
    stdout: str, stderr: str = ""
) -> tuple[list[StaticGateFinding], str | None]:
    """Parse offline CVE scanner JSON output into structured package/file/line findings."""
    stripped = stdout.strip()
    if not stripped:
        err = stderr.strip() or "Offline CVE scanner produced empty output"
        return [], err

    # Extract last JSON line in case preceding stdout warnings exist
    json_payload: dict[str, Any] | None = None
    for candidate in reversed(stripped.splitlines()):
        c = candidate.strip()
        if c.startswith("{") and c.endswith("}"):
            try:
                parsed = json.loads(c)
                if isinstance(parsed, dict) and "findings" in parsed:
                    json_payload = parsed
                    break
            except json.JSONDecodeError:
                continue

    if json_payload is None:
        return [], stderr.strip() or f"Unparseable offline CVE scanner output: {stripped[:300]}"

    findings: list[StaticGateFinding] = []
    for item in json_payload.get("findings") or []:
        if not isinstance(item, dict):
            continue
        cves = [str(c) for c in (item.get("cve_ids") or []) if c]
        adv_id = str(item.get("advisory_id") or "OSV")
        pkg = str(item.get("package") or "unknown")
        ver = str(item.get("installed_or_pinned_version") or "")
        fixed_ver = str(item["fixed_version"]) if item.get("fixed_version") else None
        summary = str(item.get("summary") or f"Vulnerable dependency {pkg}=={ver}")
        cve_label = ", ".join(cves) if cves else adv_id
        msg = f"{pkg} ({ver}) affected by {cve_label}: {summary}"
        if fixed_ver:
            msg = f"{msg} (fixed in {fixed_ver})"

        findings.append(
            StaticGateFinding(
                gate=StaticGateName.OFFLINE_CVE,
                rule_id=cves[0] if cves else adv_id,
                severity="CRITICAL",
                message=msg,
                file_path=_normalize_workspace_file(item.get("file")),
                line=int(item["line"]) if item.get("line") is not None else None,
                package_name=pkg,
                package_version=ver,
                fixed_version=fixed_ver,
                cve_ids=cves,
            )
        )
    return findings, None


def _failure_code_for_gate(gate: StaticGateName) -> SandboxFailureCode:
    if gate == StaticGateName.RUFF_SAST:
        return SandboxFailureCode.STAGE0_SAST_FAILED
    if gate == StaticGateName.MYPY_TYPES:
        return SandboxFailureCode.STAGE0_TYPE_CHECK_FAILED
    if gate == StaticGateName.OFFLINE_CVE:
        return SandboxFailureCode.STAGE0_CVE_FAILED
    return SandboxFailureCode.STAGE0_GATE_FAILED


class Stage0StaticGateRunner:
    """
    Runs Stage-0 static verification gates (Ruff SAST, Mypy types, Offline CVE scan)
    exclusively inside `EphemeralSandboxRunner` (`--network none`), capturing offending
    file/line/package locations and short-circuiting Tiers 1-4 on any failure.
    """

    def __init__(self, runner: EphemeralSandboxRunner | None = None) -> None:
        self.runner = runner or EphemeralSandboxRunner()

    async def _run_single_gate(
        self,
        *,
        gate: StaticGateName,
        command: list[str],
        request: Stage0VerificationRequest,
        extra_env: dict[str, str] | None = None,
        timeout_seconds: float,
        test_run_id: uuid.UUID | None,
    ) -> tuple[StaticGateStageResult, SandboxExecutionResult]:
        merged_env = dict(request.env)
        if extra_env:
            merged_env.update(extra_env)

        exec_req = SandboxExecutionRequest(
            tenant_id=request.tenant_id,
            repository_id=request.repository_id,
            suggestion_id=request.suggestion_id,
            kind=f"stage0_{gate.value}",
            image=request.image,
            command=command,
            workspace_path=request.workspace_path,
            env=merged_env,
            timeout_seconds=timeout_seconds,
        )
        sbx_res = await self.runner.execute(exec_req, test_run_id=test_run_id)

        net_mode = str(sbx_res.confinement.get("network_mode", ""))
        if net_mode != "none":
            raise RuntimeError(
                f"Stage-0 gate {gate.value} violated zero-egress invariant: network_mode={net_mode!r}"
            )

        findings: list[StaticGateFinding] = []
        error_msg: str | None = None
        if gate == StaticGateName.RUFF_SAST:
            findings = parse_ruff_output(sbx_res.stdout, sbx_res.stderr)
        elif gate == StaticGateName.MYPY_TYPES:
            findings = parse_mypy_output(sbx_res.stdout, sbx_res.stderr)
        elif gate == StaticGateName.OFFLINE_CVE:
            findings, error_msg = parse_offline_cve_output(sbx_res.stdout, sbx_res.stderr)

        if sbx_res.timed_out:
            status = GateStatus.ERROR
            error_msg = (
                sbx_res.failure_report.message
                if sbx_res.failure_report is not None
                else f"Gate {gate.value} timed out"
            )
        elif sbx_res.status == TestRunStatus.PASSED and not findings and error_msg is None:
            status = GateStatus.PASSED
        elif findings:
            status = GateStatus.FAILED
        elif sbx_res.failure_code == SandboxFailureCode.SANDBOX_RUNTIME_ERROR:
            status = GateStatus.ERROR
            error_msg = error_msg or (
                sbx_res.failure_report.message
                if sbx_res.failure_report is not None
                else f"Runtime error in {gate.value}"
            )
        else:
            status = GateStatus.FAILED if sbx_res.exit_code == 1 else GateStatus.ERROR
            if error_msg is None:
                error_msg = (
                    sbx_res.stderr.strip()
                    or sbx_res.stdout.strip()
                    or f"Gate {gate.value} failed with exit code {sbx_res.exit_code}"
                )

        stage_res = StaticGateStageResult(
            gate=gate,
            status=status,
            exit_code=sbx_res.exit_code,
            duration_ms=sbx_res.duration_ms,
            findings=findings,
            command=command,
            container_name=sbx_res.container_name,
            image_digest=sbx_res.image_digest,
            runtime=sbx_res.runtime,
            network_mode=net_mode,
            timed_out=sbx_res.timed_out,
            error_message=error_msg,
            stdout_tail=_tail(sbx_res.stdout),
            stderr_tail=_tail(sbx_res.stderr),
        )
        return stage_res, sbx_res

    async def run(
        self,
        request: Stage0VerificationRequest,
        *,
        test_run_id: uuid.UUID | None = None,
    ) -> Stage0VerificationResult:
        """
        Execute all 3 Stage-0 static gates inside `--network none` sandbox containers.

        Short-circuits Tiers 1-4 whenever any Stage-0 gate fails, times out, or errors.
        """
        raw_image = request.image if request.image is not None else settings.SANDBOX_IMAGE_DIGEST
        pinned = parse_and_validate_pinned_image(raw_image)
        total_budget = validate_timeout_seconds(request.timeout_seconds)
        validate_workspace_path(request.workspace_path)
        validate_sandbox_env(request.env)
        load_and_validate_seccomp_profile(self.runner.seccomp_profile_path)

        started_mono = time.monotonic()
        gate_specs: list[tuple[StaticGateName, list[str], dict[str, str] | None]] = [
            (
                StaticGateName.RUFF_SAST,
                build_ruff_sast_command(
                    request.target_paths,
                    request.ruff_select,
                    request.ruff_ignore,
                ),
                None,
            ),
            (
                StaticGateName.MYPY_TYPES,
                build_mypy_command(request.target_paths, request.mypy_args),
                None,
            ),
            (
                StaticGateName.OFFLINE_CVE,
                build_offline_cve_command(request.dependency_files),
                (
                    {"MANTA_CVE_TARGET_FILES": json.dumps(list(request.dependency_files))}
                    if request.dependency_files
                    else None
                ),
            ),
        ]

        gate_results: list[StaticGateStageResult] = []
        all_findings: list[StaticGateFinding] = []
        first_failed_gate: StaticGateName | None = None
        first_timed_out = False
        last_image = pinned.canonical
        last_runtime = SandboxRuntimeMode.RUNSC
        confinement_verified = True

        with start_linked_span(
            "verification.stage0.run",
            kind=SpanKind.INTERNAL,
            attributes={
                "manta.tenant_id": str(request.tenant_id),
                "manta.repository_id": str(request.repository_id),
                "manta.test_run_id": str(test_run_id or ""),
                "manta.stage0.image_digest": pinned.canonical,
            },
        ) as span:
            for gate_name, cmd, extra_env in gate_specs:
                if first_failed_gate is not None and request.stop_on_first_gate_failure:
                    gate_results.append(
                        StaticGateStageResult(
                            gate=gate_name,
                            status=GateStatus.SKIPPED,
                            command=cmd,
                            image_digest=last_image,
                            runtime=last_runtime,
                        )
                    )
                    continue

                elapsed = time.monotonic() - started_mono
                remaining = total_budget - elapsed
                if remaining <= 0.0:
                    first_timed_out = True
                    if first_failed_gate is None:
                        first_failed_gate = gate_name
                    gate_results.append(
                        StaticGateStageResult(
                            gate=gate_name,
                            status=GateStatus.ERROR,
                            timed_out=True,
                            error_message="Stage-0 cumulative timeout budget exhausted",
                            command=cmd,
                            image_digest=last_image,
                            runtime=last_runtime,
                        )
                    )
                    continue

                stage_res, sbx_res = await self._run_single_gate(
                    gate=gate_name,
                    command=cmd,
                    request=request,
                    extra_env=extra_env,
                    timeout_seconds=remaining,
                    test_run_id=test_run_id,
                )
                last_image = sbx_res.image_digest
                last_runtime = sbx_res.runtime
                if stage_res.network_mode != "none":
                    confinement_verified = False

                gate_results.append(stage_res)
                all_findings.extend(stage_res.findings)

                if stage_res.status != GateStatus.PASSED:
                    if first_failed_gate is None:
                        first_failed_gate = gate_name
                    if stage_res.timed_out:
                        first_timed_out = True

            total_duration_ms = max(0, int((time.monotonic() - started_mono) * 1000))
            passed = first_failed_gate is None and confinement_verified

            if passed:
                status = TestRunStatus.PASSED
                failure_code: SandboxFailureCode | None = None
                tiers_skipped: list[str] = []
                tier_statuses = {tier: TierStatus.PENDING for tier in ALL_VERIFICATION_TIERS}
                proceed_to_tier_1 = True
            else:
                status = TestRunStatus.VERIFICATION_FAILED
                if first_timed_out:
                    failure_code = SandboxFailureCode.SANDBOX_TIMEOUT
                elif first_failed_gate is not None:
                    failure_code = _failure_code_for_gate(first_failed_gate)
                else:
                    failure_code = SandboxFailureCode.STAGE0_GATE_FAILED
                tiers_skipped = list(ALL_VERIFICATION_TIERS)
                tier_statuses = {tier: TierStatus.SKIPPED for tier in ALL_VERIFICATION_TIERS}
                proceed_to_tier_1 = False

            span.set_attribute("manta.stage0.passed", passed)
            span.set_attribute("manta.stage0.findings_count", len(all_findings))
            span.set_attribute("manta.stage0.proceed_to_tier_1", proceed_to_tier_1)
            if first_failed_gate is not None:
                span.set_attribute("manta.stage0.failed_gate", first_failed_gate.value)

        return Stage0VerificationResult(
            test_run_id=test_run_id,
            status=status,
            passed=passed,
            failed_gate=first_failed_gate,
            failure_code=failure_code,
            gates=gate_results,
            findings=all_findings,
            tiers_skipped=tiers_skipped,
            tier_statuses=tier_statuses,
            proceed_to_tier_1=proceed_to_tier_1,
            total_duration_ms=total_duration_ms,
            confinement_verified=confinement_verified,
            image_digest=last_image,
            runtime=last_runtime,
        )

    async def run_pipeline(
        self,
        request: Stage0VerificationRequest,
        *,
        tier_runners: Mapping[str, Callable[[], Awaitable[Any]]] | None = None,
        test_run_id: uuid.UUID | None = None,
    ) -> TieredVerificationResult:
        """
        Execute Stage-0 first and fail-fast short-circuit Tiers 1-4 on any Stage-0 failure.

        Downstream `tier_runners` callbacks are invoked ONLY when all Stage-0 gates pass.
        """
        stage0 = await self.run(request, test_run_id=test_run_id)
        if not stage0.passed:
            return TieredVerificationResult(
                stage0=stage0,
                executed_tiers=[],
                skipped_tiers=list(ALL_VERIFICATION_TIERS),
                tier_outputs={},
                status=TestRunStatus.VERIFICATION_FAILED,
            )

        executed_tiers: list[str] = []
        skipped_tiers: list[str] = []
        tier_outputs: dict[str, Any] = {}
        pipeline_passed = True

        runners = tier_runners or {}
        for idx, tier_name in enumerate(ALL_VERIFICATION_TIERS):
            runner_fn = runners.get(tier_name)
            if runner_fn is None:
                continue
            tier_out = await runner_fn()
            executed_tiers.append(tier_name)
            tier_outputs[tier_name] = tier_out
            if isinstance(tier_out, dict) and tier_out.get("passed") is False:
                pipeline_passed = False
                skipped_tiers.extend(ALL_VERIFICATION_TIERS[idx + 1 :])
                break

        return TieredVerificationResult(
            stage0=stage0,
            executed_tiers=executed_tiers,
            skipped_tiers=skipped_tiers,
            tier_outputs=tier_outputs,
            status=TestRunStatus.PASSED if pipeline_passed else TestRunStatus.VERIFICATION_FAILED,
        )


__all__ = [
    "ALL_VERIFICATION_TIERS",
    "DEFAULT_RUFF_IGNORE",
    "DEFAULT_RUFF_SELECT",
    "GateStatus",
    "Stage0StaticGateRunner",
    "Stage0VerificationRequest",
    "Stage0VerificationResult",
    "StaticGateFinding",
    "StaticGateName",
    "StaticGateStageResult",
    "TierStatus",
    "TieredVerificationResult",
    "build_mypy_command",
    "build_offline_cve_command",
    "build_ruff_sast_command",
    "parse_mypy_output",
    "parse_offline_cve_output",
    "parse_ruff_output",
]
