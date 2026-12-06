"""SCRUM-510 / SCRUM-552 (TASK-310-3): <5s FCM dispatch, 2-vs-3 incident rule & UnregisteredError token cleanup tests."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import time
from types import SimpleNamespace
import uuid

import pytest

from app.blockers.service import detect_incident_spikes_in_session
from app.db.models.models import Incident, OutboxEvent, Project, Risk
from app.notifications import fcm_push
from app.outbox.consumer import OutboxStreamMessage


class _FakeScalarOneOrNoneResult:
    def __init__(self, value: object | None) -> None:
        self._value = value

    def scalar_one_or_none(self) -> object | None:
        return self._value


class _FakeScalarsResult:
    def __init__(self, items: list[object]) -> None:
        self._items = items

    def scalars(self) -> _FakeScalarsResult:
        return self

    def all(self) -> list[object]:
        return list(self._items)


class _FakeExecuteAllResult:
    def __init__(self, rows: list[object]) -> None:
        self._rows = rows

    def all(self) -> list[object]:
        return list(self._rows)


class _FakeFcmSession:
    """In-memory AsyncSession stub for handle_fcm_push & deactivate_dead_tokens."""

    def __init__(self, *, project: Project | None, active_tokens: list[str]) -> None:
        self.project = project
        self.active_tokens = list(active_tokens)
        self.deactivated_tokens: list[str] = []
        self.statements: list[object] = []

    async def execute(self, stmt: object) -> object:
        self.statements.append(stmt)
        sql = str(stmt)
        if "FROM projects" in sql:
            return _FakeScalarOneOrNoneResult(self.project)
        if "FROM mobile_devices" in sql and sql.lstrip().upper().startswith("SELECT"):
            return _FakeScalarsResult(self.active_tokens)
        if "UPDATE mobile_devices" in sql:
            params = stmt.compile().params
            dead: list[str] = []
            for key, val in params.items():
                if key.startswith("fcm_token") and isinstance(val, (list, tuple, set)):
                    dead.extend(str(t) for t in val)
                elif key.startswith("fcm_token") and isinstance(val, str):
                    dead.append(val)
            for tok in dead:
                if tok in self.active_tokens:
                    self.active_tokens.remove(tok)
                    self.deactivated_tokens.append(tok)
            return SimpleNamespace(rowcount=len(dead))
        return _FakeScalarOneOrNoneResult(None)


class _FakeBlockerMemorySession:
    """Minimal in-memory AsyncSession for 2-vs-3 incident spike evaluation."""

    def __init__(self, *, project: Project, incidents: list[Incident]) -> None:
        self.project = project
        self.incidents = list(incidents)
        self.risks: list[Risk] = []
        self.outbox_events: list[OutboxEvent] = []

    def add(self, obj: object) -> None:
        if isinstance(obj, Risk):
            self.risks.append(obj)
        elif isinstance(obj, OutboxEvent):
            self.outbox_events.append(obj)

    async def flush(self) -> None:
        return None

    async def execute(self, stmt: object) -> object:
        sql = str(stmt)
        if "INSERT INTO risks" in sql:
            params = stmt.compile().params
            row = Risk(
                id=params["id"],
                tenant_id=params["tenant_id"],
                project_id=params["project_id"],
                type=params["type"],
                severity=params["severity"],
                status=params["status"],
                subject_type=params["subject_type"],
                subject_id=params["subject_id"],
                created_at=params["created_at"],
            )
            self.risks.append(row)
            return _FakeScalarOneOrNoneResult(row.id)
        if "FROM projects" in sql:
            return _FakeScalarsResult([self.project])
        if "FROM incidents" in sql:
            params = stmt.compile().params
            start_dt = params.get("started_at_1")
            end_dt = params.get("started_at_2")
            rows = [
                (inc.id, inc.project_id, inc.started_at)
                for inc in self.incidents
                if (start_dt is None or inc.started_at >= start_dt)
                and (end_dt is None or inc.started_at <= end_dt)
            ]
            return _FakeExecuteAllResult(rows)
        if "FROM risks" in sql:
            return _FakeScalarsResult(self.risks)
        return _FakeScalarsResult([])


def _make_outbox_msg(
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    event_type: str,
    data: dict[str, object],
) -> OutboxStreamMessage:
    event_id = uuid.uuid4()
    return OutboxStreamMessage(
        stream_key=f"tenant_stream:{tenant_id}",
        stream_entry_id="1-1",
        event_id=event_id,
        tenant_id=tenant_id,
        event_type=event_type,
        payload={
            "event_id": str(event_id),
            "tenant_id": str(tenant_id),
            "project_id": str(project_id),
            "event_type": event_type,
            "data": data,
        },
        occurred_at="2026-12-06T12:00:00+00:00",
    )


@pytest.mark.asyncio
async def test_fcm_dispatch_under_5s_for_deployment_incident_and_stale_pr(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    project = Project(
        id=project_id,
        tenant_id=tenant_id,
        created_by=uuid.uuid4(),
        name="Payments Core",
        slug="payments-core",
    )
    sent_batches: list[tuple[list[str], fcm_push.PushNotification]] = []

    async def fake_send(
        tokens: list[str], push: fcm_push.PushNotification
    ) -> list[fcm_push.PushResult]:
        sent_batches.append((list(tokens), push))
        return [fcm_push.PushResult(token=t, success=True) for t in tokens]

    monkeypatch.setattr(fcm_push, "ensure_firebase_app", lambda: True)
    monkeypatch.setattr(fcm_push, "send_push_to_tokens", fake_send)

    cases = [
        ("deployment.failed", {"environment": "production"}),
        (
            "risk.detected",
            {"risk_type": "INCIDENT_SPIKE", "incident_count": 3, "window_minutes": 60},
        ),
        (
            "risk.detected",
            {
                "risk_type": "STALE_PR",
                "idle_hours": 52,
                "external_pr_number": 412,
                "pull_request_id": str(uuid.uuid4()),
            },
        ),
    ]

    for event_type, data in cases:
        session = _FakeFcmSession(project=project, active_tokens=["fcm-tok-1"])
        msg = _make_outbox_msg(
            tenant_id=tenant_id, project_id=project_id, event_type=event_type, data=data
        )
        t0 = time.perf_counter()
        outcome = await fcm_push.handle_fcm_push(session, msg)
        elapsed_s = time.perf_counter() - t0
        assert outcome == "sent"
        assert elapsed_s < 5.0, f"FCM dispatch exceeded 5s SLA: {elapsed_s:.3f}s"

    assert len(sent_batches) == 3
    assert [push.data["alert_type"] for _, push in sent_batches] == [
        "DEPLOYMENT_FAILED",
        "INCIDENT_SPIKE",
        "STALE_PR",
    ]


@pytest.mark.asyncio
async def test_fcm_2_vs_3_incident_spike_rule_zero_push_for_two_and_push_for_three(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    now = datetime(2026, 12, 6, 12, 0, 0, tzinfo=timezone.utc)
    project = Project(
        id=project_id,
        tenant_id=tenant_id,
        created_by=uuid.uuid4(),
        name="Checkout API",
        slug="checkout-api",
    )

    pushes_sent: list[fcm_push.PushNotification] = []

    async def fake_send(
        tokens: list[str], push: fcm_push.PushNotification
    ) -> list[fcm_push.PushResult]:
        pushes_sent.append(push)
        return [fcm_push.PushResult(token=t, success=True) for t in tokens]

    monkeypatch.setattr(fcm_push, "ensure_firebase_app", lambda: True)
    monkeypatch.setattr(fcm_push, "send_push_to_tokens", fake_send)

    # 2 incidents within 60 minutes -> zero risks/outbox events -> zero FCM pushes
    incidents_two = [
        Incident(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            project_id=project_id,
            severity="SEV-1",
            started_at=now - timedelta(minutes=10 * (i + 1)),
            created_at=now - timedelta(minutes=10 * (i + 1)),
        )
        for i in range(2)
    ]
    blocker_db_two = _FakeBlockerMemorySession(project=project, incidents=incidents_two)
    stats_two = await detect_incident_spikes_in_session(
        blocker_db_two, tenant_id=tenant_id, now=now, active_projects={project_id: project}
    )
    assert stats_two.spikes_detected == 0
    assert stats_two.outbox_events_staged == 0
    assert len(blocker_db_two.outbox_events) == 0
    assert len(pushes_sent) == 0

    # 3rd incident arrives -> INCIDENT_SPIKE outbox event staged -> FCM push dispatched
    incidents_three = incidents_two + [
        Incident(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            project_id=project_id,
            severity="SEV-1",
            started_at=now - timedelta(minutes=2),
            created_at=now - timedelta(minutes=2),
        )
    ]
    blocker_db_three = _FakeBlockerMemorySession(project=project, incidents=incidents_three)
    stats_three = await detect_incident_spikes_in_session(
        blocker_db_three, tenant_id=tenant_id, now=now, active_projects={project_id: project}
    )
    assert stats_three.spikes_detected == 1
    assert stats_three.outbox_events_staged == 1
    assert len(blocker_db_three.outbox_events) == 1

    staged = blocker_db_three.outbox_events[0]
    fcm_session = _FakeFcmSession(project=project, active_tokens=["fcm-tok-valid"])
    msg = _make_outbox_msg(
        tenant_id=tenant_id,
        project_id=project_id,
        event_type=staged.event_type,
        data=staged.payload.get("data", staged.payload),
    )
    outcome = await fcm_push.handle_fcm_push(fcm_session, msg)
    assert outcome == "sent"
    assert len(pushes_sent) == 1
    assert pushes_sent[0].data["alert_type"] == "INCIDENT_SPIKE"


@pytest.mark.asyncio
async def test_fcm_unregistered_error_automatically_deactivates_dead_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class UnregisteredError(Exception):
        code = "NOT_FOUND"

    class UnavailableError(Exception):
        code = "UNAVAILABLE"

    assert fcm_push.classify_fcm_exception(UnregisteredError("not registered")) == "UNREGISTERED"
    assert fcm_push.classify_fcm_exception(UnavailableError("retry later")) == "UNAVAILABLE"

    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    project = Project(
        id=project_id,
        tenant_id=tenant_id,
        created_by=uuid.uuid4(),
        name="Payments Core",
        slug="payments-core",
    )
    session = _FakeFcmSession(
        project=project,
        active_tokens=["tok-live", "tok-dead-unregistered", "tok-transient-fail"],
    )

    async def fake_send(
        tokens: list[str], push: fcm_push.PushNotification
    ) -> list[fcm_push.PushResult]:
        return [
            fcm_push.PushResult("tok-live", True),
            fcm_push.PushResult(
                "tok-dead-unregistered",
                False,
                fcm_push.classify_fcm_exception(UnregisteredError("unregistered")),
            ),
            fcm_push.PushResult(
                "tok-transient-fail",
                False,
                fcm_push.classify_fcm_exception(UnavailableError("unavailable")),
            ),
        ]

    monkeypatch.setattr(fcm_push, "ensure_firebase_app", lambda: True)
    monkeypatch.setattr(fcm_push, "send_push_to_tokens", fake_send)

    msg = _make_outbox_msg(
        tenant_id=tenant_id,
        project_id=project_id,
        event_type="deployment.failed",
        data={"environment": "production"},
    )
    outcome = await fcm_push.handle_fcm_push(session, msg)
    assert outcome == "sent"
    assert session.deactivated_tokens == ["tok-dead-unregistered"]
    assert "tok-live" in session.active_tokens
    assert "tok-transient-fail" in session.active_tokens
