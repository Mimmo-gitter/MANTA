"""Live production HTTPS, TLS certificate, WSS upgrade, and firewall verification.

Verifies TASK-301-7 (SCRUM-593) acceptance criteria against a deployed domain:
1. Valid TLS certificates (e.g. Let's Encrypt) on `manta.<domain>`,
   `api.manta.<domain>`, and `auth.manta.<domain>`.
2. Public HTTPS reachability (`/health`, `/env.js` without `localhost`,
   Keycloak `.well-known/openid-configuration`).
3. WebSocket TLS upgrade handshake on
   `wss://api.manta.<domain>/api/v1/ws/tenants/{tenant_id}/stream`.
4. External port scan confirming public ports (22, 80, 443) and verifying
   internal ports (5432, 6432, 6379, 8000, 8080, 9101, 1025, 8025, 16686,
   4317, 4318) are unreachable externally.
"""

from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass
import json
import os
import socket
import ssl
import sys
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

INTERNAL_CLOSED_PORTS: tuple[int, ...] = (
    5432,  # PostgreSQL
    6432,  # PgBouncer
    6379,  # Valkey / Redis
    8000,  # Uvicorn (FastAPI)
    8080,  # Keycloak HTTP
    9101,  # Worker Prometheus metrics
    1025,  # Mailpit SMTP
    8025,  # Mailpit UI
    16686,  # Jaeger UI
    4317,  # OTLP gRPC
    4318,  # OTLP HTTP
)

EXPECTED_OPEN_PORTS: tuple[int, ...] = (22, 80, 443)


@dataclass(frozen=True)
class TLSCheckResult:
    host: str
    ip: str | None
    valid: bool
    issuer: str
    not_after: str
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "host": self.host,
            "ip": self.ip,
            "valid": self.valid,
            "issuer": self.issuer,
            "not_after": self.not_after,
            "error": self.error,
        }


@dataclass(frozen=True)
class PortScanResult:
    ip: str
    open_ports: tuple[int, ...]
    closed_internal_ports: tuple[int, ...]
    exposed_internal_ports: tuple[int, ...]
    passed: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "ip": self.ip,
            "open_ports": list(self.open_ports),
            "closed_internal_ports": list(self.closed_internal_ports),
            "exposed_internal_ports": list(self.exposed_internal_ports),
            "passed": self.passed,
        }


def check_tls_certificate(host: str, port: int = 443, timeout: float = 5.0) -> TLSCheckResult:
    """Validate TLS handshake and extract certificate issuer/expiry for `host`."""
    try:
        ip = socket.gethostbyname(host)
        ctx = ssl.create_default_context()
        with socket.create_connection((host, port), timeout=timeout) as raw_sock:
            with ctx.wrap_socket(raw_sock, server_hostname=host) as tls_sock:
                cert = tls_sock.getpeercert() or {}
        issuer_parts = dict(item[0] for item in cert.get("issuer", ()))
        issuer = str(
            issuer_parts.get("organizationName") or issuer_parts.get("commonName") or "unknown"
        )
        not_after = str(cert.get("notAfter", ""))
        return TLSCheckResult(
            host=host,
            ip=ip,
            valid=True,
            issuer=issuer,
            not_after=not_after,
        )
    except Exception as exc:
        return TLSCheckResult(
            host=host,
            ip=None,
            valid=False,
            issuer="",
            not_after="",
            error=str(exc),
        )


def check_tcp_port(ip: str, port: int, timeout: float = 1.5) -> bool:
    """Return True if TCP connection to `(ip, port)` succeeds."""
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except OSError:
        return False


def scan_firewall_ports(
    ip: str,
    *,
    expected_open: tuple[int, ...] = EXPECTED_OPEN_PORTS,
    internal_ports: tuple[int, ...] = INTERNAL_CLOSED_PORTS,
    timeout: float = 1.5,
) -> PortScanResult:
    """Verify public ports respond and all internal service ports are closed."""
    open_ports = tuple(p for p in expected_open if check_tcp_port(ip, p, timeout=timeout))
    exposed = tuple(p for p in internal_ports if check_tcp_port(ip, p, timeout=timeout))
    closed = tuple(p for p in internal_ports if p not in exposed)
    passed = (80 in open_ports and 443 in open_ports) and len(exposed) == 0
    return PortScanResult(
        ip=ip,
        open_ports=open_ports,
        closed_internal_ports=closed,
        exposed_internal_ports=exposed,
        passed=passed,
    )


def check_https_endpoint(url: str, timeout: float = 10.0) -> tuple[bool, int | None, str]:
    """Perform an HTTPS GET and return `(ok, status_code, body_snippet)`."""
    req = Request(url, method="GET", headers={"Accept": "application/json, text/javascript, */*"})
    try:
        with urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            body = resp.read().decode("utf-8", errors="replace")
            return (200 <= status < 300), status, body[:500]
    except HTTPError as exc:
        return False, exc.code, str(exc)
    except URLError as exc:
        return False, None, str(exc)


