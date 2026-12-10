"""TASK-401-5 (SCRUM-603): P0 Regression Tests for Jira->Incident Spike, local_only & 9-Role RBAC.

Verifies:
1. Tenant-level Jira webhook (`Integration.project_id=None`) resolves target project via
   `ProjectLink`, ingests 3 incidents, triggers `INCIDENT_SPIKE` (`Risk` + `OutboxEvent`),
   and dispatches an FCM push notification.
2. New tenant registration / provisioning defaults `ai_processing_mode` to `local_only`
   (ORM model, `provision_tenant` DB routine, and `GET /api/v1/tenants/settings`).
3. 9-role RBAC matrix completeness (`QA_ENGINEER` & `DEVOPS_ENGINEER` included across all
   21 actions = 189 explicit cells) and live HTTP 200/202 vs 403 enforcement.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
import json
import time
from types import SimpleNamespace
from unittest import mock
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest

from app.auth.jwks import JWKSClient
from app.auth.permissions import (
    FORBIDDEN_RESPONSE,
    Permission,
    Role,
    get_permission_matrix,
)
from app.blockers.service import RiskType, detect_incident_spikes_in_session
from app.config import settings
from app.db.models.models import Incident, Issue, OutboxEvent, Project, Tenant
from app.dead_letters.schemas import DeadLetterItem
from app.dead_letters.service import DeadLetterPage, RedriveResult
from app.jira import webhook_handler as jira_wh
from app.main import app
from app.notifications import fcm_push
from app.outbox.consumer import OutboxStreamMessage
from app.tenants.rate_limiter import registration_rate_limiter

TENANT_ID = uuid.UUID("11111111-1111-1111-1111-111111111111")
PROJECT_ID = uuid.UUID("22222222-2222-2222-2222-222222222222")


# ---------------------------------------------------------------------------
# 1. Tenant-Level Jira Webhook (project_id=None) -> 3 Incidents -> INCIDENT_SPIKE + FCM Push
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_tenant_level_jira_webhook_project_id_none_ingests_3_incidents_triggers_spike_and_fcm_push(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Prove end-to-end without mocking `resolve_jira_project_id`:
    - `Integration.project_id` is `None` (tenant-level Jira integration).
    - `resolve_jira_project_id` resolves `project_id` from `ProjectLink` (jira_project=PAY).
    - 3 Jira Incident webhooks mirror 3 rows into `incidents`.
    - `detect_incident_spikes_in_session` stages `Risk(INCIDENT_SPIKE)` + `OutboxEvent(risk.detected)`.
    - `fcm_push.handle_fcm_push` dispatches an FCM push with `alert_type='INCIDENT_SPIKE'`.
    """
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    integ_id = uuid.uuid4()
    now = datetime(2026, 12, 10, 12, 0, 0, tzinfo=timezone.utc)
    project_obj = Project(
        id=project_id,
        tenant_id=tenant_id,
        created_by=uuid.uuid4(),
        name="Payments Core",
        slug="payments-core",
    )

    mirrored_incidents: dict[uuid.UUID, Incident] = {}
    issues_by_key: dict[str, Issue] = {}
    persisted_risks: list[dict] = []
    staged_outbox: list[OutboxEvent] = []

    class _TenantJiraE2ESession:
        async def execute(self, stmt, params=None):  # noqa: ANN001
            sql = str(stmt.compile())
            compiled_params = stmt.compile().params
            res = mock.MagicMock()

            # 1. Tenant-level Integration lookup -> Integration.project_id IS None
            if "FROM integrations" in sql:
                res.scalar_one_or_none.return_value = None
                return res

            # 2. ProjectLink lookup -> resolves PAY to project_id
            if "FROM project_links" in sql:
                res.scalar_one_or_none.return_value = project_id
                return res

            # 3. Mirror incident into `incidents`
            if "INSERT INTO incidents" in sql:
                inc_id = compiled_params["id"]
                mirrored_incidents[inc_id] = Incident(
                    id=inc_id,
                    tenant_id=compiled_params["tenant_id"],
                    project_id=compiled_params["project_id"],
                    deployment_id=compiled_params.get("deployment_id"),
                    started_at=compiled_params["started_at"],
                    resolved_at=compiled_params.get("resolved_at"),
                    recovery_time_seconds=compiled_params.get("recovery_time_seconds"),
                    severity=compiled_params["severity"],
                )
                return res

            # 4. Spike query on `incidents`
            if "FROM incidents" in sql:
                res.all.return_value = [
                    (inc.id, inc.project_id, inc.started_at)
                    for inc in mirrored_incidents.values()
                    if inc.project_id == project_id
                ]
                return res

            # 5. Existing active risks query
            if "FROM risks" in sql:
                res.scalars.return_value.all.return_value = []
                return res

            # 6. Insert INCIDENT_SPIKE risk
            if "INSERT INTO risks" in sql:
                rid = compiled_params["id"]
                persisted_risks.append(dict(compiled_params))
                res.scalar_one_or_none.return_value = rid
                return res

            return res

        def add(self, obj) -> None:  # noqa: ANN001
            if isinstance(obj, OutboxEvent):
                staged_outbox.append(obj)

        async def flush(self) -> None:
            return None

    async def _fake_upsert_issue(_db, *, tenant_id, project_id, n, **_kwargs):  # noqa: ANN001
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
        return issue, True

    async def _fake_correlate(_db, _issue):  # noqa: ANN001
        return None

    monkeypatch.setattr(jira_wh, "upsert_issue", _fake_upsert_issue)
    monkeypatch.setattr(jira_wh, "correlate_incident", _fake_correlate)

    db = _TenantJiraE2ESession()

    # Ingest 3 Jira Incident webhooks via tenant-level integration (project_id=None)
    for idx, prio in enumerate(("Highest", "High", "Medium"), start=1):
        created_at = (now - timedelta(minutes=25 - idx * 5)).isoformat()
        ev = SimpleNamespace(
            id=uuid.uuid4(),
            integration_id=integ_id,
            event_type="jira:issue_created",
            received_at=now,
            payload={
                "webhookEvent": "jira:issue_created",
                "issue": {
                    "id": str(71000 + idx),
                    "key": f"PAY-{idx}",
                    "fields": {
                        "project": {"key": "PAY"},
                        "issuetype": {"name": "Incident"},
                        "priority": {"name": prio},
                        "summary": f"Production outage #{idx}",
                        "status": {"name": "OPEN"},
                        "created": created_at,
                    },
                },
            },
        )
        result = await jira_wh.handle_jira_event(db, ev, tenant_id)  # type: ignore[arg-type]
        assert result.startswith("persisted_issue:")

    assert len(issues_by_key) == 3
    assert all(iss.project_id == project_id for iss in issues_by_key.values())
    assert len(mirrored_incidents) == 3

    # Detect INCIDENT_SPIKE and stage OutboxEvent(risk.detected)
    spike_stats = await detect_incident_spikes_in_session(
        db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        now=now,
        active_projects={project_id: project_obj},
    )
    assert spike_stats.spikes_detected == 1
    assert spike_stats.risks_created == 1
    assert spike_stats.outbox_events_staged == 1
    assert len(persisted_risks) == 1
    assert persisted_risks[0]["type"] == RiskType.INCIDENT_SPIKE.value
    assert len(staged_outbox) == 1
    outbox_ev = staged_outbox[0]
    assert outbox_ev.event_type == "risk.detected"

    # Dispatch FCM push from the staged OutboxEvent
    pushes_sent: list[fcm_push.PushNotification] = []

    async def _fake_send_push(tokens: list[str], push: fcm_push.PushNotification):
        pushes_sent.append(push)
        return [fcm_push.PushResult(token=t, success=True) for t in tokens]

    class _FakeFcmDb:
        async def execute(self, stmt):  # noqa: ANN001
            sql = str(stmt)
            res = mock.MagicMock()
            if "FROM projects" in sql:
                res.scalar_one_or_none.return_value = project_obj
            elif "FROM mobile_devices" in sql:
                res.scalars.return_value.all.return_value = ["fcm-device-token-1"]
            return res

    monkeypatch.setattr(fcm_push, "ensure_firebase_app", lambda: True)
    monkeypatch.setattr(fcm_push, "send_push_to_tokens", _fake_send_push)

    outbox_msg = OutboxStreamMessage(
        stream_key=f"tenant_stream:{tenant_id}",
        stream_entry_id="1-0",
        event_id=outbox_ev.id,
        tenant_id=tenant_id,
        event_type=outbox_ev.event_type,
        payload=outbox_ev.payload,
        occurred_at=now.isoformat(),
    )
    fcm_outcome = await fcm_push.handle_fcm_push(_FakeFcmDb(), outbox_msg)  # type: ignore[arg-type]
    assert fcm_outcome == "sent"
    assert len(pushes_sent) == 1
    assert pushes_sent[0].data["alert_type"] == "INCIDENT_SPIKE"
    assert pushes_sent[0].data["project_id"] == str(project_id)
    assert "Payments Core" in pushes_sent[0].title


