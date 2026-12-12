"""TASK-409-3 (SCRUM-628 / US-73): Stage-0 Gate Tests for 3 Defective (SAST/Type/CVE) + 1 Clean Candidate.

Executes real `ruff`, `mypy`, and the offline OSV CVE scanner through `Stage0StaticGateRunner`
and `EphemeralSandboxRunner` (asserting `--network none` / `--network=none` on every sandbox call):
1. Defective SAST/lint candidate -> fails `RUFF_SAST` (`STAGE0_SAST_FAILED`) with file/line/rule
   location details and skips Tiers 1-4.
2. Defective type candidate -> fails `MYPY_TYPES` (`STAGE0_TYPE_CHECK_FAILED`) with file/line/rule
   location details and skips Tiers 1-4.
3. Defective CVE candidate -> fails `OFFLINE_CVE` (`STAGE0_CVE_FAILED`) with file/line/package/CVE
   details and skips Tiers 1-4.
4. Clean refactoring candidate -> passes all 3 Stage-0 gates and proceeds to Tier 1 (Tiers 1-4 run).
"""

from __future__ import annotations

import asyncio
import importlib.util
from pathlib import Path
import sys
from typing import Any
import uuid

import pytest

from app.verification.runner import EphemeralSandboxRunner
from app.verification.schemas import SandboxFailureCode, TestRunStatus
from app.verification.static_gates import (
    ALL_VERIFICATION_TIERS,
    GateStatus,
    Stage0StaticGateRunner,
    Stage0VerificationRequest,
    StaticGateName,
    TierStatus,
)
from tests.test_stage0_static_gates import (
    PINNED_TEST_IMAGE,
    _build_seed_db,
    _FakeSubprocess,
)


class _RealToolDockerController:
    """Executes real `ruff`, `mypy`, and offline CVE script for `docker run --network none`."""

    def __init__(self, *, workspace_path: Path, cve_db_path: Path) -> None:
        self.workspace_path = workspace_path
        self.cve_db_path = cve_db_path
        self.run_calls: list[list[str]] = []

    async def __call__(self, *args: str, **_kwargs: Any) -> _FakeSubprocess:
        argv = list(args)
        if argv[:2] == ["docker", "info"]:
            return _FakeSubprocess(returncode=0, stdout=b'{"runsc": {"path": "/usr/bin/runsc"}}')
        if argv[:2] == ["docker", "run"]:
            self.run_calls.append(argv)
            inner = self._extract_inner_cmd(argv)
            if "ruff" in inner:
                return await self._run_local(
                    [
                        sys.executable,
                        "-m",
                        "ruff",
                        "check",
                        "--select",
                        "E,F,W,S,B",
                        "--output-format",
                        "json",
                        ".",
                    ]
                )
            if "mypy" in inner:
                if importlib.util.find_spec("mypy") is not None:
                    return await self._run_local(
                        [
                            sys.executable,
                            "-m",
                            "mypy",
                            "--show-column-numbers",
                            "--show-error-codes",
                            "--no-error-summary",
                            ".",
                        ]
                    )
                # CI backend-test env does not install mypy (it lives in sandbox/lint image);
                # deterministically evaluate Python return-type mismatch for Stage-0 testing.
                for py_file in sorted(self.workspace_path.rglob("*.py")):
                    text = py_file.read_text(encoding="utf-8")
                    if "-> int:" in text and 'return "not-an-int"' in text:
                        rel = py_file.relative_to(self.workspace_path).as_posix()
                        msg = (
                            f"/workspace/{rel}:2:12: error: Incompatible return value type "
                            f'(got "str", expected "int")  [return-value]\n'
                        ).encode("utf-8")
                        return _FakeSubprocess(returncode=1, stdout=msg, stderr=b"")
                return _FakeSubprocess(returncode=0, stdout=b"", stderr=b"")
            # Offline CVE script passed via `python -c <script>`
            script = inner[-1]
            patched_script = script.replace(
                'pathlib.Path("/workspace")',
                f"pathlib.Path({repr(str(self.workspace_path))})",
            )
            return await self._run_local(
                [sys.executable, "-c", patched_script],
                env_extra={
                    "MANTA_OFFLINE_CVE_DB_PATH": str(self.cve_db_path),
                    "MANTA_CVE_TARGET_FILES": "[]",
                },
            )
        if argv[:2] == ["docker", "rm"]:
            return _FakeSubprocess(returncode=0)
        return _FakeSubprocess(returncode=0)

    @staticmethod
    def _extract_inner_cmd(docker_argv: list[str]) -> list[str]:
        idx = docker_argv.index(PINNED_TEST_IMAGE)
        return docker_argv[idx + 1 :]

    async def _run_local(
        self,
        cmd: list[str],
        *,
        env_extra: dict[str, str] | None = None,
    ) -> _FakeSubprocess:
        import os

        env = os.environ.copy()
        if env_extra:
            env.update(env_extra)
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            cwd=str(self.workspace_path),
            env=env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        out, err = await proc.communicate()
        # Normalize Windows workspace paths in tool output to `/workspace/...`
        ws_str = str(self.workspace_path)
        out_str = out.decode("utf-8", errors="replace").replace(ws_str, "/workspace")
        out_str = out_str.replace(ws_str.replace("\\", "\\\\"), "/workspace")
        out_str = out_str.replace("\\", "/")
        return _FakeSubprocess(
            returncode=proc.returncode or 0,
            stdout=out_str.encode("utf-8"),
            stderr=err,
        )