def check_wss_upgrade(
    host: str,
    path: str,
    *,
    bearer_token: str | None = None,
    require_auth: bool = False,
    port: int = 443,
    timeout: float = 5.0,
) -> tuple[bool, int | None, str]:
    """Perform a raw TLS WebSocket HTTP/1.1 Upgrade handshake and return status."""
    if require_auth and not bearer_token:
        return False, None, "Missing bearer token for authenticated WSS check"
    ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
    headers = [
        f"GET {path} HTTP/1.1",
        f"Host: {host}",
        "Upgrade: websocket",
        "Connection: Upgrade",
        f"Sec-WebSocket-Key: {ws_key}",
        "Sec-WebSocket-Version: 13",
    ]
    if bearer_token:
        headers.append(f"Authorization: Bearer {bearer_token}")
    request_bytes = ("\r\n".join(headers) + "\r\n\r\n").encode("ascii")

    ctx = ssl.create_default_context()
    try:
        with socket.create_connection((host, port), timeout=timeout) as raw_sock:
            with ctx.wrap_socket(raw_sock, server_hostname=host) as tls_sock:
                tls_sock.sendall(request_bytes)
                response = tls_sock.recv(1024).decode("utf-8", errors="replace")
        status_line = response.splitlines()[0] if response else ""
        parts = status_line.split()
        status_code = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else None
        if bearer_token:
            return status_code == 101, status_code, status_line
        # Without a token, Caddy must still route the TLS WS request to FastAPI (401/403/1008)
        return status_code in {101, 401, 403}, status_code, status_line
    except Exception as exc:
        return False, None, str(exc)


def run_live_verification(
    domain: str,
    *,
    tenant_id: str = "00000000-0000-0000-0000-000000000000",
    bearer_token: str | None = None,
) -> dict[str, Any]:
    """Run all TASK-301-7 live HTTPS, TLS, WSS, and port-closure checks."""
    web_host = f"manta.{domain}"
    api_host = f"api.manta.{domain}"
    auth_host = f"auth.manta.{domain}"

    tls_results = [check_tls_certificate(h) for h in (web_host, api_host, auth_host)]
    vm_ip = next((r.ip for r in tls_results if r.ip), None)

    health_ok, health_code, health_body = check_https_endpoint(f"https://{api_host}/health")
    env_ok, env_code, env_body = check_https_endpoint(f"https://{web_host}/env.js")
    env_clean = env_ok and (domain in env_body) and ("localhost" not in env_body)
    oidc_ok, oidc_code, oidc_body = check_https_endpoint(
        f"https://{auth_host}/realms/manta/.well-known/openid-configuration"
    )
    oidc_valid = oidc_ok and (f"https://{auth_host}/realms/manta" in oidc_body)

    ws_path = f"/api/v1/ws/tenants/{tenant_id}/stream"
    wss_ok, wss_code, wss_line = check_wss_upgrade(api_host, ws_path, bearer_token=bearer_token)

    port_scan = scan_firewall_ports(vm_ip) if vm_ip else None

    all_passed = (
        all(r.valid for r in tls_results)
        and health_ok
        and env_clean
        and oidc_valid
        and wss_ok
        and (port_scan is not None and port_scan.passed)
    )

    return {
        "passed": all_passed,
        "domain": domain,
        "tls": [r.to_dict() for r in tls_results],
        "endpoints": {
            "api_health": {"ok": health_ok, "status": health_code, "body": health_body},
            "web_env_js": {
                "ok": env_clean,
                "status": env_code,
                "has_localhost": "localhost" in env_body,
            },
            "oidc_discovery": {"ok": oidc_valid, "status": oidc_code},
        },
        "wss_upgrade": {
            "url": f"wss://{api_host}{ws_path}",
            "authenticated": bool(bearer_token),
            "ok": wss_ok,
            "status": wss_code,
            "status_line": wss_line,
        },
        "firewall_port_scan": port_scan.to_dict() if port_scan else None,
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Verify live production HTTPS/TLS, WSS upgrade, and firewall closure."
    )
    parser.add_argument("--domain", default="mantasolutions.me")
    parser.add_argument(
        "--tenant-id",
        default="00000000-0000-0000-0000-000000000000",
    )
    parser.add_argument("--bearer-token", default=None)
    parser.add_argument("--json", action="store_true", dest="as_json")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    report = run_live_verification(
        args.domain,
        tenant_id=args.tenant_id,
        bearer_token=args.bearer_token,
    )
    if args.as_json:
        print(json.dumps(report, indent=2))
    else:
        print(f"Live Production E2E Verification: {'PASSED' if report['passed'] else 'FAILED'}")
        for item in report["tls"]:
            print(
                f"  TLS {item['host']} ({item['ip']}): valid={item['valid']} issuer={item['issuer']}"
            )
        print(f"  Endpoints: {report['endpoints']}")
        print(f"  WSS: {report['wss_upgrade']}")
        print(f"  Firewall: {report['firewall_port_scan']}")
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
