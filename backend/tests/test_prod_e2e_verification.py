"""TASK-301-7 (SCRUM-593): Deterministic unit tests for live prod E2E verifier & docs."""

from __future__ import annotations

from pathlib import Path
from unittest import mock

from scripts.verify_prod_e2e import (
    INTERNAL_CLOSED_PORTS,
    TLSCheckResult,
    run_live_verification,
    scan_firewall_ports,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_firewall_port_scan_passes_when_only_public_ports_open() -> None:
    """Only ports 22, 80, 443 respond; all internal ports are closed."""
    with mock.patch(
        "scripts.verify_prod_e2e.check_tcp_port",
        side_effect=lambda _ip, port, timeout=1.5: port in {22, 80, 443},
    ):
        result = scan_firewall_ports("135.225.60.233")

    assert result.passed is True
    assert result.open_ports == (22, 80, 443)
    assert result.exposed_internal_ports == ()
    assert result.closed_internal_ports == INTERNAL_CLOSED_PORTS


def test_firewall_port_scan_fails_when_internal_port_exposed() -> None:
    """Any exposed internal port (e.g. 5432 Postgres or 8000 Uvicorn) fails the scan."""
    with mock.patch(
        "scripts.verify_prod_e2e.check_tcp_port",
        side_effect=lambda _ip, port, timeout=1.5: port in {22, 80, 443, 5432, 8000},
    ):
        result = scan_firewall_ports("135.225.60.233")

    assert result.passed is False
    assert result.exposed_internal_ports == (5432, 8000)


def test_run_live_verification_passes_and_rejects_localhost_env() -> None:
    """run_live_verification passes on clean prod responses and fails if env.js leaks localhost."""
    tls_ok = lambda host, port=443, timeout=5.0: TLSCheckResult(  # noqa: E731
        host=host,
        ip="135.225.60.233",
        valid=True,
        issuer="Let's Encrypt",
        not_after="Feb 27 20:28:51 2027 GMT",
    )

    def _https_ok(url: str, timeout: float = 10.0) -> tuple[bool, int | None, str]:
        if url.endswith("/health"):
            return True, 200, '{"status":"ok"}'
        if url.endswith("/env.js"):
            return True, 200, 'window.__ENV={API_URL:"https://api.manta.mantasolutions.me"};'
        return True, 200, '{"issuer":"https://auth.manta.mantasolutions.me/realms/manta"}'

    with (
        mock.patch("scripts.verify_prod_e2e.check_tls_certificate", side_effect=tls_ok),
        mock.patch("scripts.verify_prod_e2e.check_https_endpoint", side_effect=_https_ok),
        mock.patch(
            "scripts.verify_prod_e2e.check_wss_upgrade",
            return_value=(True, 101, "HTTP/1.1 101 Switching Protocols"),
        ),
        mock.patch(
            "scripts.verify_prod_e2e.check_tcp_port",
            side_effect=lambda _ip, port, timeout=1.5: port in {22, 80, 443},
        ),
    ):
        passed_report = run_live_verification("mantasolutions.me")
        assert passed_report["passed"] is True
        assert passed_report["firewall_port_scan"]["exposed_internal_ports"] == []

        with mock.patch(
            "scripts.verify_prod_e2e.check_https_endpoint",
            side_effect=lambda url, timeout=10.0: (
                (True, 200, 'window.__ENV={API_URL:"http://localhost:8000"};')
                if url.endswith("/env.js")
                else _https_ok(url, timeout)
            ),
        ):
            failed_report = run_live_verification("mantasolutions.me")
            assert failed_report["passed"] is False
            assert failed_report["endpoints"]["web_env_js"]["has_localhost"] is True


def test_docs_ci_cd_documents_topology_secrets_firewall_and_rollback() -> None:
    """docs/ci-cd.md documents CD workflow, domain topology, secrets, firewall, and rollback."""
    doc_text = (REPO_ROOT / "docs" / "ci-cd.md").read_text(encoding="utf-8")
    for required in (
        "manta.mantasolutions.me",
        "api.manta.mantasolutions.me",
        "auth.manta.mantasolutions.me",
        "wss://api.manta.<domain>/api/v1/ws/tenants/{tenant_id}/stream",
        "VM_HOST",
        "SSH_PRIVATE_KEY",
        "5432",
        "6432",
        "Rollback Runbook",
    ):
        assert required in doc_text
