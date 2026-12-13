"""TASK-401-1 (SCRUM-598): Stabilization verification suite.

Covers all 4 workstreams of TASK-401-1:
1. Jira tenant-level routing (`Integration.project_id IS NULL`) via `ProjectLink`/Jira project key
   and mirroring of Jira `Incident` creation/cancellation into `incidents` unblocking
   `blockers/service.py` US-71/US-39 Incident Spike detection.
2. Default `ai_processing_mode` changed from `'cloud_zdr'` to `'local_only'` in `models.py`,
   `provision_tenant()` migration, and `adr/service.py`, plus lightweight local inference /
   deterministic fallback (`LOCAL_AI_FALLBACK_MODE`, `qwen2.5:0.5b`) causing zero HTTP 503/OOM
   while preserving fail-closed WAN egress protection.
3. Webhook WAL durability (`synchronous_commit='off'` removed) and hardened fail-closed
   `/api/v1/webhooks/{provider}` route (HTTP 401 without `X-Webhook-Secret`, HTTP 400 without
   UUID `X-Tenant-ID`, HTTP 404 in `APP_ENV=production`).
4. Repo hygiene: unreachable dead `webhooks/{git,jira}_processor.py`, stray duplicate
   `backend/backend/`, and stray root debug scripts removed.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import math
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock
import uuid

import httpx
from httpx import ASGITransport, AsyncClient
import pytest

from app.adr import service as adr_service
from app.adr.generalizer import GeneralizedADRPattern
from app.ai.client_factory import (
    AI_MODE_LOCAL_ONLY,
    LOCAL_EMBEDDING_DIMENSIONS,
    LocalAIClient,
    LocalOnlyPolicyViolationError,
    create_ai_client,
    generate_deterministic_local_adr_json,
    generate_deterministic_local_embedding,
)
from app.blockers.service import RiskType, detect_incident_spikes_in_session
from app.config import settings
from app.db.models.models import Incident, Issue, Project, Tenant
from app.jira import webhook_handler as jira_wh
from app.main import app
from app.webhooks import router as webhooks_router

BACKEND_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = BACKEND_ROOT.parent


# ---------------------------------------------------------------------------
# 1. Jira Tenant-Level Routing & Incident Spike Mirroring
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_resolve_jira_project_id_via_project_link_when_integration_project_id_is_null() -> (
    None
):
    tenant_id = uuid.uuid4()
    integ_id = uuid.uuid4()
    resolved_project_id = uuid.uuid4()

    # Query 1: Integration.project_id -> None (tenant-level integration)
    # Query 2: ProjectLink matching integration_id + Jira project key 'PAY' -> resolved_project_id
    r_integ = MagicMock()
    r_integ.scalar_one_or_none.return_value = None
    r_link = MagicMock()
    r_link.scalar_one_or_none.return_value = resolved_project_id

    db = AsyncMock()
    db.execute.side_effect = [r_integ, r_link]

    payload = {
        "webhookEvent": "jira:issue_created",
        "issue": {
            "id": "50100",
            "key": "PAY-42",
            "fields": {
                "project": {"id": "10099", "key": "PAY"},
                "issuetype": {"name": "Incident"},
                "summary": "Checkout 502 outage",
            },
        },
    }

    pid = await jira_wh.resolve_jira_project_id(
        db,
        tenant_id=tenant_id,
        integration_id=integ_id,
        payload=payload,
    )
    assert pid == resolved_project_id
    assert db.execute.await_count == 2


@pytest.mark.asyncio
async def test_jira_incident_mirrors_into_incidents_and_triggers_incident_spike_then_cancels(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """End-to-end unit proof:
    - 3 Jira Incident webhooks on a tenant-level integration (`Integration.project_id=None`)
      resolve via `ProjectLink`, mirror 3 rows into `incidents`, and trigger `INCIDENT_SPIKE`
      in `detect_incident_spikes_in_session` (US-71/US-39).
    - Cancelling 1 Jira Incident removes its mirrored `incidents` row so spike count drops to 2 (<3).
    """
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    integ_id = uuid.uuid4()
    now = datetime.now(timezone.utc)

    mirrored_incidents: dict[uuid.UUID, Incident] = {}
    issues_by_key: dict[str, Issue] = {}
    persisted_risks: list[dict[str, Any]] = []
    project_obj = Project(id=project_id, tenant_id=tenant_id, name="Payments", slug="pay")

    async def _fake_resolve_project_id(_db: Any, **_kwargs: Any) -> uuid.UUID:
        return project_id

    async def _fake_upsert_issue(
        _db: Any, *, tenant_id: uuid.UUID, project_id: uuid.UUID, n: Any, **_kwargs: Any
    ) -> tuple[Issue, bool]:
        issue = issues_by_key.get(n.key)
        if issue is None:
            issue = Issue(
                id=uuid.uuid4(),
                tenant_id=tenant_id,
                project_id=project_id,
                external_key=n.key,
                issue_type=n.issue_type or "Incident",
                title=n.title or "",
                status=n.status or "OPEN",
                created_at=n.created_at or now,
                resolved_at=n.resolved_at,
            )
            issues_by_key[n.key] = issue
        else:
            issue.status = n.status or issue.status
            issue.resolved_at = n.resolved_at
        return issue, True

    async def _fake_correlate(_db: Any, _issue: Issue) -> None:
        return None

    async def _fake_unlink(_db: Any, _issue: Issue) -> int:
        return 1

    class _MirrorDB:
        async def execute(self, stmt: Any) -> MagicMock:
            sql = str(stmt.compile())
            params = stmt.compile().params
            res = MagicMock()
            if "INSERT INTO incidents" in sql:
                inc_id = params["id"]
                mirrored_incidents[inc_id] = Incident(
                    id=inc_id,
                    tenant_id=params["tenant_id"],
                    project_id=params["project_id"],
                    deployment_id=params.get("deployment_id"),
                    started_at=params["started_at"],
                    resolved_at=params.get("resolved_at"),
                    recovery_time_seconds=params.get("recovery_time_seconds"),
                    severity=params["severity"],
                )
                return res
            if "DELETE FROM incidents" in sql:
                inc_id = params["id_1"]
                removed = 1 if mirrored_incidents.pop(inc_id, None) is not None else 0
                res.rowcount = removed
                return res
            if "FROM incidents" in sql:
                # Spike query returns (Incident.id, Incident.project_id, Incident.started_at)
                rows = [
                    (inc.id, inc.project_id, inc.started_at)
                    for inc in mirrored_incidents.values()
                    if inc.project_id == project_id
                ]
                res.all.return_value = rows
                return res
            if "INSERT INTO risks" in sql:
                rid = params["id"]
                persisted_risks.append(dict(params))
                res.scalar_one_or_none.return_value = rid
                return res
            if "FROM risks" in sql:
                res.scalars.return_value.all.return_value = []
                return res
            return res

        def add(self, _obj: Any) -> None:
            return None

        async def flush(self) -> None:
            return None

    monkeypatch.setattr(jira_wh, "resolve_jira_project_id", _fake_resolve_project_id)
    monkeypatch.setattr(jira_wh, "upsert_issue", _fake_upsert_issue)
    monkeypatch.setattr(jira_wh, "correlate_incident", _fake_correlate)
    monkeypatch.setattr(jira_wh, "unlink_cancelled_incident", _fake_unlink)

    db = _MirrorDB()

    # 1. Ingest 3 Jira Incident creations within 30 minutes
    for idx, prio in enumerate(("Highest", "High", "Medium"), start=1):
        created_at = (now - timedelta(minutes=30 - idx * 5)).isoformat()
        ev = SimpleNamespace(
            id=uuid.uuid4(),
            integration_id=integ_id,
            event_type="jira:issue_created",
            received_at=now,
            payload={
                "webhookEvent": "jira:issue_created",
                "issue": {
                    "id": str(60000 + idx),
                    "key": f"PAY-INC-{idx}",
                    "fields": {
                        "project": {"key": "PAY"},
                        "issuetype": {"name": "Incident"},
                        "priority": {"name": prio},
                        "summary": f"Outage #{idx}",
                        "status": {"name": "OPEN"},
                        "created": created_at,
                    },
                },
            },
        )
        res = await jira_wh.handle_jira_event(db, ev, tenant_id)  # type: ignore[arg-type]
        assert res.startswith("persisted_issue:")

    assert len(mirrored_incidents) == 3
    assert {inc.severity for inc in mirrored_incidents.values()} == {"SEV-1", "SEV-2", "SEV-3"}

    # 2. blockers/service.py detects INCIDENT_SPIKE from mirrored incidents
    spike_result = await detect_incident_spikes_in_session(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        now=now,
        active_projects={project_id: project_obj},
    )
    assert spike_result.spikes_detected == 1
    assert spike_result.risks_created == 1
    assert len(persisted_risks) == 1
    assert persisted_risks[0]["type"] == RiskType.INCIDENT_SPIKE.value

    # 3. Cancel Jira Incident #3 -> mirrored row deleted, spike no longer triggers
    cancel_ev = SimpleNamespace(
        id=uuid.uuid4(),
        integration_id=integ_id,
        event_type="jira:issue_updated",
        received_at=now,
        payload={
            "webhookEvent": "jira:issue_updated",
            "issue": {
                "id": "60003",
                "key": "PAY-INC-3",
                "fields": {
                    "project": {"key": "PAY"},
                    "issuetype": {"name": "Incident"},
                    "status": {"name": "Cancelled"},
                    "updated": now.isoformat(),
                },
            },
        },
    )
    await jira_wh.handle_jira_event(db, cancel_ev, tenant_id)  # type: ignore[arg-type]
    assert len(mirrored_incidents) == 2

    spike_after = await detect_incident_spikes_in_session(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        now=now,
        active_projects={project_id: project_obj},
    )
    assert spike_after.spikes_detected == 0


# ---------------------------------------------------------------------------
# 2. Default local_only AI Mode & Lightweight Local Fallback (Zero 503 / OOM)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_default_ai_processing_mode_is_local_only_across_models_migration_and_adr_service() -> (
    None
):
    col = Tenant.__table__.c.ai_processing_mode
    assert col.default is not None and col.default.arg == AI_MODE_LOCAL_ONLY

    mig_file = (
        BACKEND_ROOT
        / "migrations"
        / "versions"
        / "b7e3c1a9f402_default_local_only_provision_tenant.py"
    )
    assert mig_file.is_file()
    mig_src = mig_file.read_text(encoding="utf-8")
    assert "p_ai_processing_mode VARCHAR(32) DEFAULT '{default_ai_mode}'" in mig_src
    assert 'upgrade_sql = _provision_tenant_sql("local_only")' in mig_src or (
        '_provision_tenant_sql("local_only")' in mig_src
    )
    assert "ensure_tenant_adr_partition" in mig_src

    # adr/service.py fallback defaults to AI_MODE_LOCAL_ONLY (zero legacy 'cloud_zdr' fallbacks)
    adr_service_src = (BACKEND_ROOT / "app" / "adr" / "service.py").read_text(encoding="utf-8")
    assert '"cloud_zdr"' not in adr_service_src
    assert "'cloud_zdr'" not in adr_service_src
    assert adr_service_src.count("else AI_MODE_LOCAL_ONLY") >= 3
    assert adr_service.AI_MODE_LOCAL_ONLY == "local_only"

    # Lightweight default model and prod/CD compose profile verification
    assert settings.LOCAL_LLM_MODEL == "qwen2.5:0.5b"
    for rel in (
        "backend/docker-compose.prod.yml",
        "backend/docker-compose.cd.yml",
        "backend/.env.prod.example",
    ):
        txt = (REPO_ROOT / rel).read_text(encoding="utf-8")
        assert "LOCAL_AI_FALLBACK_MODE" in txt and "deterministic" in txt


@pytest.mark.asyncio
async def test_local_ai_client_deterministic_and_auto_fallback_zero_503_and_still_blocks_wan() -> (
    None
):
    # 1. WAN endpoint MUST STILL fail closed even in deterministic fallback mode
    with pytest.raises(LocalOnlyPolicyViolationError):
        create_ai_client(
            AI_MODE_LOCAL_ONLY,
            local_base_url="https://api.openai.com/v1",
            local_fallback_mode="deterministic",
        )

    # 2. Pure deterministic mode: zero network calls, 384d normalized vector, strict ADR JSON
    vec = generate_deterministic_local_embedding("Adopt PostgreSQL RLS for tenant isolation")
    assert len(vec) == LOCAL_EMBEDDING_DIMENSIONS
    norm = math.sqrt(sum(v * v for v in vec))
    assert abs(norm - 1.0) < 1e-4

    raw_json = generate_deterministic_local_adr_json(
        [
            {
                "role": "user",
                "content": "Context: Payment gateway latency spikes. Decision: Introduce Redis read-through cache.",
            }
        ]
    )
    parsed = GeneralizedADRPattern.model_validate_json(raw_json)
    assert (
        parsed.title
        and parsed.architecture_pattern
        and parsed.context_and_problem
        and parsed.decision_outcome
    )
    assert len(parsed.consequences) >= 1

    async with create_ai_client(
        AI_MODE_LOCAL_ONLY,
        local_base_url="http://127.0.0.1:11434/v1",
        local_fallback_mode="deterministic",
    ) as det_client:
        assert isinstance(det_client, LocalAIClient)
        vecs = await det_client.embed_texts(["adr text one", "adr text two"])
        assert len(vecs) == 2
        assert all(len(v) == 384 for v in vecs)
        reply = await det_client.chat_complete([{"role": "user", "content": "Decide on queues."}])
        assert GeneralizedADRPattern.model_validate_json(reply)

    # 3. Auto fallback mode degrades gracefully on ConnectError (no Ollama running -> zero 503)
    async def _unreachable_ollama(_request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("Connection refused")

    async with create_ai_client(
        AI_MODE_LOCAL_ONLY,
        local_base_url="http://127.0.0.1:11434/v1",
        local_fallback_mode="auto",
        transport=httpx.MockTransport(_unreachable_ollama),
    ) as auto_client:
        vecs = await auto_client.embed_texts(["fallback embedding check"])
        assert len(vecs) == 1 and len(vecs[0]) == 384
        reply = await auto_client.chat_complete(
            [{"role": "user", "content": "Decision: use transactional outbox."}]
        )
        assert GeneralizedADRPattern.model_validate_json(reply)


# ---------------------------------------------------------------------------
# 3. Webhook WAL Durability & Legacy Route Fail-Closed Hardening
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_webhook_wal_durability_and_legacy_provider_route_hardening(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. synchronous_commit='off' must be completely gone from webhook router
    router_src = (BACKEND_ROOT / "app" / "webhooks" / "router.py").read_text(encoding="utf-8")
    assert "synchronous_commit" not in router_src
    assert "11111111-1111-1111-1111-111111111111" not in router_src

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # 2. Missing X-Webhook-Secret fails closed with HTTP 401 across all legacy providers
        for provider in ("github", "jira", "slack", "generic", "argocd"):
            r_unauth = await client.post(
                f"/api/v1/webhooks/{provider}",
                json={"action": "test"},
                headers={"X-Tenant-ID": str(uuid.uuid4())},
            )
            assert r_unauth.status_code == 401, (
                f"Expected 401 for unauthenticated /api/v1/webhooks/{provider}, got {r_unauth.status_code}"
            )
        # Discord is intentionally integration-only (/api/v1/webhooks/integrations/{id})
        r_discord_legacy = await client.post(
            "/api/v1/webhooks/discord",
            json={"type": 1},
            headers={"X-Tenant-ID": str(uuid.uuid4())},
        )
        assert r_discord_legacy.status_code == 400

        # 3. Signed request without X-Tenant-ID fails with HTTP 400 (no hardcoded fallback tenant)
        secret = "valid-legacy-test-secret"
        raw_body = json.dumps({"action": "opened"}).encode("utf-8")
        sig = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
        r_no_tenant = await client.post(
            "/api/v1/webhooks/github",
            content=raw_body,
            headers={
                "Content-Type": "application/json",
                "X-Webhook-Secret": secret,
                "X-Hub-Signature-256": f"sha256={sig}",
            },
        )
        assert r_no_tenant.status_code == 400
        assert "Missing X-Tenant-ID" in r_no_tenant.text

        # 4. Legacy route disabled with HTTP 404 when APP_ENV=production
        monkeypatch.setattr(settings, "APP_ENV", "production")
        r_prod = await client.post(
            "/api/v1/webhooks/github",
            content=raw_body,
            headers={
                "Content-Type": "application/json",
                "X-Tenant-ID": str(uuid.uuid4()),
                "X-Webhook-Secret": secret,
                "X-Hub-Signature-256": f"sha256={sig}",
            },
        )
        assert r_prod.status_code == 404


# ---------------------------------------------------------------------------
# 4. Repository Hygiene Check
# ---------------------------------------------------------------------------


_IGNORED_CACHE_DIRS = frozenset({"__pycache__", ".pytest_cache"})
_IGNORED_CACHE_FILES = frozenset({"desktop.ini", ".ds_store", "thumbs.db"})
_IGNORED_CACHE_SUFFIXES = (".pyc", ".pyo")


def _find_non_cache_files(directory: Path) -> list[Path]:
    """Return non-cache files inside a directory, ignoring leftover bytecode/OS metadata."""
    if not directory.exists():
        return []
    leftovers: list[Path] = []
    for item in directory.rglob("*"):
        if not item.is_file():
            continue
        if any(part in _IGNORED_CACHE_DIRS for part in item.relative_to(directory).parts):
            continue
        lower_name = item.name.lower()
        if lower_name in _IGNORED_CACHE_FILES or lower_name.endswith(_IGNORED_CACHE_SUFFIXES):
            continue
        leftovers.append(item)
    return leftovers


def test_dead_processors_duplicate_backend_and_debug_scripts_removed() -> None:
    removed_files = (
        BACKEND_ROOT / "app" / "webhooks" / "git_processor.py",
        BACKEND_ROOT / "app" / "webhooks" / "jira_processor.py",
        BACKEND_ROOT / "apply_task_patches.py",
        BACKEND_ROOT / "live_check_309_314.py",
        BACKEND_ROOT / "test_webhooks.py",
        REPO_ROOT / "scratch" / "len_check.py",
    )
    for path in removed_files:
        assert not path.exists(), f"Expected dead/stray artifact to be removed: {path}"

    duplicate_backend_dir = BACKEND_ROOT / "backend"
    non_cache_files = _find_non_cache_files(duplicate_backend_dir)
    assert not non_cache_files, (
        f"Expected duplicate backend directory {duplicate_backend_dir} to contain no source/test "
        f"files, found: {[str(p) for p in non_cache_files]}"
    )
    assert hasattr(webhooks_router, "router")


def test_duplicate_backend_hygiene_ignores_pycache_leftovers_but_fails_on_real_files(
    tmp_path: Path,
) -> None:
    dup_dir = tmp_path / "backend"
    pycache = dup_dir / "app" / "__pycache__"
    pycache.mkdir(parents=True)
    (pycache / "router.cpython-312.pyc").write_bytes(b"pyc")
    (dup_dir / "desktop.ini").write_text("", encoding="utf-8")

    assert _find_non_cache_files(dup_dir) == []

    stray_py = dup_dir / "app" / "stray.py"
    stray_py.write_text("# stray", encoding="utf-8")
    assert _find_non_cache_files(dup_dir) == [stray_py]