# ---------------------------------------------------------------------------
# 2. New Tenant Defaults to local_only
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_new_tenant_defaults_to_local_only_on_register_and_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify newly registered tenants default to `ai_processing_mode='local_only'`."""
    registration_rate_limiter.reset()
    try:
        # 1. SQLAlchemy ORM column default
        assert Tenant.__table__.c.ai_processing_mode.default.arg == "local_only"

        # 2. POST /tenants/register calls provision_tenant without overriding p_ai_processing_mode
        captured_calls: list[dict] = []
        created_tenant_id = uuid.uuid4()
        created_user_id = uuid.uuid4()

        class _FakeRegDb:
            async def execute(self, stmt, params=None):  # noqa: ANN001
                captured_calls.append({"sql": str(stmt), "params": dict(params or {})})
                res = mock.MagicMock()
                res.first.return_value = (
                    created_tenant_id,
                    created_user_id,
                    "new-local-org",
                    "admin@newlocal.io",
                )
                return res

            async def commit(self) -> None:
                return None

            async def rollback(self) -> None:
                return None

        async def _override_get_db():
            yield _FakeRegDb()

        from app.db.session import get_db

        app.dependency_overrides[get_db] = _override_get_db
        try:
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                resp = await ac.post(
                    "/tenants/register",
                    json={
                        "name": "New Local Org",
                        "slug": "new-local-org",
                        "admin_email": "admin@newlocal.io",
                        "admin_name": "Local Admin",
                    },
                )
            assert resp.status_code == 201, resp.text
            assert len(captured_calls) == 1
            assert "provision_tenant" in captured_calls[0]["sql"]
            assert "p_ai_processing_mode" not in captured_calls[0]["sql"]
        finally:
            app.dependency_overrides.pop(get_db, None)

        # 3. GET /api/v1/tenants/settings for a newly provisioned tenant returns local_only
        private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
        jwk.update({"kid": "p0-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
        jwks_client = JWKSClient(
            jwks_url="http://mock-idp/certs",
            ttl_seconds=300.0,
            transport=httpx.MockTransport(
                lambda req: httpx.Response(200, json={"keys": [jwk]}, request=req)
            ),
        )
        orig_jwks = getattr(app.state, "jwks_client", None)
        app.state.jwks_client = jwks_client
        try:
            token = jwt.encode(
                {
                    "sub": "admin-sub",
                    "email": "admin@newlocal.io",
                    "tenant_id": str(created_tenant_id),
                    "aud": settings.OIDC_AUDIENCE,
                    "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
                    "exp": int(time.time()) + 3600,
                    "realm_access": {"roles": ["TENANT_ADMIN"]},
                },
                private_key,
                algorithm="RS256",
                headers={"kid": "p0-key"},
            )
            default_tenant = Tenant(
                id=created_tenant_id,
                name="New Local Org",
                slug="new-local-org",
                tier="starter",
                status="active",
                max_projects=5,
                ai_processing_mode=Tenant.__table__.c.ai_processing_mode.default.arg,
                retention_days=90,
                updated_at=datetime.now(timezone.utc),
            )

            @asynccontextmanager
            async def _tenant_db(_tid):  # noqa: ANN001
                sess = mock.AsyncMock()
                sess.scalar = mock.AsyncMock(return_value=default_tenant)
                yield sess

            with (
                mock.patch("app.tenants.router.get_tenant_db_context", side_effect=_tenant_db),
                mock.patch(
                    "app.tenants.router.get_tenant_reindex_status",
                    mock.AsyncMock(
                        return_value=SimpleNamespace(
                            reindexing=False,
                            status="idle",
                            reindexed_count=0,
                            total_count=0,
                            job_id=None,
                            error=None,
                        )
                    ),
                ),
            ):
                async with AsyncClient(
                    transport=ASGITransport(app=app), base_url="http://test"
                ) as ac:
                    settings_resp = await ac.get(
                        "/api/v1/tenants/settings",
                        headers={"Authorization": f"Bearer {token}"},
                    )
            assert settings_resp.status_code == 200, settings_resp.text
            body = settings_resp.json()
            assert body["ai_processing_mode"] == "local_only"
            assert body["active_embedding_dimensions"] == 384
        finally:
            app.state.jwks_client = orig_jwks
    finally:
        registration_rate_limiter.reset()


# ---------------------------------------------------------------------------
# 3. 9-Role RBAC Matrix Completeness & QA_ENGINEER / DEVOPS_ENGINEER Enforcement
# ---------------------------------------------------------------------------


def _make_rsa_ctx():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "p0-rbac-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    client = JWKSClient(
        jwks_url="http://mock-idp/certs",
        ttl_seconds=300.0,
        transport=httpx.MockTransport(
            lambda req: httpx.Response(200, json={"keys": [jwk]}, request=req)
        ),
    )
    return private_key, client


def _mint_role_jwt(private_key: rsa.RSAPrivateKey, role: str) -> str:
    return jwt.encode(
        {
            "sub": f"p0-{role.lower()}",
            "email": f"{role.lower()}@manta.local",
            "tenant_id": str(TENANT_ID),
            "aud": settings.OIDC_AUDIENCE,
            "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
            "exp": int(time.time()) + 3600,
            "realm_access": {"roles": [role]},
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "p0-rbac-key"},
    )


def test_nine_role_rbac_matrix_completeness_including_qa_and_devops() -> None:
    """Every one of the 9 roles x 21 permissions (189 cells) has an explicit ALLOW/DENY."""
    matrix = get_permission_matrix()
    expected_roles = {r.value for r in Role}
    expected_actions = {p.value for p in Permission}

    assert len(expected_roles) == 9
    assert len(expected_actions) == 21
    assert set(matrix.roles_data.keys()) == expected_roles
    assert set(matrix.actions_data.keys()) == expected_actions
    assert set(matrix.matrix.keys()) == expected_roles

    cell_count = 0
    for role in expected_roles:
        assert set(matrix.matrix[role].keys()) == expected_actions
        for perm in expected_actions:
            decision = matrix.matrix[role][perm]["decision"]
            assert decision in ("ALLOW", "DENY")
            cell_count += 1
    assert cell_count == 9 * 21

    # QA_ENGINEER least-privilege invariants
    assert matrix.is_allowed(["QA_ENGINEER"], [Permission.VIEW_VERIFICATION_EVIDENCE]) is True
    assert matrix.is_allowed(["QA_ENGINEER"], [Permission.VIEW_PROJECT_DORA]) is True
    assert matrix.is_allowed(["QA_ENGINEER"], [Permission.DEAD_LETTER_VIEW]) is False
    assert matrix.is_allowed(["QA_ENGINEER"], [Permission.DEAD_LETTER_REDRIVE]) is False
    assert matrix.is_allowed(["QA_ENGINEER"], [Permission.MANAGE_AI_MODE]) is False
    assert matrix.is_allowed(["QA_ENGINEER"], [Permission.VIEW_AUDIT_LOG]) is False
    assert matrix.is_allowed(["QA_ENGINEER"], [Permission.INGEST_PROJECT_DEPLOYMENTS]) is False

    # DEVOPS_ENGINEER least-privilege invariants
    assert matrix.is_allowed(["DEVOPS_ENGINEER"], [Permission.DEAD_LETTER_VIEW]) is True
    assert matrix.is_allowed(["DEVOPS_ENGINEER"], [Permission.DEAD_LETTER_REDRIVE]) is True
    assert matrix.is_allowed(["DEVOPS_ENGINEER"], [Permission.INGEST_PROJECT_DEPLOYMENTS]) is True
    assert matrix.is_allowed(["DEVOPS_ENGINEER"], [Permission.VIEW_PROJECT_DORA]) is True
    assert matrix.is_allowed(["DEVOPS_ENGINEER"], [Permission.VIEW_VERIFICATION_EVIDENCE]) is False
    assert matrix.is_allowed(["DEVOPS_ENGINEER"], [Permission.MANAGE_AI_MODE]) is False
    assert matrix.is_allowed(["DEVOPS_ENGINEER"], [Permission.MANAGE_WEBHOOK_INTEGRATIONS]) is False
    assert matrix.is_allowed(["DEVOPS_ENGINEER"], [Permission.ANONYMIZE_CONTRIBUTOR]) is False


@pytest.mark.asyncio
async def test_nine_role_rbac_http_200_403_enforcement() -> None:
    """Enforce 200/202 vs 403 across all 9 canonical roles for key RBAC-gated endpoints."""
    private_key, jwks_client = _make_rsa_ctx()
    orig_jwks = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = jwks_client

    dl_id = uuid.uuid4()
    ev_id = uuid.uuid4()
    mock_page = DeadLetterPage(
        items=[
            DeadLetterItem(
                id=dl_id,
                original_event_id=ev_id,
                provider="jira",
                error_class="RuntimeError",
                stack_trace="trace",
                total_attempts=3,
                payload={"x": 1},
                quarantined_at=datetime.now(timezone.utc),
                is_resolved=False,
                resolved_by=None,
                resolved_at=None,
            )
        ],
        unresolved_count=1,
        total=1,
    )
    mock_redrive = RedriveResult(
        dead_letter_id=dl_id,
        event_id=ev_id,
        tenant_id=TENANT_ID,
        provider="jira",
        event_type="jira:issue_created",
        payload={"x": 1},
        resolved_at=datetime.now(timezone.utc),
    )

    class _FakeRedis:
        async def rpush(self, *_a, **_k):
            return 1

    @asynccontextmanager
    async def _db_ctx(_tid):  # noqa: ANN001
        yield mock.AsyncMock()

    matrix = get_permission_matrix()

    try:
        with (
            mock.patch("app.dead_letters.router.get_tenant_db_context", side_effect=_db_ctx),
            mock.patch("app.dead_letters.router.service.list_dead_letters", return_value=mock_page),
            mock.patch(
                "app.dead_letters.router.service.resolve_user_id",
                mock.AsyncMock(return_value=uuid.uuid4()),
            ),
            mock.patch(
                "app.dead_letters.router.service.redrive_dead_letter", return_value=mock_redrive
            ),
            mock.patch("app.dead_letters.router.enqueue_mod.get_redis", return_value=_FakeRedis()),
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                for role in Role:
                    tok = _mint_role_jwt(private_key, role.value)
                    headers = {"Authorization": f"Bearer {tok}"}

                    # 1. DEAD_LETTER_VIEW: GET /api/v1/dead-letters
                    r_dl = await ac.get("/api/v1/dead-letters", headers=headers)
                    if matrix.is_allowed([role.value], [Permission.DEAD_LETTER_VIEW]):
                        assert r_dl.status_code == 200, (
                            f"{role} expected 200, got {r_dl.status_code}"
                        )
                    else:
                        assert r_dl.status_code == 403, (
                            f"{role} expected 403, got {r_dl.status_code}"
                        )
                        assert r_dl.json() == FORBIDDEN_RESPONSE

                    # 2. DEAD_LETTER_REDRIVE: POST /api/v1/dead-letters/{id}/redrive
                    r_redrive = await ac.post(
                        f"/api/v1/dead-letters/{dl_id}/redrive", headers=headers
                    )
                    if matrix.is_allowed([role.value], [Permission.DEAD_LETTER_REDRIVE]):
                        assert r_redrive.status_code == 202, (
                            f"{role} expected 202, got {r_redrive.status_code}"
                        )
                    else:
                        assert r_redrive.status_code == 403, (
                            f"{role} expected 403, got {r_redrive.status_code}"
                        )

                    # 3. VIEW_VERIFICATION_EVIDENCE: GET /api/v1/verification/runs
                    r_ver = await ac.get("/api/v1/verification/runs", headers=headers)
                    if matrix.is_allowed([role.value], [Permission.VIEW_VERIFICATION_EVIDENCE]):
                        assert r_ver.status_code not in (401, 403), (
                            f"{role} expected allowed, got {r_ver.status_code}"
                        )
                    else:
                        assert r_ver.status_code == 403, (
                            f"{role} expected 403, got {r_ver.status_code}"
                        )

                    # 4. MANAGE_AI_MODE: PATCH /api/v1/tenants/settings (403 for all non-TENANT_ADMIN)
                    if not matrix.is_allowed([role.value], [Permission.MANAGE_AI_MODE]):
                        r_ai = await ac.patch(
                            "/api/v1/tenants/settings",
                            json={"ai_processing_mode": "local_only"},
                            headers=headers,
                        )
                        assert r_ai.status_code == 403, (
                            f"{role} expected 403, got {r_ai.status_code}"
                        )
    finally:
        app.state.jwks_client = orig_jwks
