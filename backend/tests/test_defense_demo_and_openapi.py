"""TASK-423-1: Automated 11-step defense demo runner, OpenAPI 3.1 export & runbook checks."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import subprocess
import sys
from typing import Any
from unittest import mock
import warnings

import httpx
import pytest

from scripts.defense_demo import (
    DefenseDemoConfig,
    extract_base_domain,
    render_markdown_report,
    run_defense_demo,
)
from scripts.export_openapi import (
    DEFAULT_OUTPUT_PATH,
    REQUIRED_OPENAPI_PATHS,
    generate_openapi_schema,
)
from scripts.verify_prod_e2e import check_wss_upgrade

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


def _make_mock_async_client(handler: Any) -> Any:
    transport = httpx.MockTransport(handler)
    real_async_client = httpx.AsyncClient

    def _factory(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = transport
        return real_async_client(*args, **kwargs)

    return _factory


def _sample_failed_verification_run(
    run_id: str = "55555555-5555-5555-5555-555555555555",
    *,
    verdict: str = "VERIFICATION_FAILED",
    tier4_passed: bool = False,
) -> dict[str, Any]:
    return {
        "id": run_id,
        "tenant_id": "11111111-1111-1111-1111-111111111111",
        "repository_id": "66666666-6666-6666-6666-666666666666",
        "project_id": "33333333-3333-3333-3333-333333333333",
        "suggestion_id": "77777777-7777-7777-7777-777777777777",
        "kind": "unit",
        "run_index": 1,
        "status": verdict,
        "verdict": verdict,
        "commit_sha": "deadbeef1234567890abcdef1234567890abcdef",
        "duration_ms": 1450,
        "sandbox_runtime": "runsc",
        "failure_code": "MUTATION_SCORE_BELOW_BASELINE" if not tier4_passed else None,
        "evidence_report": {
            "schema_version": "1.0",
            "run_id": run_id,
            "tenant_id": "11111111-1111-1111-1111-111111111111",
            "repository_id": "66666666-6666-6666-6666-666666666666",
            "project_id": "33333333-3333-3333-3333-333333333333",
            "verdict": verdict,
            "failed_stage": "tier_4_mutation" if not tier4_passed else None,
            "failure_code": "MUTATION_SCORE_BELOW_BASELINE" if not tier4_passed else None,
            "stage0": {"status": "PASSED", "passed": True, "duration_ms": 120},
            "tiers": {
                "tier_1": {"tier": "tier_1", "status": "PASSED", "executed": 4, "passed": 4},
                "tier_2": {"tier": "tier_2", "status": "PASSED", "executed": 2, "passed": 2},
            },
            "tier_4_mutation": {
                "status": "FAILED" if not tier4_passed else "PASSED",
                "passed": tier4_passed,
                "mutation_score": 0.5 if not tier4_passed else 0.95,
                "baseline_mutation_score": 0.85,
                "total_mutants": 4,
                "killed_mutants": 2 if not tier4_passed else 4,
                "survived_mutants": 2 if not tier4_passed else 0,
            },
        },
    }


@pytest.mark.asyncio
async def test_live_steps_4_to_7_fail_when_no_verification_runs_exist() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/verification/runs":
            return httpx.Response(200, json={"items": [], "total": 0})
        return httpx.Response(404, json={"detail": "unexpected"})

    cfg = DefenseDemoConfig(
        mode="live",
        admin_token="demo-admin-token",
        selected_steps=frozenset({4, 5, 6, 7}),
    )
    with mock.patch(
        "scripts.defense_demo.httpx.AsyncClient", side_effect=_make_mock_async_client(handler)
    ):
        report = await run_defense_demo(cfg)

    assert report.passed is False
    assert [s.status for s in report.steps] == ["FAIL", "FAIL", "FAIL", "FAIL"]


@pytest.mark.asyncio
async def test_live_steps_4_to_7_skip_without_admin_token() -> None:
    cfg = DefenseDemoConfig(
        mode="live",
        admin_token=None,
        selected_steps=frozenset({4, 5, 6, 7}),
    )
    report = await run_defense_demo(cfg)
    assert [s.status for s in report.steps] == ["SKIP", "SKIP", "SKIP", "SKIP"]


@pytest.mark.asyncio
async def test_live_steps_4_to_7_trigger_and_verify_evidence_report() -> None:
    suggestion_id = "77777777-7777-7777-7777-777777777777"
    sample_run = _sample_failed_verification_run()
    calls: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, request.url.path))
        if (
            request.method == "POST"
            and request.url.path == f"/api/v1/verification/suggestions/{suggestion_id}/verify"
        ):
            return httpx.Response(200, json=sample_run)
        if request.url.path.endswith("/dashboard-state"):
            return httpx.Response(200, json={"last_seq": "1733227200001-2"})
        if "api.github.com" in str(request.url):
            return httpx.Response(200, json=[{"context": "manta/verification", "state": "failure"}])
        return httpx.Response(404, json={"detail": "not found"})

    cfg = DefenseDemoConfig(
        mode="live",
        admin_token="demo-admin-token",
        suggestion_id=suggestion_id,
        github_repo="acme/manta-demo",
        github_token="ghp_test",
        selected_steps=frozenset({4, 5, 6, 7}),
    )
    with mock.patch(
        "scripts.defense_demo.httpx.AsyncClient", side_effect=_make_mock_async_client(handler)
    ):
        report = await run_defense_demo(cfg)

    assert report.passed is True
    assert [s.status for s in report.steps] == ["PASS", "PASS", "PASS", "PASS"]
    assert ("POST", f"/api/v1/verification/suggestions/{suggestion_id}/verify") in calls
    step4, step5, step6, step7 = report.steps
    assert step4.details["triggered"] is True
    assert step5.details["stage0_passed"] is True
    assert step6.details["verdict"] == "VERIFICATION_FAILED"
    assert step6.details["tier_4_mutation"]["passed"] is False
    assert step7.details["dashboard_last_seq"] == "1733227200001-2"
    assert step7.details["github_commit_status"] == {
        "context": "manta/verification",
        "state": "failure",
    }

    # Step 6 must FAIL when verdict is not VERIFICATION_FAILED or tier_4_mutation passes
    passing_run = _sample_failed_verification_run(
        verdict="VERIFIED_AGAINST_DEFINED_CHECKS", tier4_passed=True
    )

    def passing_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/verification/runs":
            return httpx.Response(200, json={"items": [passing_run], "total": 1})
        if request.url.path == f"/api/v1/verification/runs/{passing_run['id']}":
            return httpx.Response(200, json=passing_run)
        return httpx.Response(404)

    cfg_fail = DefenseDemoConfig(
        mode="live",
        admin_token="demo-admin-token",
        selected_steps=frozenset({6}),
    )
    with mock.patch(
        "scripts.defense_demo.httpx.AsyncClient",
        side_effect=_make_mock_async_client(passing_handler),
    ):
        fail_report = await run_defense_demo(cfg_fail)
    assert fail_report.steps[0].status == "FAIL"


@pytest.mark.asyncio
async def test_live_step_9_skips_without_admin_token() -> None:
    cfg = DefenseDemoConfig(
        mode="live",
        admin_token=None,
        selected_steps=frozenset({9}),
    )
    report = await run_defense_demo(cfg)
    assert len(report.steps) == 1
    assert report.steps[0].status == "SKIP"


def test_check_wss_upgrade_require_auth_fails_without_token() -> None:
    ok, code, msg = check_wss_upgrade(
        "api.manta.mantasolutions.me",
        "/api/v1/ws/tenants/11111111-1111-1111-1111-111111111111/stream",
        bearer_token=None,
        require_auth=True,
    )
    assert ok is False
    assert code is None
    assert "Missing bearer token" in msg


@pytest.mark.asyncio
async def test_live_step_9_verifies_authenticated_replay_and_replay_gap() -> None:
    class FakeWebSocket:
        def __init__(self, *, emit_replay_gap: bool = True) -> None:
            self.emit_replay_gap = emit_replay_gap
            self.sent: list[str] = []
            self._queue: asyncio.Queue[str] = asyncio.Queue()
            self._queue.put_nowait(
                json.dumps({"type": "event", "seq": "1733227200000-2", "event_type": "x"})
            )
            self._queue.put_nowait(
                json.dumps({"type": "event", "seq": "1733227200000-3", "event_type": "x"})
            )

        async def recv(self) -> str:
            return await self._queue.get()

        async def send(self, payload: str) -> None:
            self.sent.append(payload)
            msg = json.loads(payload)
            if msg.get("type") == "ping":
                await self._queue.put(json.dumps({"type": "pong"}))
            elif msg.get("type") == "resume":
                if self.emit_replay_gap:
                    await self._queue.put(
                        json.dumps(
                            {
                                "type": "REPLAY_GAP",
                                "code": "REPLAY_GAP",
                                "reason": "sequence_evicted",
                                "latest_seq": "1733227200005-1",
                                "action": "RESYNC_DASHBOARD_STATE",
                            }
                        )
                    )
                else:
                    await self._queue.put(json.dumps({"type": "pong"}))

    def _ws_factory(emit_gap: bool) -> Any:
        @asynccontextmanager
        async def _connect(
            _url: str, *, headers: dict[str, str], open_timeout: float = 10.0
        ) -> Any:
            assert headers.get("Authorization") == "Bearer demo-admin-token"
            yield FakeWebSocket(emit_replay_gap=emit_gap)

        return _connect

    def http_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/dashboard-state"):
            return httpx.Response(200, json={"last_seq": "1733227200000-1"})
        return httpx.Response(404)

    cfg = DefenseDemoConfig(
        mode="live",
        admin_token="demo-admin-token",
        selected_steps=frozenset({9}),
    )
    with (
        mock.patch("scripts.defense_demo._ws_connect", side_effect=_ws_factory(True)),
        mock.patch(
            "scripts.defense_demo.httpx.AsyncClient",
            side_effect=_make_mock_async_client(http_handler),
        ),
    ):
        report = await run_defense_demo(cfg)

    assert report.passed is True
    step9 = report.steps[0]
    assert step9.status == "PASS"
    assert step9.details["replayed_event_count"] == 2
    assert step9.details["replayed_seqs_monotonic"] is True
    assert step9.details["pong_received"] is True
    assert step9.details["replay_gap_reason"] == "sequence_evicted"
    assert step9.details["resynced_last_seq"] == "1733227200000-1"

    # Negative: missing REPLAY_GAP frame fails Step 9
    with (
        mock.patch("scripts.defense_demo._ws_connect", side_effect=_ws_factory(False)),
        mock.patch(
            "scripts.defense_demo.httpx.AsyncClient",
            side_effect=_make_mock_async_client(http_handler),
        ),
    ):
        fail_report = await run_defense_demo(cfg)
    assert fail_report.steps[0].status == "FAIL"


@pytest.mark.asyncio
async def test_live_step_10_refuses_local_docker_kill_for_remote_api() -> None:
    cfg = DefenseDemoConfig(
        mode="live",
        api_url="https://api.manta.mantasolutions.me",
        ssh_target=None,
        allow_destructive=True,
        selected_steps=frozenset({10}),
    )
    with mock.patch("scripts.defense_demo.subprocess.run") as mock_run:
        report = await run_defense_demo(cfg)
    mock_run.assert_not_called()
    assert report.steps[0].status == "FAIL"
    assert "MANTA_DEMO_SSH_TARGET" in (report.steps[0].error or "")


@pytest.mark.asyncio
async def test_live_step_10_executes_ssh_sigkill_and_verifies_recovery() -> None:
    commands_seen: list[list[str]] = []
    inspect_calls = {"count": 0}

    def fake_subprocess_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        commands_seen.append(cmd)
        remote_cmd = cmd[-1]
        if "docker inspect" in remote_cmd:
            inspect_calls["count"] += 1
            if inspect_calls["count"] == 1:
                stdout = "2026-12-15T10:00:00Z|0|true|running|healthy\n"
            else:
                stdout = "2026-12-15T10:05:00Z|1|true|running|healthy\n"
            return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")
        if "docker kill" in remote_cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout="manta_worker\n", stderr="")
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="unexpected")

    def http_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/health":
            return httpx.Response(200, json={"status": "ok"})
        if request.url.path.endswith("/dashboard-state"):
            return httpx.Response(200, json={"last_seq": "1733227200001-2"})
        return httpx.Response(404)

    cfg = DefenseDemoConfig(
        mode="live",
        api_url="https://api.manta.mantasolutions.me",
        ssh_target="azureuser@135.225.60.233",
        admin_token="demo-admin-token",
        allow_destructive=True,
        worker_recovery_timeout_seconds=2.0,
        selected_steps=frozenset({10}),
    )
    with (
        mock.patch("scripts.defense_demo.subprocess.run", side_effect=fake_subprocess_run),
        mock.patch(
            "scripts.defense_demo.httpx.AsyncClient",
            side_effect=_make_mock_async_client(http_handler),
        ),
    ):
        report = await run_defense_demo(cfg)

    assert report.passed is True
    step10 = report.steps[0]
    assert step10.status == "PASS"
    assert step10.details["execution_mode"] == "ssh"
    assert step10.details["post_restart_count"] == 1
    assert any(
        cmd[0] == "ssh"
        and "azureuser@135.225.60.233" in cmd
        and "docker kill -s SIGKILL manta_worker" in cmd[-1]
        for cmd in commands_seen
    )

    # Timeout failure if container stays stopped after SIGKILL
    timeout_calls = {"count": 0}

    def stalled_subprocess_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        remote_cmd = cmd[-1]
        if "docker inspect" in remote_cmd:
            timeout_calls["count"] += 1
            if timeout_calls["count"] == 1:
                stdout = "2026-12-15T10:00:00Z|0|true|running|healthy\n"
            else:
                stdout = "2026-12-15T10:00:00Z|0|false|exited|unhealthy\n"
            return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")
        return subprocess.CompletedProcess(cmd, 0, stdout="manta_worker\n", stderr="")

    cfg_timeout = DefenseDemoConfig(
        mode="live",
        api_url="https://api.manta.mantasolutions.me",
        ssh_target="azureuser@135.225.60.233",
        allow_destructive=True,
        worker_recovery_timeout_seconds=0.2,
        selected_steps=frozenset({10}),
    )
    with mock.patch("scripts.defense_demo.subprocess.run", side_effect=stalled_subprocess_run):
        timeout_report = await run_defense_demo(cfg_timeout)
    assert timeout_report.steps[0].status == "FAIL"


@pytest.mark.asyncio
async def test_extract_base_domain_handles_manta_and_non_manta_urls() -> None:
    assert extract_base_domain("https://manta.mantasolutions.me") == "mantasolutions.me"
    assert extract_base_domain("https://staging.example.com") == "staging.example.com"
    assert extract_base_domain("https://staging.example.com:8443/app/") == "staging.example.com"
    assert extract_base_domain("http://manta.staging.local:3000") == "staging.local"

    seen_domains: list[str] = []

    def fake_live_verification(domain: str, **_kwargs: Any) -> dict[str, Any]:
        seen_domains.append(domain)
        return {"passed": True, "domain": domain}

    cfg = DefenseDemoConfig(
        mode="live",
        api_url="https://api.staging.example.com",
        web_url="https://staging.example.com",
        selected_steps=frozenset({1}),
    )
    with mock.patch(
        "scripts.verify_prod_e2e.run_live_verification", side_effect=fake_live_verification
    ):
        report = await run_defense_demo(cfg)

    assert report.passed is True
    assert seen_domains == ["staging.example.com"]


@pytest.mark.asyncio
async def test_simulation_step8_emits_no_http_422_deprecation_warning() -> None:
    cfg = DefenseDemoConfig(mode="simulation", selected_steps=frozenset({8}))
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", DeprecationWarning)
        report = await run_defense_demo(cfg)

    assert report.passed is True
    assert report.steps[0].status == "PASS"
    matching = [str(w.message) for w in caught if "HTTP_422_UNPROCESSABLE_ENTITY" in str(w.message)]
    assert matching == []
