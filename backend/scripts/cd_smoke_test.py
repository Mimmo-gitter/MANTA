"""Post-deploy `/health` and core API deterministic smoke verification.

Can run in two modes:
- `asgi` (default): Executes against the in-process FastAPI ASGI `app` for
  deterministic CI verification with zero external infrastructure dependencies.
- `http`: Executes against a live deployed `--base-url` (e.g.
  `https://api.manta.mantasolutions.me`) during CD post-deploy verification.
"""

from __future__ import annotations

import argparse
import asyncio
from dataclasses import dataclass
import json
from pathlib import Path
import sys
from typing import Any
from urllib.parse import urlparse

from httpx import ASGITransport, AsyncClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

CORE_OPENAPI_PATHS = (
    "/health",
    "/api/v1/auth/me",
    "/api/v1/dora/portfolio",
    "/api/v1/integrations",
)

PROTECTED_SMOKE_ENDPOINTS = (
    ("GET", "/api/v1/auth/me"),
    ("GET", "/api/v1/dora/portfolio"),
    ("GET", "/api/v1/integrations"),
    ("GET", "/api/v1/adrs"),
)


@dataclass(frozen=True)
class SmokeCheckItem:
    """Result of a single post-deploy smoke assertion."""

    name: str
    passed: bool
    status_code: int | None
    detail: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "passed": self.passed,
            "status_code": self.status_code,
            "detail": self.detail,
        }


@dataclass(frozen=True)
class SmokeReport:
    """Aggregated post-deploy smoke check report."""

    passed: bool
    checks: tuple[SmokeCheckItem, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "passed": self.passed,
            "total": len(self.checks),
            "passed_count": sum(1 for c in self.checks if c.passed),
            "checks": [c.to_dict() for c in self.checks],
        }


async def run_smoke_checks_async(
    *,
    app: Any | None = None,
    base_url: str | None = None,
    timeout_seconds: float = 10.0,
) -> SmokeReport:
    """Run deterministic `/health`, `/metrics`, `/openapi.json`, and core API smoke checks."""
    if base_url:
        host = (urlparse(base_url).hostname or "").lower()
        is_loopback = host in {"127.0.0.1", "localhost", "::1"}
        client_ctx = AsyncClient(
            base_url=base_url.rstrip("/"),
            timeout=timeout_seconds,
            trust_env=not is_loopback,
        )
    else:
        if app is None:
            from app.main import app as manta_app

            app = manta_app
        client_ctx = AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://cd-smoke.local",
            timeout=timeout_seconds,
        )

    checks: list[SmokeCheckItem] = []

    async with client_ctx as client:
        # 1. /health readiness probe
        try:
            resp = await client.get("/health")
            ok = resp.status_code == 200 and resp.json() == {"status": "ok"}
            checks.append(
                SmokeCheckItem(
                    name="GET /health",
                    passed=ok,
                    status_code=resp.status_code,
                    detail=resp.text[:200],
                )
            )
        except Exception as exc:
            checks.append(
                SmokeCheckItem(
                    name="GET /health",
                    passed=False,
                    status_code=None,
                    detail=str(exc),
                )
            )

        # 2. /metrics Prometheus exposition endpoint
        try:
            resp = await client.get("/metrics")
            ok = resp.status_code == 200 and len(resp.text.strip()) > 0
            checks.append(
                SmokeCheckItem(
                    name="GET /metrics",
                    passed=ok,
                    status_code=resp.status_code,
                    detail="Prometheus metrics available" if ok else resp.text[:200],
                )
            )
        except Exception as exc:
            checks.append(
                SmokeCheckItem(
                    name="GET /metrics",
                    passed=False,
                    status_code=None,
                    detail=str(exc),
                )
            )

        # 3. /openapi.json core API schema contract
        try:
            resp = await client.get("/openapi.json")
            schema = resp.json() if resp.status_code == 200 else {}
            paths = schema.get("paths", {})
            missing = [p for p in CORE_OPENAPI_PATHS if p not in paths]
            ok = resp.status_code == 200 and bool(schema.get("openapi")) and not missing
            detail = (
                f"Verified {len(CORE_OPENAPI_PATHS)} core OpenAPI paths"
                if ok
                else f"Missing paths: {missing}"
            )
            checks.append(
                SmokeCheckItem(
                    name="GET /openapi.json",
                    passed=ok,
                    status_code=resp.status_code,
                    detail=detail,
                )
            )
        except Exception as exc:
            checks.append(
                SmokeCheckItem(
                    name="GET /openapi.json",
                    passed=False,
                    status_code=None,
                    detail=str(exc),
                )
            )

        # 4. Core protected API endpoints enforce auth (401, never 404/500)
        for method, path in PROTECTED_SMOKE_ENDPOINTS:
            try:
                resp = await client.request(method, path)
                ok = resp.status_code == 401
                checks.append(
                    SmokeCheckItem(
                        name=f"{method} {path} (auth gate)",
                        passed=ok,
                        status_code=resp.status_code,
                        detail="401 Unauthorized enforced"
                        if ok
                        else f"Unexpected {resp.status_code}",
                    )
                )
            except Exception as exc:
                checks.append(
                    SmokeCheckItem(
                        name=f"{method} {path} (auth gate)",
                        passed=False,
                        status_code=None,
                        detail=str(exc),
                    )
                )

    return SmokeReport(
        passed=all(item.passed for item in checks),
        checks=tuple(checks),
    )


def run_smoke_checks(
    *,
    app: Any | None = None,
    base_url: str | None = None,
    timeout_seconds: float = 10.0,
) -> SmokeReport:
    """Synchronous wrapper around `run_smoke_checks_async`."""
    return asyncio.run(
        run_smoke_checks_async(
            app=app,
            base_url=base_url,
            timeout_seconds=timeout_seconds,
        )
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run post-deploy /health and core API smoke checks."
    )
    parser.add_argument(
        "--mode",
        choices=("asgi", "http"),
        default="asgi",
        help="Use in-process ASGI app ('asgi') or live HTTP URL ('http').",
    )
    parser.add_argument(
        "--base-url",
        default=None,
        help="Target API base URL when --mode http is selected.",
    )
    parser.add_argument("--timeout", type=float, default=10.0)
    parser.add_argument("--json", action="store_true", dest="as_json")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    if args.mode == "http" and not args.base_url:
        parser.error("--base-url is required when --mode http is used.")

    report = run_smoke_checks(
        base_url=args.base_url if args.mode == "http" else None,
        timeout_seconds=args.timeout,
    )

    if args.as_json:
        print(json.dumps(report.to_dict(), indent=2))
    else:
        status = "PASSED" if report.passed else "FAILED"
        print(
            f"Post-Deploy Smoke {status}: "
            f"{sum(1 for c in report.checks if c.passed)}/{len(report.checks)} checks passed."
        )
        for item in report.checks:
            mark = "OK" if item.passed else "FAIL"
            print(f"  [{mark}] {item.name} -> {item.status_code} ({item.detail})")

    return 0 if report.passed else 1


if __name__ == "__main__":
    sys.exit(main())
