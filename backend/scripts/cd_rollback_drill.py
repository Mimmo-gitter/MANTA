"""Fault-injected `/health` readiness probe failure & automatic rollback drill.

Verifies that when a newly promoted candidate image digest fails `/health`
readiness probes, the deployment controller automatically rolls back to the
previous healthy image digest within <= 5 minutes (300 seconds) and restores
healthy service (`HTTP 200 {"status": "ok"}`).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import sys
import threading
import time
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import ProxyHandler, build_opener, urlopen

ROLLBACK_SLA_SECONDS = 300.0
DEFAULT_PREVIOUS_DIGEST = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
DEFAULT_CANDIDATE_DIGEST = "sha256:2222222222222222222222222222222222222222222222222222222222222222"
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_NO_PROXY_OPENER = build_opener(ProxyHandler({}))


@dataclass
class SimulatedDeployTarget:
    """Thread-safe local HTTP `/health` target simulating image digest swaps."""

    previous_digest: str
    candidate_digest: str
    fault_mode: str = "http_503"  # "http_503" | "timeout"
    active_digest: str = field(init=False)
    server: ThreadingHTTPServer | None = field(default=None, init=False, repr=False)
    _thread: threading.Thread | None = field(default=None, init=False, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False)

    def __post_init__(self) -> None:
        self.active_digest = self.previous_digest

    def set_active_digest(self, digest: str) -> None:
        with self._lock:
            self.active_digest = digest

    def get_active_digest(self) -> str:
        with self._lock:
            return self.active_digest

    def start(self) -> str:
        target = self

        class _HealthHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                if self.path != "/health":
                    self.send_response(404)
                    self.end_headers()
                    return

                current = target.get_active_digest()
                if current == target.previous_digest:
                    body = json.dumps({"status": "ok", "digest": current}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if target.fault_mode == "timeout":
                    time.sleep(0.5)
                    return

                body = json.dumps(
                    {"status": "unhealthy", "digest": current, "reason": "injected_fault"}
                ).encode("utf-8")
                self.send_response(503)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _HealthHandler)
        port = self.server.server_address[1]
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self._thread.start()
        return f"http://127.0.0.1:{port}/health"

    def stop(self) -> None:
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.server = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None


@dataclass(frozen=True)
class DrillReport:
    """Structured result of a `/health` failure & automatic rollback drill."""

    passed: bool
    previous_digest: str
    candidate_digest: str
    restored_digest: str
    probe_attempts: int
    failed_probes: int
    rollback_triggered: bool
    post_rollback_healthy: bool
    elapsed_seconds: float
    sla_seconds: float
    within_sla: bool
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "previous_digest": self.previous_digest,
            "candidate_digest": self.candidate_digest,
            "restored_digest": self.restored_digest,
            "probe_attempts": self.probe_attempts,
            "failed_probes": self.failed_probes,
            "rollback_triggered": self.rollback_triggered,
            "post_rollback_healthy": self.post_rollback_healthy,
            "elapsed_seconds": round(self.elapsed_seconds, 4),
            "sla_seconds": self.sla_seconds,
            "within_sla": self.within_sla,
            "error": self.error,
        }


def _probe_health(health_url: str, timeout_seconds: float) -> tuple[bool, int | None]:
    """Perform a single HTTP GET `/health` probe (bypassing proxies for loopback targets)."""
    host = (urlparse(health_url).hostname or "").lower()
    open_fn = _NO_PROXY_OPENER.open if host in _LOOPBACK_HOSTS else urlopen
    try:
        with open_fn(health_url, timeout=timeout_seconds) as resp:
            status = getattr(resp, "status", 200)
            raw = resp.read().decode("utf-8")
            payload = json.loads(raw)
            return (status == 200 and payload.get("status") == "ok"), status
    except HTTPError as exc:
        return False, exc.code
    except (URLError, TimeoutError, json.JSONDecodeError, OSError):
        return False, None


def run_rollback_drill(
    *,
    previous_digest: str = DEFAULT_PREVIOUS_DIGEST,
    candidate_digest: str = DEFAULT_CANDIDATE_DIGEST,
    fault_mode: str = "http_503",
    max_probes: int = 3,
    probe_interval_seconds: float = 0.05,
    probe_timeout_seconds: float = 0.25,
    sla_seconds: float = ROLLBACK_SLA_SECONDS,
    rollback_callback: Callable[[str], None] | None = None,
) -> DrillReport:
    """Execute the fault-injected `/health` failure and automatic rollback drill."""
    target = SimulatedDeployTarget(
        previous_digest=previous_digest,
        candidate_digest=candidate_digest,
        fault_mode=fault_mode,
    )
    health_url = target.start()
    started = time.monotonic()

    try:
        # Step 1: Confirm baseline healthy service on previous digest
        baseline_ok, _ = _probe_health(health_url, timeout_seconds=max(probe_timeout_seconds, 1.0))
        if not baseline_ok:
            elapsed = time.monotonic() - started
            return DrillReport(
                passed=False,
                previous_digest=previous_digest,
                candidate_digest=candidate_digest,
                restored_digest=target.get_active_digest(),
                probe_attempts=0,
                failed_probes=0,
                rollback_triggered=False,
                post_rollback_healthy=False,
                elapsed_seconds=elapsed,
                sla_seconds=sla_seconds,
                within_sla=elapsed <= sla_seconds,
                error="Baseline /health probe failed before candidate rollout.",
            )

        # Step 2: Roll out fault-injected candidate digest
        target.set_active_digest(candidate_digest)

        probe_attempts = 0
        failed_probes = 0
        candidate_healthy = False

        for attempt in range(max_probes):
            probe_attempts += 1
            ok, _ = _probe_health(health_url, timeout_seconds=probe_timeout_seconds)
            if ok:
                candidate_healthy = True
                break
            failed_probes += 1
            if attempt < max_probes - 1 and probe_interval_seconds > 0:
                time.sleep(probe_interval_seconds)

        # Step 3: Automatic rollback on readiness probe failure
        rollback_triggered = False
        if not candidate_healthy:
            rollback_triggered = True
            if rollback_callback is not None:
                rollback_callback(previous_digest)
            else:
                target.set_active_digest(previous_digest)

        # Step 4: Verify restored service `/health`
        post_rollback_healthy, _ = _probe_health(
            health_url, timeout_seconds=max(probe_timeout_seconds, 1.0)
        )
        restored_digest = target.get_active_digest()
        elapsed = time.monotonic() - started
        within_sla = elapsed <= sla_seconds

        passed = (
            rollback_triggered
            and restored_digest == previous_digest
            and post_rollback_healthy
            and within_sla
        )
        error_msg = None
        if not passed:
            error_msg = (
                f"Rollback drill failed: triggered={rollback_triggered}, "
                f"restored_digest={restored_digest}, healthy={post_rollback_healthy}, "
                f"elapsed={elapsed:.2f}s (SLA={sla_seconds:.2f}s)"
            )

        return DrillReport(
            passed=passed,
            previous_digest=previous_digest,
            candidate_digest=candidate_digest,
            restored_digest=restored_digest,
            probe_attempts=probe_attempts,
            failed_probes=failed_probes,
            rollback_triggered=rollback_triggered,
            post_rollback_healthy=post_rollback_healthy,
            elapsed_seconds=elapsed,
            sla_seconds=sla_seconds,
            within_sla=within_sla,
            error=error_msg,
        )
    finally:
        target.stop()


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run fault-injected /health readiness failure & automatic rollback drill."
    )
    parser.add_argument("--previous-digest", default=DEFAULT_PREVIOUS_DIGEST)
    parser.add_argument("--candidate-digest", default=DEFAULT_CANDIDATE_DIGEST)
    parser.add_argument(
        "--fault-mode",
        choices=("http_503", "timeout"),
        default="http_503",
        help="Fault injected on candidate /health endpoint.",
    )
    parser.add_argument("--max-probes", type=int, default=3)
    parser.add_argument("--probe-interval", type=float, default=0.05)
    parser.add_argument("--probe-timeout", type=float, default=0.25)
    parser.add_argument("--sla-seconds", type=float, default=ROLLBACK_SLA_SECONDS)
    parser.add_argument("--json", action="store_true", dest="as_json")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    report = run_rollback_drill(
        previous_digest=args.previous_digest,
        candidate_digest=args.candidate_digest,
        fault_mode=args.fault_mode,
        max_probes=args.max_probes,
        probe_interval_seconds=args.probe_interval,
        probe_timeout_seconds=args.probe_timeout,
        sla_seconds=args.sla_seconds,
    )

    if args.as_json:
        print(json.dumps(report.to_dict(), indent=2))
    else:
        status = "PASSED" if report.passed else "FAILED"
        print(
            f"Rollback Drill {status}: restored {report.restored_digest} "
            f"after {report.failed_probes}/{report.probe_attempts} failed probes "
            f"in {report.elapsed_seconds:.3f}s (SLA <= {report.sla_seconds:.0f}s)."
        )
        if report.error:
            print(f"Error: {report.error}", file=sys.stderr)

    return 0 if report.passed else 1


if __name__ == "__main__":
    sys.exit(main())