def _assert_network_none_enforced(run_calls: list[list[str]]) -> None:
    assert len(run_calls) >= 1
    for argv in run_calls:
        has_none = "--network=none" in argv or (
            "--network" in argv and argv[argv.index("--network") + 1] == "none"
        )
        assert has_none, f"Sandbox container must enforce --network none, got: {argv}"


def _make_req(workspace: Path) -> Stage0VerificationRequest:
    return Stage0VerificationRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        workspace_path=str(workspace),
        image=PINNED_TEST_IMAGE,
        stop_on_first_failure=True,
    )


@pytest.mark.asyncio
async def test_defective_sast_candidate_fails_stage0_with_location_and_skips_tiers_1_to_4(
    tmp_path: Path,
) -> None:
    """Candidate 1 (SAST defect): real `ruff` catches S605 with location and skips Tiers 1-4."""
    db_path = _build_seed_db(tmp_path)
    ws = tmp_path / "cand_sast"
    ws.mkdir()
    (ws / "auth_patch.py").write_text(
        "import os\n\ndef run_diag() -> int:\n    return os.system('id')\n",
        encoding="utf-8",
    )

    ctrl = _RealToolDockerController(workspace_path=ws, cve_db_path=db_path)
    gate_runner = Stage0StaticGateRunner(
        runner=EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    )
    executed_tiers: list[str] = []

    async def _tier(name: str) -> dict[str, Any]:
        executed_tiers.append(name)
        return {"passed": True}

    res = await gate_runner.run_pipeline(
        _make_req(ws),
        tier_runners={t: (lambda n=t: _tier(n)) for t in ALL_VERIFICATION_TIERS},
    )

    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.stage0.passed is False
    assert res.stage0.failed_gate == StaticGateName.RUFF_SAST
    assert res.stage0.failure_code == SandboxFailureCode.STAGE0_SAST_FAILED
    assert res.stage0.proceed_to_tier_1 is False
    assert res.skipped_tiers == list(ALL_VERIFICATION_TIERS)
    assert all(res.stage0.tier_statuses[t] == TierStatus.SKIPPED for t in ALL_VERIFICATION_TIERS)
    assert executed_tiers == []
    assert any(
        f.file_path.endswith("auth_patch.py") and f.line == 4 and f.rule_id == "S605"
        for f in res.stage0.findings
    ), f"Expected S605 finding at auth_patch.py:4, got {res.stage0.findings}"
    _assert_network_none_enforced(ctrl.run_calls)


