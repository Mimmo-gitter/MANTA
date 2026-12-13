"""Automated tests for TASK-409-2 (SCRUM-627 / US-73): Stage-0 offline static gates."""

from __future__ import annotations

from contextlib import asynccontextmanager
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from typing import Any
import uuid

import pytest

from app.verification import (
    ALL_VERIFICATION_TIERS,
    EphemeralSandboxRunner,
    GateStatus,
    ImagePullPolicy,
    SandboxFailureCode,
    Stage0StaticGateRunner,
    Stage0VerificationRequest,
    StaticGateName,
    TestRunStatus,
    TierStatus,
    execute_stage0_verification_run,
    parse_mypy_output,
    parse_offline_cve_output,
    parse_ruff_output,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
PINNED_TEST_DIGEST = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
PINNED_TEST_IMAGE = f"ghcr.io/mimmo-gitter/manta-sandbox-python@sha256:{PINNED_TEST_DIGEST}"


class _FakeAsyncReader:
    def __init__(self, data: bytes) -> None:
        self._data = data
        self._offset = 0

    async def read(self, n: int = -1) -> bytes:
        if self._offset >= len(self._data):
            return b""
        if n <= 0:
            chunk = self._data[self._offset :]
            self._offset = len(self._data)
            return chunk
        chunk = self._data[self._offset : self._offset + n]
        self._offset += len(chunk)
        return chunk


class _FakeSubprocess:
    def __init__(self, *, returncode: int = 0, stdout: bytes = b"", stderr: bytes = b"") -> None:
        self.stdout = _FakeAsyncReader(stdout)
        self.stderr = _FakeAsyncReader(stderr)
        self._final_rc = returncode
        self.returncode: int | None = None

    async def wait(self) -> int:
        self.returncode = self._final_rc
        return self._final_rc

    def kill(self) -> None:
        self.returncode = 137

    def terminate(self) -> None:
        self.returncode = 143


class _Stage0DockerController:
    """Fake Docker dispatcher simulating Ruff, Mypy, and Offline CVE sandbox runs."""

    def __init__(
        self,
        *,
        ruff_rc: int = 0,
        ruff_stdout: bytes = b"[]\n",
        ruff_stderr: bytes = b"",
        mypy_rc: int = 0,
        mypy_stdout: bytes = b"Success: no issues found in 1 source file\n",
        mypy_stderr: bytes = b"",
        cve_rc: int = 0,
        cve_stdout: bytes | None = None,
        cve_stderr: bytes = b"",
        run_real_cve_script: bool = False,
        cve_db_path: Path | None = None,
        workspace_path: Path | None = None,
    ) -> None:
        self.ruff_rc = ruff_rc
        self.ruff_stdout = ruff_stdout
        self.ruff_stderr = ruff_stderr
        self.mypy_rc = mypy_rc
        self.mypy_stdout = mypy_stdout
        self.mypy_stderr = mypy_stderr
        self.cve_rc = cve_rc
        self.cve_stdout = (
            cve_stdout
            if cve_stdout is not None
            else json.dumps(
                {
                    "scanned_files": ["requirements.txt"],
                    "checked_packages": 1,
                    "db_path": "/opt/cve-db/osv-pypi.json",
                    "findings": [],
                }
            ).encode()
        )
        self.cve_stderr = cve_stderr
        self.run_real_cve_script = run_real_cve_script
        self.cve_db_path = cve_db_path
        self.workspace_path = workspace_path
        self.run_calls: list[tuple[str, ...]] = []

    async def __call__(self, *args: str) -> _FakeSubprocess:
        if len(args) >= 2 and args[1] == "info":
            return _FakeSubprocess(
                returncode=0, stdout=json.dumps({"runc": {}, "runsc": {}}).encode()
            )
        if len(args) >= 3 and args[1] == "image" and args[2] == "inspect":
            return _FakeSubprocess(returncode=0, stdout=json.dumps([PINNED_TEST_IMAGE]).encode())
        if len(args) >= 2 and args[1] == "inspect":
            return _FakeSubprocess(returncode=1, stderr=b"No such container")
        if len(args) >= 2 and args[1] == "run":
            self.run_calls.append(tuple(args))
            img_idx = args.index(PINNED_TEST_IMAGE)
            cmd = list(args[img_idx + 1 :])
            if cmd and cmd[0] == "ruff":
                return _FakeSubprocess(
                    returncode=self.ruff_rc, stdout=self.ruff_stdout, stderr=self.ruff_stderr
                )
            if cmd and cmd[0] == "mypy":
                return _FakeSubprocess(
                    returncode=self.mypy_rc, stdout=self.mypy_stdout, stderr=self.mypy_stderr
                )
            if cmd and cmd[0] == "python" and cmd[1] == "-c":
                if self.run_real_cve_script and self.workspace_path and self.cve_db_path:
                    env = os.environ.copy()
                    env["MANTA_OFFLINE_CVE_DB_PATH"] = str(self.cve_db_path)
                    for idx, tok in enumerate(args):
                        if tok == "-e" and idx + 1 < len(args) and "=" in args[idx + 1]:
                            k, v = args[idx + 1].split("=", 1)
                            if k == "MANTA_CVE_TARGET_FILES":
                                env[k] = v
                    script = cmd[2].replace(
                        'pathlib.Path("/workspace")', f"pathlib.Path({str(self.workspace_path)!r})"
                    )
                    proc = subprocess.run(
                        [sys.executable, "-c", script],
                        env=env,
                        capture_output=True,
                        check=False,
                    )
                    return _FakeSubprocess(
                        returncode=proc.returncode, stdout=proc.stdout, stderr=proc.stderr
                    )
                return _FakeSubprocess(
                    returncode=self.cve_rc, stdout=self.cve_stdout, stderr=self.cve_stderr
                )
        return _FakeSubprocess(returncode=0)


def _build_seed_db(tmp_path: Path) -> Path:
    script_path = REPO_ROOT / "sandbox" / "scripts" / "build_offline_cve_db.py"
    seed_path = REPO_ROOT / "sandbox" / "cve-db" / "osv-seed.json"
    spec = importlib.util.spec_from_file_location("build_offline_cve_db", script_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    out_dir = tmp_path / "cve-db"
    mod.build_offline_cve_db(seed_path=seed_path, output_dir=out_dir, fetch_live=False)
    return out_dir / "osv-pypi.json"


def _make_request(workspace: Path, *, stop_fast: bool = False) -> Stage0VerificationRequest:
    return Stage0VerificationRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        workspace_path=str(workspace),
        image=PINNED_TEST_IMAGE,
        stop_on_first_gate_failure=stop_fast,
    )


def _assert_all_calls_network_none(calls: list[tuple[str, ...]]) -> None:
    assert calls, "Expected at least one sandbox docker run invocation"
    for call in calls:
        net_idx = call.index("--network")
        assert call[net_idx + 1] == "none"
        assert "--read-only" in call


# ---------------------------------------------------------------------------
# 1. Parser Unit Tests
# ---------------------------------------------------------------------------


def test_parsers_extract_file_line_and_package_details() -> None:
    ruff_json = json.dumps(
        [
            {
                "code": "S605",
                "filename": "/workspace/src/runner.py",
                "location": {"row": 14, "column": 5},
                "message": "Starting a process with a shell",
            }
        ]
    )
    ruff_findings = parse_ruff_output(ruff_json)
    assert len(ruff_findings) == 1
    assert ruff_findings[0].file_path == "src/runner.py"
    assert ruff_findings[0].line == 14
    assert ruff_findings[0].column == 5
    assert ruff_findings[0].rule_id == "S605"

    mypy_out = (
        '/workspace/src/calc.py:9:12: error: Argument 1 to "add" has incompatible type "str"; '
        'expected "int"  [arg-type]\n'
        "Found 1 error in 1 file (checked 1 source file)\n"
    )
    mypy_findings = parse_mypy_output(mypy_out)
    assert len(mypy_findings) == 1
    assert mypy_findings[0].file_path == "src/calc.py"
    assert mypy_findings[0].line == 9
    assert mypy_findings[0].column == 12
    assert mypy_findings[0].rule_id == "arg-type"

    cve_payload = json.dumps(
        {
            "scanned_files": ["requirements.txt"],
            "checked_packages": 1,
            "findings": [
                {
                    "file": "requirements.txt",
                    "line": 3,
                    "package": "urllib3",
                    "installed_or_pinned_version": "1.26.18",
                    "advisory_id": "GHSA-34jh-p97f-mpxf",
                    "cve_ids": ["CVE-2024-37891"],
                    "fixed_version": "1.26.19",
                    "summary": "urllib3 header leak",
                }
            ],
        }
    )
    cve_findings, cve_err = parse_offline_cve_output(cve_payload)
    assert cve_err is None
    assert len(cve_findings) == 1
    assert cve_findings[0].file_path == "requirements.txt"
    assert cve_findings[0].line == 3
    assert cve_findings[0].package_name == "urllib3"
    assert cve_findings[0].package_version == "1.26.18"
    assert cve_findings[0].fixed_version == "1.26.19"
    assert cve_findings[0].cve_ids == ["CVE-2024-37891"]


# ---------------------------------------------------------------------------
# 2. US-73 Four Scenario Tests (Ruff Fail, Mypy Fail, CVE Fail, Clean Pass)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_stage0_sast_failure_captures_location_and_skips_tiers_1_to_4(tmp_path: Path) -> None:
    (tmp_path / "bad_sast.py").write_text("import os\nos.system('id')\n", encoding="utf-8")
    ruff_out = json.dumps(
        [
            {
                "code": "S605",
                "filename": "/workspace/bad_sast.py",
                "location": {"row": 2, "column": 1},
                "message": "Starting a process with a shell",
            }
        ]
    ).encode()
    ctrl = _Stage0DockerController(ruff_rc=1, ruff_stdout=ruff_out)
    sbx = EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    gate_runner = Stage0StaticGateRunner(runner=sbx)

    executed_tiers: list[str] = []

    async def _tier_cb(name: str) -> dict[str, Any]:
        executed_tiers.append(name)
        return {"passed": True}

    res = await gate_runner.run_pipeline(
        _make_request(tmp_path),
        tier_runners={t: (lambda n=t: _tier_cb(n)) for t in ALL_VERIFICATION_TIERS},
    )

    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.stage0.passed is False
    assert res.stage0.failed_gate == StaticGateName.RUFF_SAST
    assert res.stage0.failure_code == SandboxFailureCode.STAGE0_SAST_FAILED
    assert res.stage0.proceed_to_tier_1 is False
    assert res.stage0.tiers_skipped == list(ALL_VERIFICATION_TIERS)
    assert all(res.stage0.tier_statuses[t] == TierStatus.SKIPPED for t in ALL_VERIFICATION_TIERS)
    assert res.executed_tiers == []
    assert executed_tiers == []
    assert res.skipped_tiers == list(ALL_VERIFICATION_TIERS)
    assert len(res.stage0.findings) == 1
    assert res.stage0.findings[0].file_path == "bad_sast.py"
    assert res.stage0.findings[0].line == 2
    assert res.stage0.findings[0].rule_id == "S605"
    _assert_all_calls_network_none(ctrl.run_calls)


@pytest.mark.asyncio
async def test_stage0_mypy_failure_captures_location_and_skips_tiers_1_to_4(tmp_path: Path) -> None:
    (tmp_path / "bad_types.py").write_text(
        "def add(x: int) -> int:\n    return 'oops'\n", encoding="utf-8"
    )
    mypy_out = (
        b'/workspace/bad_types.py:2:12: error: Incompatible return value type (got "str", expected "int")  [return-value]\n'
        b"Found 1 error in 1 file (checked 1 source file)\n"
    )
    ctrl = _Stage0DockerController(mypy_rc=1, mypy_stdout=mypy_out)
    sbx = EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    gate_runner = Stage0StaticGateRunner(runner=sbx)

    tier1_called = False

    async def _tier1() -> dict[str, Any]:
        nonlocal tier1_called
        tier1_called = True
        return {"passed": True}

    res = await gate_runner.run_pipeline(
        _make_request(tmp_path),
        tier_runners={"tier_1": _tier1},
    )

    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.stage0.passed is False
    assert res.stage0.failed_gate == StaticGateName.MYPY_TYPES
    assert res.stage0.failure_code == SandboxFailureCode.STAGE0_TYPE_CHECK_FAILED
    assert res.stage0.proceed_to_tier_1 is False
    assert res.skipped_tiers == list(ALL_VERIFICATION_TIERS)
    assert tier1_called is False
    assert len(res.stage0.findings) == 1
    assert res.stage0.findings[0].file_path == "bad_types.py"
    assert res.stage0.findings[0].line == 2
    assert res.stage0.findings[0].rule_id == "return-value"
    _assert_all_calls_network_none(ctrl.run_calls)


@pytest.mark.asyncio
async def test_stage0_offline_cve_failure_against_real_seed_db_skips_tiers_1_to_4(
    tmp_path: Path,
) -> None:
    db_path = _build_seed_db(tmp_path)
    ws = tmp_path / "repo"
    ws.mkdir()
    (ws / "requirements.txt").write_text("pytest==8.3.5\nurllib3==1.26.18\n", encoding="utf-8")
    (ws / "pyproject.toml").write_text(
        '[project]\nname = "demo"\nversion = "0.1.0"\ndependencies = [\n  "pyyaml==5.3.1",\n]\n',
        encoding="utf-8",
    )

    ctrl = _Stage0DockerController(
        run_real_cve_script=True,
        cve_db_path=db_path,
        workspace_path=ws,
    )
    sbx = EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    gate_runner = Stage0StaticGateRunner(runner=sbx)

    tier_calls = 0

    async def _tier() -> dict[str, Any]:
        nonlocal tier_calls
        tier_calls += 1
        return {"passed": True}

    res = await gate_runner.run_pipeline(
        _make_request(ws),
        tier_runners={t: _tier for t in ALL_VERIFICATION_TIERS},
    )

    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.stage0.passed is False
    assert res.stage0.failed_gate == StaticGateName.OFFLINE_CVE
    assert res.stage0.failure_code == SandboxFailureCode.STAGE0_CVE_FAILED
    assert res.stage0.proceed_to_tier_1 is False
    assert res.skipped_tiers == list(ALL_VERIFICATION_TIERS)
    assert tier_calls == 0

    by_pkg = {f.package_name: f for f in res.stage0.findings}
    assert "urllib3" in by_pkg
    assert by_pkg["urllib3"].file_path == "requirements.txt"
    assert by_pkg["urllib3"].line == 2
    assert by_pkg["urllib3"].package_version == "1.26.18"
    assert by_pkg["urllib3"].fixed_version == "1.26.19"
    assert "CVE-2024-37891" in by_pkg["urllib3"].cve_ids

    assert "pyyaml" in by_pkg
    assert by_pkg["pyyaml"].file_path == "pyproject.toml"
    assert by_pkg["pyyaml"].line == 5
    assert "CVE-2020-14343" in by_pkg["pyyaml"].cve_ids
    _assert_all_calls_network_none(ctrl.run_calls)


@pytest.mark.asyncio
async def test_stage0_clean_candidate_passes_and_proceeds_to_tier_1(tmp_path: Path) -> None:
    db_path = _build_seed_db(tmp_path)
    ws = tmp_path / "clean_repo"
    ws.mkdir()
    (ws / "requirements.txt").write_text("urllib3==2.2.2\nrequests==2.32.3\n", encoding="utf-8")

    ctrl = _Stage0DockerController(
        run_real_cve_script=True,
        cve_db_path=db_path,
        workspace_path=ws,
    )
    sbx = EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    gate_runner = Stage0StaticGateRunner(runner=sbx)

    executed: list[str] = []

    async def _run_tier(name: str) -> dict[str, Any]:
        executed.append(name)
        return {"passed": True}

    res = await gate_runner.run_pipeline(
        _make_request(ws),
        tier_runners={t: (lambda n=t: _run_tier(n)) for t in ALL_VERIFICATION_TIERS},
    )

    assert res.status == TestRunStatus.PASSED
    assert res.stage0.passed is True
    assert res.stage0.failed_gate is None
    assert res.stage0.failure_code is None
    assert res.stage0.proceed_to_tier_1 is True
    assert res.stage0.tiers_skipped == []
    assert res.stage0.findings == []
    assert len(res.stage0.gates) == 3
    assert all(g.status == GateStatus.PASSED for g in res.stage0.gates)
    assert res.executed_tiers == list(ALL_VERIFICATION_TIERS)
    assert executed == list(ALL_VERIFICATION_TIERS)
    _assert_all_calls_network_none(ctrl.run_calls)


# ---------------------------------------------------------------------------
# 3. Fail-Fast Stop Mode, Missing DB Fail-Closed, CLI & RLS Persistence
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_stage0_stop_on_first_gate_failure_skips_remaining_gates(tmp_path: Path) -> None:
    ruff_out = json.dumps(
        [
            {
                "code": "F401",
                "filename": "/workspace/a.py",
                "location": {"row": 1, "column": 8},
                "message": "unused",
            }
        ]
    ).encode()
    ctrl = _Stage0DockerController(ruff_rc=1, ruff_stdout=ruff_out)
    sbx = EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    gate_runner = Stage0StaticGateRunner(runner=sbx)

    res = await gate_runner.run(_make_request(tmp_path, stop_fast=True))
    assert res.passed is False
    assert [g.status for g in res.gates] == [
        GateStatus.FAILED,
        GateStatus.SKIPPED,
        GateStatus.SKIPPED,
    ]
    assert len(ctrl.run_calls) == 1


@pytest.mark.asyncio
async def test_stage0_missing_cve_db_fails_closed(tmp_path: Path) -> None:
    ctrl = _Stage0DockerController(
        run_real_cve_script=True,
        cve_db_path=tmp_path / "nonexistent.json",
        workspace_path=tmp_path,
    )
    sbx = EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    gate_runner = Stage0StaticGateRunner(runner=sbx)

    res = await gate_runner.run(_make_request(tmp_path))
    assert res.passed is False
    assert res.failed_gate == StaticGateName.OFFLINE_CVE
    assert res.gates[2].status == GateStatus.ERROR
    assert "Offline CVE DB not found" in (res.gates[2].error_message or "")


def test_offline_cve_check_cli_package_and_workspace_modes(tmp_path: Path) -> None:
    db_path = _build_seed_db(tmp_path)
    cli_path = REPO_ROOT / "sandbox" / "scripts" / "offline_cve_check.py"

    # Legacy --package mode remains compatible with build_and_pin.sh
    pkg_proc = subprocess.run(
        [sys.executable, str(cli_path), "--package", "urllib3", "--db-path", str(db_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert pkg_proc.returncode == 0
    pkg_payload = json.loads(pkg_proc.stdout)
    assert pkg_payload["package"] == "urllib3"
    assert pkg_payload["advisory_count"] >= 1

    # New --workspace mode detects vulnerable dependency and passes clean one
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "requirements.txt").write_text("requests==2.31.0\n", encoding="utf-8")
    vuln_proc = subprocess.run(
        [sys.executable, str(cli_path), "--workspace", str(ws), "--db-path", str(db_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert vuln_proc.returncode == 1
    vuln_payload = json.loads(vuln_proc.stdout)
    assert vuln_payload["findings"][0]["package"] == "requests"
    assert vuln_payload["findings"][0]["line"] == 1

    (ws / "requirements.txt").write_text("requests==2.32.3\n", encoding="utf-8")
    clean_proc = subprocess.run(
        [sys.executable, str(cli_path), "--workspace", str(ws), "--db-path", str(db_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert clean_proc.returncode == 0


@pytest.mark.asyncio
async def test_execute_stage0_verification_run_persists_test_run_and_results(
    tmp_path: Path,
) -> None:
    ruff_out = json.dumps(
        [
            {
                "code": "S105",
                "filename": "/workspace/cfg.py",
                "location": {"row": 4, "column": 1},
                "message": "secret",
            }
        ]
    ).encode()
    ctrl = _Stage0DockerController(ruff_rc=1, ruff_stdout=ruff_out)
    sbx = EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)

    added_objects: list[Any] = []
    executed_statements: list[Any] = []

    class _FakeSession:
        def add(self, obj: Any) -> None:
            added_objects.append(obj)

        async def execute(self, stmt: Any) -> None:
            executed_statements.append(stmt)

        async def flush(self) -> None:
            return None

    @asynccontextmanager
    async def _fake_tenant_session(_tenant_id: uuid.UUID):
        yield _FakeSession()

    req = Stage0VerificationRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        suggestion_id=uuid.uuid4(),
        workspace_path=str(tmp_path),
        image=PINNED_TEST_IMAGE,
    )
    res = await execute_stage0_verification_run(
        req,
        runner=sbx,
        tenant_session_factory=_fake_tenant_session,
    )

    assert res.passed is False
    assert res.failure_code == SandboxFailureCode.STAGE0_SAST_FAILED
    assert res.test_run_id is not None
    # Phase 1 TestRun + 3 per-gate TestResult rows
    assert len(added_objects) == 4
    assert added_objects[0].kind == "stage0_static"
    assert [obj.test_name for obj in added_objects[1:]] == [
        "__stage0_ruff_sast__",
        "__stage0_mypy_types__",
        "__stage0_offline_cve__",
    ]
    # Phase 3 updates TestRun and RefactoringSuggestion
    assert len(executed_statements) == 2


@pytest.mark.asyncio
async def test_live_docker_stage0_gates_if_available(tmp_path: Path) -> None:
    try:
        probe = subprocess.run(
            ["docker", "info", "--format", "{{json .Runtimes}}"],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except Exception as exc:
        pytest.skip(f"Docker CLI unavailable: {exc}")

    if probe.returncode != 0:
        pytest.skip(f"Docker daemon unreachable: {probe.stderr.strip()}")

    image = (os.getenv("SANDBOX_IMAGE_DIGEST") or "").strip()
    if not image:
        pytest.skip("SANDBOX_IMAGE_DIGEST not set for live Stage-0 Docker test")

    (tmp_path / "good.py").write_text(
        "def add(a: int, b: int) -> int:\n    return a + b\n", encoding="utf-8"
    )
    (tmp_path / "requirements.txt").write_text("urllib3==2.2.2\n", encoding="utf-8")

    sbx = EphemeralSandboxRunner(
        allow_docker_fallback=True,
        pull_policy=ImagePullPolicy.IF_NOT_PRESENT,
    )
    gate_runner = Stage0StaticGateRunner(runner=sbx)
    res = await gate_runner.run(
        Stage0VerificationRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            workspace_path=str(tmp_path),
            image=image,
            timeout_seconds=60.0,
        )
    )
    assert res.passed is True, res.model_dump_json(indent=2)
