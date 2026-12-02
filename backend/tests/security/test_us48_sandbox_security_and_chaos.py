"""TASK-322-2 (SCRUM-589 / STORY-322 / US-48): Sandbox security & chaos test suite.

Proves confinement invariants, timeout cleanup (zero leaked containers), and
`VERIFICATION_FAILED` state persistence:
1. Outbound network egress blocking (`--network=none` + simulated egress denial).
2. Read-only rootfs write denial (`--read-only` + simulated EROFS failure).
3. Rejection of non-`@sha256` image references before any container invocation.
4. `120s` timeout cap, `SIGKILL` process kill with `SANDBOX_TIMEOUT`, zero leaked
   containers, and `VERIFICATION_FAILED` persistence in `TestRun`.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any
import uuid

from pydantic import ValidationError
import pytest

from app.db.models.models import TestResult, TestRun
from app.verification import (
    DEFAULT_SANDBOX_TIMEOUT_SECONDS,
    EphemeralSandboxRunner,
    ImagePullPolicy,
    SandboxDigestMismatchError,
    SandboxExecutionRequest,
    SandboxFailureCode,
    TestRunStatus,
    UnpinnedImageError,
    execute_sandbox_test_run,
    parse_and_validate_pinned_image,
)
from tests.test_sandbox_runner_and_contract import (
    PINNED_TEST_IMAGE,
    _DockerScriptController,
    _FakeTestRunSession,
)


def _run_flag_value(run_cmd: tuple[str, ...], flag: str) -> str | None:
    for idx, token in enumerate(run_cmd):
        if token == flag and idx + 1 < len(run_cmd):
            return run_cmd[idx + 1]
        if token.startswith(f"{flag}="):
            return token.split("=", 1)[1]
    return None


# ---------------------------------------------------------------------------
# 1. Outbound Network Egress Blocking
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sandbox_blocks_outbound_network_egress_and_persists_failure() -> None:
    """Sandbox enforces `--network none` and persists VERIFICATION_FAILED on egress denial."""
    ctrl = _DockerScriptController(
        runtimes={"runc": {}, "runsc": {}},
        run_returncode=1,
        run_stderr=b"OSError: [Errno 101] Network is unreachable (outbound egress blocked)\n",
    )
    runner = EphemeralSandboxRunner(
        allow_docker_fallback=True,
        pull_policy=ImagePullPolicy.NEVER,
        subprocess_exec=ctrl,
    )

    store: dict[uuid.UUID, TestRun] = {}
    results: list[TestResult] = []

    @asynccontextmanager
    async def _fake_ctx(_tid: uuid.UUID):
        yield _FakeTestRunSession(store, results)

    req = SandboxExecutionRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        image=PINNED_TEST_IMAGE,
        command=[
            "python",
            "-c",
            "import urllib.request; urllib.request.urlopen('https://example.com')",
        ],
    )

    res = await execute_sandbox_test_run(req, runner=runner, tenant_session_factory=_fake_ctx)

    run_cmds = [c for c in ctrl.calls if len(c) >= 2 and c[1] == "run"]
    assert len(run_cmds) == 1
    assert _run_flag_value(run_cmds[0], "--network") == "none"
    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.cleanup_verified is True
    assert ctrl.live_containers == set()

    persisted = next(iter(store.values()))
    assert persisted.status == TestRunStatus.VERIFICATION_FAILED.value
    assert persisted.exit_code == 1
    assert len(results) == 1 and results[0].status in {"FAILED", "ERROR"}


# ---------------------------------------------------------------------------
# 2. Read-Only Rootfs Write Denial
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sandbox_enforces_readonly_rootfs_and_denies_writes() -> None:
    """Sandbox enforces `--read-only`, drops all caps, and persists VERIFICATION_FAILED on write."""
    ctrl = _DockerScriptController(
        runtimes={"runc": {}, "runsc": {}},
        run_returncode=1,
        run_stderr=b"OSError: [Errno 30] Read-only file system: '/etc/pwned'\n",
    )
    runner = EphemeralSandboxRunner(
        allow_docker_fallback=True,
        pull_policy=ImagePullPolicy.NEVER,
        subprocess_exec=ctrl,
    )

    store: dict[uuid.UUID, TestRun] = {}
    results: list[TestResult] = []

    @asynccontextmanager
    async def _fake_ctx(_tid: uuid.UUID):
        yield _FakeTestRunSession(store, results)

    req = SandboxExecutionRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        image=PINNED_TEST_IMAGE,
        command=["python", "-c", "open('/etc/pwned', 'w').write('x')"],
    )

    res = await execute_sandbox_test_run(req, runner=runner, tenant_session_factory=_fake_ctx)

    run_cmds = [c for c in ctrl.calls if len(c) >= 2 and c[1] == "run"]
    assert len(run_cmds) == 1
    cmd = run_cmds[0]
    assert "--read-only" in cmd
    assert _run_flag_value(cmd, "--cap-drop") == "ALL"
    assert "no-new-privileges:true" in cmd
    assert any(tok.startswith("/tmp:") and "noexec" in tok for tok in cmd)

    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.cleanup_verified is True
    assert ctrl.live_containers == set()
    persisted = next(iter(store.values()))
    assert persisted.status == TestRunStatus.VERIFICATION_FAILED.value


# ---------------------------------------------------------------------------
# 3. Rejection of Non-@sha256 Image References & Digest Mismatch
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "unpinned_image",
    [
        "python:latest",
        "python:3.12-slim",
        "ghcr.io/manta/sandbox-python:v1.0.0",
        "ghcr.io/manta/sandbox-python",
        "python:latest@sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "python@sha256:short",
        "python@sha512:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ],
)
async def test_non_sha256_image_references_rejected_before_execution(
    unpinned_image: str,
) -> None:
    """Non-@sha256 image references are rejected with UnpinnedImageError before docker calls."""
    with pytest.raises(UnpinnedImageError):
        parse_and_validate_pinned_image(unpinned_image)

    ctrl = _DockerScriptController(runtimes={"runc": {}, "runsc": {}})
    runner = EphemeralSandboxRunner(
        allow_docker_fallback=True,
        pull_policy=ImagePullPolicy.NEVER,
        subprocess_exec=ctrl,
    )
    req = SandboxExecutionRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        image=unpinned_image,
        command=["pytest"],
    )
    with pytest.raises(UnpinnedImageError):
        await runner.execute(req)
    assert ctrl.calls == []


@pytest.mark.asyncio
async def test_digest_mismatch_aborts_before_container_run_and_persists_failure() -> None:
    """If inspected image RepoDigest mismatches pinned @sha256, docker run is never invoked."""
    mismatched = (
        "ghcr.io/manta/sandbox-python@sha256:"
        "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
    )
    ctrl = _DockerScriptController(
        runtimes={"runc": {}, "runsc": {}},
        repo_digests=[mismatched],
    )
    runner = EphemeralSandboxRunner(
        allow_docker_fallback=True,
        pull_policy=ImagePullPolicy.NEVER,
        subprocess_exec=ctrl,
    )
    req = SandboxExecutionRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        image=PINNED_TEST_IMAGE,
        command=["pytest"],
    )

    with pytest.raises(SandboxDigestMismatchError):
        await runner.execute(req)

    assert not any(len(c) >= 2 and c[1] == "run" for c in ctrl.calls)


# ---------------------------------------------------------------------------
# 4. 120s Timeout Process Kill (SANDBOX_TIMEOUT), Zero Leaked Containers & State
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_120s_timeout_cap_sigkill_cleanup_and_verification_failed_persistence() -> None:
    """Verify 120s timeout bound, SIGKILL + rm -f cleanup (0 leaked containers), and DB state."""
    assert DEFAULT_SANDBOX_TIMEOUT_SECONDS == 120.0

    with pytest.raises(ValidationError):
        SandboxExecutionRequest(
            tenant_id=uuid.uuid4(),
            repository_id=uuid.uuid4(),
            image=PINNED_TEST_IMAGE,
            command=["python", "-c", "while True: pass"],
            timeout_seconds=120.1,
        )

    ctrl = _DockerScriptController(
        runtimes={"runc": {}, "runsc": {}},
        hang_run=True,
    )
    runner = EphemeralSandboxRunner(
        allow_docker_fallback=True,
        pull_policy=ImagePullPolicy.NEVER,
        subprocess_exec=ctrl,
    )

    store: dict[uuid.UUID, TestRun] = {}
    results: list[TestResult] = []

    @asynccontextmanager
    async def _fake_ctx(_tid: uuid.UUID):
        yield _FakeTestRunSession(store, results)

    req = SandboxExecutionRequest(
        tenant_id=uuid.uuid4(),
        repository_id=uuid.uuid4(),
        image=PINNED_TEST_IMAGE,
        command=["python", "-c", "while True: pass"],
        timeout_seconds=0.05,
    )

    res = await execute_sandbox_test_run(req, runner=runner, tenant_session_factory=_fake_ctx)

    assert res.status == TestRunStatus.VERIFICATION_FAILED
    assert res.failure_code == SandboxFailureCode.SANDBOX_TIMEOUT
    assert res.timed_out is True
    assert res.exit_code == 137
    assert res.cleanup_verified is True
    assert ctrl.live_containers == set()
    assert any(c[1] == "kill" and "--signal=SIGKILL" in c for c in ctrl.calls)
    assert any(c[1] == "rm" and "-f" in c for c in ctrl.calls)

    persisted: Any = next(iter(store.values()))
    assert persisted.status == TestRunStatus.VERIFICATION_FAILED.value
    assert persisted.failure_code == SandboxFailureCode.SANDBOX_TIMEOUT.value
    assert persisted.exit_code == 137
    assert len(results) == 1 and results[0].status == "ERROR"
