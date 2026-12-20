"""TASK-308-2: Acknowledge Risk (service + HTTP route + outbox/WS delivery + snapshot).

Service tests run against a small in-memory fake session (no PostgreSQL needed). The
row-lock concurrency guarantee (SELECT ... FOR UPDATE) is asserted on the compiled statement.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import time
from types import SimpleNamespace
from typing import Any
from unittest import mock
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy.dialects import postgresql

from app.auth.jwks import JWKSClient
from app.auth.permissions import FORBIDDEN_RESPONSE, Permission, get_permission_matrix
from app.auth.schemas import TokenClaims
from app.blockers import acknowledge as ack_module
from app.blockers.acknowledge import (
    RISK_ACKNOWLEDGED_EVENT_TYPE,
    AcknowledgeRiskRequest,
    AcknowledgeRiskResponse,
    acknowledge_risk,
)
from app.config import settings
from app.db.models.models import AuditLog, OutboxEvent, Risk
from app.main import app
from app.outbox.relay import build_stream_fields
from app.projects import dashboard_state
from app.projects.dashboard_state import DashboardRisk
from app.ws.gateway import build_ws_event_frame

TENANT_ID = uuid.UUID("11111111-1111-1111-1111-111111111111")
OTHER_TENANT_ID = uuid.UUID("99999999-9999-9999-9999-999999999999")
PROJECT_ID = uuid.UUID("22222222-2222-2222-2222-222222222222")
RISK_ID = uuid.UUID("33333333-3333-3333-3333-333333333333")
USER_ID = uuid.UUID("44444444-4444-4444-4444-444444444444")
OTHER_USER_ID = uuid.UUID("55555555-5555-5555-5555-555555555555")


# ------------------------------------------------------------------------------
# Fakes
# ------------------------------------------------------------------------------


class FakeDb:
    """Returns queued scalar() results in order and records add()/flush()/statements."""

    def __init__(self, scalars: list[Any]) -> None:
        self._scalars = list(scalars)
        self.added: list[Any] = []
        self.statements: list[Any] = []
        self.flushed = False

    async def scalar(self, statement: Any) -> Any:
        self.statements.append(statement)
        return self._scalars.pop(0) if self._scalars else None

    def add(self, obj: Any) -> None:
        self.added.append(obj)

    async def flush(self) -> None:
        self.flushed = True


def patch_db(db: FakeDb, committed: list[bool] | None = None):
    @asynccontextmanager
    async def fake_ctx(tenant_id):
        yield db
        # Reached only when the body did not raise (i.e. the real context would commit).
        if committed is not None:
            committed.append(True)

    return mock.patch.object(ack_module, "get_tenant_db_context", fake_ctx)


def make_risk(status: str = "OPEN", **overrides: Any) -> Risk:
    risk = Risk(
        id=RISK_ID,
        tenant_id=TENANT_ID,
        project_id=PROJECT_ID,
        type="STALE_PR",
        severity="HIGH",
        status=status,
        subject_type="PULL_REQUEST",
        subject_id="pr-1",
        created_at=datetime(2026, 12, 1, tzinfo=timezone.utc),
    )
    for key, value in overrides.items():
        setattr(risk, key, value)
    return risk


def make_actor(user_id: uuid.UUID = USER_ID, name: str = "Ada Lovelace") -> SimpleNamespace:
    return SimpleNamespace(id=user_id, full_name=name)


def make_claims(tenant_id: uuid.UUID = TENANT_ID) -> TokenClaims:
    return TokenClaims(
        sub="ada-sub",
        email="ada@manta.local",
        tenant_id=str(tenant_id),
        roles=["DEVELOPER"],
        raw={"user_id": str(USER_ID)},
    )


def fake_request() -> Any:
    return SimpleNamespace(
        client=SimpleNamespace(host="203.0.113.7"), headers={"user-agent": "pytest"}
    )


# ------------------------------------------------------------------------------
# Service
# ------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_acknowledge_success_sets_actor_status_and_timestamp():
    risk = make_risk()
    db = FakeDb([risk, make_actor()])
    committed: list[bool] = []
    before = datetime.now(timezone.utc)

    with patch_db(db, committed):
        result = await acknowledge_risk(
            current_user=make_claims(),
            project_id=PROJECT_ID,
            risk_id=RISK_ID,
            request=fake_request(),
        )

    assert result.status == "ACKNOWLEDGED"
    assert result.acknowledged_by == USER_ID
    assert result.acknowledged_by_name == "Ada Lovelace"
    assert result.already_acknowledged is False
    assert before <= result.acknowledged_at <= datetime.now(timezone.utc)
    assert risk.status == "ACKNOWLEDGED"
    assert risk.acknowledged_by == USER_ID
    # No acknowledged_at column exists: the time is the audit record's occurred_at.
    assert not hasattr(Risk, "acknowledged_at")
    audit = next(o for o in db.added if isinstance(o, AuditLog))
    assert audit.occurred_at == result.acknowledged_at
    assert db.flushed is True
    assert committed == [True]


@pytest.mark.asyncio
async def test_acknowledged_by_comes_from_token_not_request():
    """The service signature has no user-id parameter; the actor is resolved from the token."""
    import inspect

    params = set(inspect.signature(acknowledge_risk).parameters)
    assert params == {"current_user", "project_id", "risk_id", "request", "payload"}

    risk = make_risk()
    db = FakeDb([risk, make_actor(OTHER_USER_ID, "Grace Hopper")])
    with patch_db(db):
        result = await acknowledge_risk(
            current_user=make_claims(), project_id=PROJECT_ID, risk_id=RISK_ID
        )
    assert risk.acknowledged_by == OTHER_USER_ID == result.acknowledged_by


@pytest.mark.asyncio
async def test_acknowledge_writes_audit_record():
    risk = make_risk()
    db = FakeDb([risk, make_actor()])
    with patch_db(db):
        await acknowledge_risk(
            current_user=make_claims(),
            project_id=PROJECT_ID,
            risk_id=RISK_ID,
            request=fake_request(),
        )

    audits = [o for o in db.added if isinstance(o, AuditLog)]
    assert len(audits) == 1
    audit = audits[0]
    assert audit.action == "risk.acknowledged"
    assert audit.entity_type == "risk"
    assert audit.entity_id == str(RISK_ID)
    assert audit.tenant_id == TENANT_ID
    assert audit.actor_id == USER_ID
    assert audit.ip_address == "203.0.113.7"
    assert audit.user_agent == "pytest"
    assert audit.payload_before["status"] == "OPEN"
    assert audit.payload_before["acknowledged_by"] is None
    assert audit.payload_after["status"] == "ACKNOWLEDGED"
    assert audit.payload_after["acknowledged_by"] == str(USER_ID)


@pytest.mark.asyncio
async def test_acknowledge_persists_note_silence_and_returns_audit_reference():
    risk = make_risk()
    db = FakeDb([risk, make_actor()])
    with patch_db(db):
        result = await acknowledge_risk(
            current_user=make_claims(),
            project_id=PROJECT_ID,
            risk_id=RISK_ID,
            request=fake_request(),
            payload=AcknowledgeRiskRequest(
                remediation_note="Mitigating via hotfix PR #42",
                silence_escalation_hours=24,
            ),
        )

    audit = next(o for o in db.added if isinstance(o, AuditLog))
    assert result.audit_reference == str(audit.id)
    assert audit.payload_after["remediation_note"] == "Mitigating via hotfix PR #42"
    assert audit.payload_after["silence_escalation_hours"] == 24


@pytest.mark.asyncio
async def test_acknowledge_stages_outbox_event_with_required_fields():
    risk = make_risk()
    db = FakeDb([risk, make_actor()])
    with patch_db(db):
        result = await acknowledge_risk(
            current_user=make_claims(), project_id=PROJECT_ID, risk_id=RISK_ID
        )

    events = [o for o in db.added if isinstance(o, OutboxEvent)]
    assert len(events) == 1
    event = events[0]
    assert event.event_type == RISK_ACKNOWLEDGED_EVENT_TYPE == "risk.acknowledged"
    assert event.aggregate_type == "risk"
    assert event.aggregate_id == str(RISK_ID)
    assert event.tenant_id == TENANT_ID
    assert event.published_at is None  # published by the relay only after commit
    assert event.payload["project_id"] == str(PROJECT_ID)
    data = event.payload["data"]
    assert data["risk_id"] == str(RISK_ID)
    assert data["project_id"] == str(PROJECT_ID)
    assert data["tenant_id"] == str(TENANT_ID)
    assert data["acknowledged_by"] == str(USER_ID)
    assert data["acknowledged_at"] == result.acknowledged_at.isoformat()


@pytest.mark.asyncio
async def test_outbox_event_reaches_websocket_frame_via_existing_pipeline():
    """OutboxEvent -> relay stream fields -> gateway frame (no separate delivery mechanism)."""
    db = FakeDb([make_risk(), make_actor()])
    with patch_db(db):
        await acknowledge_risk(current_user=make_claims(), project_id=PROJECT_ID, risk_id=RISK_ID)
    event = next(o for o in db.added if isinstance(o, OutboxEvent))
    event.created_at = datetime.now(timezone.utc)

    fields = build_stream_fields(event)
    event_id, frame, _, _ = build_ws_event_frame(TENANT_ID, "1710000000000-0", fields)

    assert frame["type"] == "event"
    assert frame["event_type"] == "risk.acknowledged"
    assert frame["tenant_id"] == str(TENANT_ID)
    assert frame["project_id"] == str(PROJECT_ID)
    assert frame["data"]["risk_id"] == str(RISK_ID)
    assert frame["data"]["acknowledged_by"] == str(USER_ID)
    assert event_id == str(event.id)


@pytest.mark.asyncio
async def test_already_acknowledged_is_idempotent_and_writes_nothing():
    ack_at = datetime(2026, 12, 2, 9, 30, tzinfo=timezone.utc)
    risk = make_risk("ACKNOWLEDGED", acknowledged_by=OTHER_USER_ID)
    # scalar() order: risk, actor, acknowledger name, audit occurred_at
    db = FakeDb([risk, make_actor(), "Grace Hopper", ack_at])
    with patch_db(db):
        result = await acknowledge_risk(
            current_user=make_claims(), project_id=PROJECT_ID, risk_id=RISK_ID
        )

    assert result.already_acknowledged is True
    assert result.status == "ACKNOWLEDGED"
    assert result.acknowledged_by == OTHER_USER_ID  # original acknowledger is preserved
    assert result.acknowledged_by_name == "Grace Hopper"
    assert result.acknowledged_at == ack_at
    assert risk.acknowledged_by == OTHER_USER_ID
    assert db.added == []  # no second audit row / outbox event


@pytest.mark.asyncio
async def test_resolved_risk_cannot_be_acknowledged():
    risk = make_risk("RESOLVED")
    db = FakeDb([risk, make_actor()])
    with patch_db(db), pytest.raises(HTTPException) as exc:
        await acknowledge_risk(current_user=make_claims(), project_id=PROJECT_ID, risk_id=RISK_ID)
    assert exc.value.status_code == 409
    assert risk.status == "RESOLVED"
    assert risk.acknowledged_by is None
    assert db.added == []


@pytest.mark.asyncio
async def test_nonexistent_risk_returns_404():
    db = FakeDb([None])
    with patch_db(db), pytest.raises(HTTPException) as exc:
        await acknowledge_risk(
            current_user=make_claims(), project_id=PROJECT_ID, risk_id=uuid.uuid4()
        )
    assert exc.value.status_code == 404
    assert db.added == []


@pytest.mark.asyncio
async def test_cross_tenant_lookup_is_scoped_to_callers_tenant_and_returns_404():
    """The risk query filters on the caller's tenant_id (plus RLS), so another tenant's risk is 404."""
    db = FakeDb([None])
    with patch_db(db), pytest.raises(HTTPException) as exc:
        await acknowledge_risk(
            current_user=make_claims(OTHER_TENANT_ID),
            project_id=PROJECT_ID,
            risk_id=RISK_ID,
        )
    assert exc.value.status_code == 404
    compiled = db.statements[0].compile(dialect=postgresql.dialect())
    assert OTHER_TENANT_ID in compiled.params.values()
    assert TENANT_ID not in compiled.params.values()
    assert "tenant_id" in str(compiled)


@pytest.mark.asyncio
async def test_risk_lookup_locks_row_and_scopes_to_project():
    db = FakeDb([make_risk(), make_actor()])
    with patch_db(db):
        await acknowledge_risk(current_user=make_claims(), project_id=PROJECT_ID, risk_id=RISK_ID)
    compiled = db.statements[0].compile(dialect=postgresql.dialect())
    assert "FOR UPDATE" in str(compiled)
    assert PROJECT_ID in compiled.params.values()


@pytest.mark.asyncio
async def test_user_without_tenant_account_is_forbidden_and_nothing_changes():
    risk = make_risk()
    db = FakeDb([risk, None])
    with patch_db(db), pytest.raises(HTTPException) as exc:
        await acknowledge_risk(current_user=make_claims(), project_id=PROJECT_ID, risk_id=RISK_ID)
    assert exc.value.status_code == 403
    assert risk.status == "OPEN"
    assert db.added == []


# ------------------------------------------------------------------------------
# Snapshot
# ------------------------------------------------------------------------------


def test_dashboard_risk_snapshot_carries_acknowledgement_state():
    risk = make_risk("ACKNOWLEDGED", acknowledged_by=USER_ID)
    dto = DashboardRisk.model_validate(risk)
    assert dto.status == "ACKNOWLEDGED"
    assert dto.acknowledged_by == USER_ID
    assert dto.acknowledged_by_name is None  # filled by list_active_risks
    assert dto.acknowledged_at is None  # filled from the audit log by list_active_risks

    open_dto = DashboardRisk.model_validate(make_risk())
    assert open_dto.acknowledged_by is None
    assert open_dto.acknowledged_at is None


class _Result:
    def __init__(self, rows: list[Any]) -> None:
        self._rows = rows

    def scalars(self) -> _Result:
        return self

    def all(self) -> list[Any]:
        return self._rows


class _SnapshotDb:
    def __init__(self, results: list[list[Any]]) -> None:
        self._results = list(results)

    async def execute(self, statement: Any) -> _Result:
        return _Result(self._results.pop(0))


@pytest.mark.asyncio
@pytest.mark.parametrize("audit_rows", [None, "present"])
async def test_snapshot_reads_acknowledged_at_from_audit_log(audit_rows):
    ack_at = datetime(2026, 12, 2, 9, 30, tzinfo=timezone.utc)
    acked = make_risk("ACKNOWLEDGED", acknowledged_by=USER_ID)
    open_risk = make_risk("OPEN", id=uuid.uuid4(), subject_id="pr-2")
    audit = [(str(RISK_ID), ack_at)] if audit_rows else []
    db = _SnapshotDb([[acked, open_risk], [(USER_ID, "Ada Lovelace")], audit])

    @asynccontextmanager
    async def fake_ctx(tenant_id):
        yield db

    with mock.patch.object(dashboard_state, "get_tenant_db_context", fake_ctx):
        risks = await dashboard_state.list_active_risks(TENANT_ID, PROJECT_ID)

    by_id = {r.id: r for r in risks}
    assert by_id[RISK_ID].acknowledged_by_name == "Ada Lovelace"
    assert by_id[RISK_ID].acknowledged_at == (ack_at if audit_rows else None)
    assert by_id[open_risk.id].acknowledged_by is None
    assert by_id[open_risk.id].acknowledged_at is None


@pytest.mark.asyncio
async def test_already_acknowledged_without_audit_record_returns_null_timestamp():
    risk = make_risk("ACKNOWLEDGED", acknowledged_by=USER_ID)
    db = FakeDb([risk, make_actor(), None])
    with patch_db(db):
        result = await acknowledge_risk(
            current_user=make_claims(), project_id=PROJECT_ID, risk_id=RISK_ID
        )
    assert result.already_acknowledged is True
    assert result.acknowledged_at is None


# ------------------------------------------------------------------------------
# HTTP route (auth / permission / ABAC)
# ------------------------------------------------------------------------------

ROUTE = f"/api/v1/projects/{PROJECT_ID}/risks/{RISK_ID}/acknowledge"


class _Jwks:
    def __init__(self, jwk: dict[str, Any]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]})


@pytest.fixture
def auth_key():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "ack-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    original = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = JWKSClient(
        jwks_url="http://mock-idp/certs",
        ttl_seconds=300.0,
        transport=httpx.MockTransport(_Jwks(jwk).handle_request),
    )
    yield private_key
    app.state.jwks_client = original


def _token(private_key: rsa.RSAPrivateKey, role: str) -> str:
    return jwt.encode(
        {
            "sub": "ack_user",
            "email": "ack_user@manta.local",
            "name": "Ack User",
            "tenant_id": str(TENANT_ID),
            "aud": settings.OIDC_AUDIENCE,
            "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
            "exp": int(time.time()) + 3600,
            "realm_access": {"roles": [role]},
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "ack-key", "alg": "RS256"},
    )


def _response() -> AcknowledgeRiskResponse:
    return AcknowledgeRiskResponse(
        risk_id=RISK_ID,
        project_id=PROJECT_ID,
        status="ACKNOWLEDGED",
        acknowledged_by=USER_ID,
        acknowledged_by_name="Ada Lovelace",
        acknowledged_at=datetime(2026, 12, 5, 10, 0, tzinfo=timezone.utc),
    )


@pytest.mark.asyncio
async def test_route_requires_authentication():
    spy = mock.AsyncMock()
    with mock.patch("app.projects.router.acknowledge_risk", spy):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            response = await client.post(ROUTE)
    assert response.status_code == 401
    spy.assert_not_awaited()


@pytest.mark.asyncio
async def test_route_non_member_is_forbidden(auth_key):
    from app.projects.access import has_tenant_wide_access

    matrix = get_permission_matrix()
    role = next(
        (
            r
            for r in matrix.matrix
            if matrix.is_allowed([r], [Permission.VIEW_PROJECT_DORA])
            and not has_tenant_wide_access({r})
        ),
        None,
    )
    if role is None:
        pytest.skip("No project-scoped role is allowed VIEW_PROJECT_DORA")

    spy = mock.AsyncMock()
    with (
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=False)),
        mock.patch("app.projects.router.acknowledge_risk", spy),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            response = await client.post(
                ROUTE, headers={"Authorization": f"Bearer {_token(auth_key, role)}"}
            )
    assert response.status_code == 403
    assert response.json() == FORBIDDEN_RESPONSE
    spy.assert_not_awaited()


@pytest.mark.asyncio
async def test_route_member_gets_acknowledgement_payload(auth_key):
    spy = mock.AsyncMock(return_value=_response())
    with (
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
        mock.patch("app.projects.router.acknowledge_risk", spy),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            response = await client.post(
                ROUTE,
                headers={"Authorization": f"Bearer {_token(auth_key, 'DEVELOPER')}"},
            )
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ACKNOWLEDGED"
    assert body["acknowledged_by"] == str(USER_ID)
    assert body["acknowledged_by_name"] == "Ada Lovelace"
    assert body["already_acknowledged"] is False
    kwargs = spy.await_args.kwargs
    assert kwargs["project_id"] == PROJECT_ID
    assert kwargs["risk_id"] == RISK_ID
    assert kwargs["current_user"].tenant_id == str(TENANT_ID)
    assert set(kwargs) == {"current_user", "project_id", "risk_id", "request", "payload"}
    assert kwargs["payload"] is None


@pytest.mark.asyncio
async def test_route_forwards_acknowledge_request_body(auth_key):
    response_obj = _response().model_copy(
        update={"audit_reference": "01950000-0000-7000-8000-000000000001"}
    )
    spy = mock.AsyncMock(return_value=response_obj)
    with (
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
        mock.patch("app.projects.router.acknowledge_risk", spy),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            response = await client.post(
                ROUTE,
                json={
                    "remediation_note": "Investigating root cause",
                    "silence_escalation_hours": 24,
                },
                headers={"Authorization": f"Bearer {_token(auth_key, 'DEVELOPER')}"},
            )
    assert response.status_code == 200
    assert response.json()["audit_reference"] == "01950000-0000-7000-8000-000000000001"
    payload = spy.await_args.kwargs["payload"]
    assert payload is not None
    assert payload.remediation_note == "Investigating root cause"
    assert payload.silence_escalation_hours == 24


@pytest.mark.asyncio
async def test_route_rejects_negative_silence_escalation_hours(auth_key):
    spy = mock.AsyncMock()
    with (
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
        mock.patch("app.projects.router.acknowledge_risk", spy),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            response = await client.post(
                ROUTE,
                json={"remediation_note": "Invalid silence", "silence_escalation_hours": -1},
                headers={"Authorization": f"Bearer {_token(auth_key, 'DEVELOPER')}"},
            )
    assert response.status_code == 422
    spy.assert_not_awaited()


@pytest.mark.asyncio
async def test_route_ignores_user_id_supplied_by_client(auth_key):
    spy = mock.AsyncMock(return_value=_response())
    with (
        mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
        mock.patch("app.projects.router.acknowledge_risk", spy),
    ):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            await client.post(
                f"{ROUTE}?acknowledged_by={OTHER_USER_ID}",
                json={"acknowledged_by": str(OTHER_USER_ID)},
                headers={"Authorization": f"Bearer {_token(auth_key, 'DEVELOPER')}"},
            )
    kwargs = spy.await_args.kwargs
    assert str(OTHER_USER_ID) not in json.dumps(
        {k: str(v) for k, v in kwargs.items() if k != "request"}
    )