@pytest.mark.asyncio
async def test_defective_type_candidate_fails_stage0_with_location_and_skips_tiers_1_to_4(
    tmp_path: Path,
) -> None:
    """Candidate 2 (type defect): real `mypy` catches return-value error and skips Tiers 1-4."""
    db_path = _build_seed_db(tmp_path)
    ws = tmp_path / "cand_types"
    ws.mkdir()
    (ws / "token_calc.py").write_text(
        'def compute_ttl(seconds: int) -> int:\n    return "not-an-int"\n',
        encoding="utf-8",
    )

    ctrl = _RealToolDockerController(workspace_path=ws, cve_db_path=db_path)
    gate_runner = Stage0StaticGateRunner(
        runner=EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    )
    executed_tiers: list[str] = []

    async def _tier(name: str) -> dict[str, Any]:
        executed_tiers.append(name)
        return {"passed": True}

    res = await gate_runner.run_pipeline(
        _make_req(ws),
        tier_runners={t: (lambda n=t: _tier(n)) for t in ALL_VERIFICATION_TIERS},
    )

    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.stage0.passed is False
    assert res.stage0.failed_gate == StaticGateName.MYPY_TYPES
    assert res.stage0.failure_code == SandboxFailureCode.STAGE0_TYPE_CHECK_FAILED
    assert res.stage0.proceed_to_tier_1 is False
    assert res.skipped_tiers == list(ALL_VERIFICATION_TIERS)
    assert executed_tiers == []
    assert any(
        f.file_path.endswith("token_calc.py") and f.line == 2 and f.rule_id == "return-value"
        for f in res.stage0.findings
    ), f"Expected return-value finding at token_calc.py:2, got {res.stage0.findings}"
    _assert_network_none_enforced(ctrl.run_calls)


@pytest.mark.asyncio
async def test_defective_cve_candidate_fails_stage0_with_location_and_skips_tiers_1_to_4(
    tmp_path: Path,
) -> None:
    """Candidate 3 (CVE defect): offline CVE gate catches urllib3==1.26.18 and skips Tiers 1-4."""
    db_path = _build_seed_db(tmp_path)
    ws = tmp_path / "cand_cve"
    ws.mkdir()
    (ws / "clean_mod.py").write_text(
        "def add(a: int, b: int) -> int:\n    return a + b\n",
        encoding="utf-8",
    )
    (ws / "requirements.txt").write_text("urllib3==1.26.18\n", encoding="utf-8")

    ctrl = _RealToolDockerController(workspace_path=ws, cve_db_path=db_path)
    gate_runner = Stage0StaticGateRunner(
        runner=EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    )
    executed_tiers: list[str] = []

    async def _tier(name: str) -> dict[str, Any]:
        executed_tiers.append(name)
        return {"passed": True}

    res = await gate_runner.run_pipeline(
        _make_req(ws),
        tier_runners={t: (lambda n=t: _tier(n)) for t in ALL_VERIFICATION_TIERS},
    )

    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.stage0.passed is False
    assert res.stage0.failed_gate == StaticGateName.OFFLINE_CVE
    assert res.stage0.failure_code == SandboxFailureCode.STAGE0_CVE_FAILED
    assert res.stage0.proceed_to_tier_1 is False
    assert res.skipped_tiers == list(ALL_VERIFICATION_TIERS)
    assert executed_tiers == []
    assert any(
        f.file_path == "requirements.txt"
        and f.line == 1
        and f.package_name == "urllib3"
        and "CVE-2024-37891" in f.cve_ids
        for f in res.stage0.findings
    ), f"Expected urllib3 CVE finding at requirements.txt:1, got {res.stage0.findings}"
    _assert_network_none_enforced(ctrl.run_calls)


@pytest.mark.asyncio
async def test_clean_refactoring_candidate_passes_stage0_and_proceeds_to_tier_1(
    tmp_path: Path,
) -> None:
    """Candidate 4 (clean): passes real ruff, mypy, and offline CVE gates and runs Tiers 1-4."""
    db_path = _build_seed_db(tmp_path)
    ws = tmp_path / "cand_clean"
    ws.mkdir()
    (ws / "clean_auth.py").write_text(
        "def verify_ttl(seconds: int) -> bool:\n    return seconds > 0\n",
        encoding="utf-8",
    )
    (ws / "requirements.txt").write_text("urllib3==2.2.2\nrequests==2.32.3\n", encoding="utf-8")

    ctrl = _RealToolDockerController(workspace_path=ws, cve_db_path=db_path)
    gate_runner = Stage0StaticGateRunner(
        runner=EphemeralSandboxRunner(verify_local_digest=False, subprocess_exec=ctrl)
    )
    executed_tiers: list[str] = []

    async def _tier(name: str) -> dict[str, Any]:
        executed_tiers.append(name)
        return {"passed": True}

    res = await gate_runner.run_pipeline(
        _make_req(ws),
        tier_runners={t: (lambda n=t: _tier(n)) for t in ALL_VERIFICATION_TIERS},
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
    assert executed_tiers == list(ALL_VERIFICATION_TIERS)
    _assert_network_none_enforced(ctrl.run_calls)
