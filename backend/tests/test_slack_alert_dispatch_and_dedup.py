"""TASK-309-2 (SCRUM-509 / SCRUM-549): <5s Slack dispatch, payload fields & redelivery dedup."""

from __future__ import annotations

from contextlib import asynccontextmanager
import json
import time
from types import SimpleNamespace
import uuid

import httpx
import pytest

from app.notifications import dispatcher, fcm_push, slack_alerts
from app.outbox.consumer import OutboxStreamConsumer, OutboxStreamMessage

TENANT_ID = uuid.uuid4()
PROJECT_ID = uuid.uuid4()


class _FakeRedis:
    def __init__(self) -> None:
        self.kv: dict[str, str] = {}
        self.acks: list[str] = []

    async def exists(self, key: str) -> int:
        return 1 if key in self.kv else 0

    async def set(
        self,
        key: str,
        value: str,
        nx: bool = False,
        ex: int | None = None,
    ) -> bool | None:
        if nx and key in self.kv:
            return None
        self.kv[key] = value
        return True

    async def xack(self, stream: str, group: str, entry_id: str) -> int:
        self.acks.append(entry_id)
        return 1


class _ScalarResult:
    def __init__(self, value: object) -> None:
        self._value = value

    def scalar_one_or_none(self) -> object:
        return self._value

    def scalar_one(self) -> object:
        return self._value


class _ConsumerSession:
    """AsyncSession stub supporting both OutboxStreamConsumer ledger and Project lookup."""

    def __init__(self, claimed_ids: set[uuid.UUID], project: object) -> None:
        self._claimed_ids = claimed_ids
        self._project = project

    async def execute(self, stmt: object, params: dict | None = None) -> _ScalarResult:
        if params and "event_id" in params:
            event_id = params["event_id"]
            if event_id in self._claimed_ids:
                return _ScalarResult(None)
            self._claimed_ids.add(event_id)
            return _ScalarResult(event_id)
        return _ScalarResult(self._project)

    async def flush(self) -> None:
        return None


def _make_stream_fields(
    event_type: str,
    data: dict,
    *,
    event_id: uuid.UUID | None = None,
) -> tuple[uuid.UUID, dict[str, str]]:
    eid = event_id or uuid.uuid4()
    fields = {
        "event_id": str(eid),
        "tenant_id": str(TENANT_ID),
        "event_type": event_type,
        "payload": json.dumps(
            {
                "event_id": str(eid),
                "event_type": event_type,
                "tenant_id": str(TENANT_ID),
                "project_id": str(PROJECT_ID),
                "data": data,
            }
        ),
        "occurred_at": "2026-12-03T12:00:00+00:00",
    }
    return eid, fields


def _make_msg(
    event_type: str, data: dict, *, event_id: uuid.UUID | None = None
) -> OutboxStreamMessage:
    eid = event_id or uuid.uuid4()
    return OutboxStreamMessage(
        stream_key=f"tenant_stream:{TENANT_ID}",
        stream_entry_id="1733227200000-1",
        event_id=eid,
        tenant_id=TENANT_ID,
        event_type=event_type,
        payload={
            "event_id": str(eid),
            "event_type": event_type,
            "tenant_id": str(TENANT_ID),
            "project_id": str(PROJECT_ID),
            "data": data,
        },
        occurred_at="2026-12-03T12:00:00+00:00",
    )


# ------------------------------------------------------------------------------
# Scenario 1: <5s Slack Block Kit dispatch & required payload metadata
# ------------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("event_type", "data", "expected_title", "expected_severity", "expected_tokens"),
    [
        (
            "deployment.failed",
            {
                "environment": "production",
                "commit_sha": "abcdef1234567890",
                "failure_reason": "Health probe timeout",
            },
            "Deployment failed",
            "CRITICAL",
            ("production", "abcdef123456", "Health probe timeout"),
        ),
        (
            "risk.detected",
            {
                "risk_type": "STALE_PR",
                "severity": "HIGH",
                "external_pr_number": 42,
                "idle_hours": 60,
            },
            "Stale pull request",
            "HIGH",
            ("#42", "Idle hours", "60"),
        ),
        (
            "risk.detected",
            {
                "risk_type": "INCIDENT_SPIKE",
                "severity": "CRITICAL",
                "incident_count": 4,
                "window_minutes": 60,
            },
            "Incident spike",
            "CRITICAL",
            ("Incidents", "4", "Window (min)", "60"),
        ),
    ],
)
async def test_slack_block_kit_dispatch_within_5s_and_required_payload_fields(
    monkeypatch: pytest.MonkeyPatch,
    event_type: str,
    data: dict,
    expected_title: str,
    expected_severity: str,
    expected_tokens: tuple[str, ...],
) -> None:
    project = SimpleNamespace(name="Core Payments", slack_channel_id="C0987654321")
    session = _ConsumerSession(set(), project)
    captured_requests: list[tuple[httpx.Request, dict]] = []

    def slack_transport(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_requests.append((request, body))
        # Simulate one transient 429 on first attempt to verify <5s retry budget
        if len(captured_requests) == 1:
            return httpx.Response(429, headers={"Retry-After": "0"}, json={"ok": False})
        return httpx.Response(200, json={"ok": True, "ts": "1733227200.000100"})

    async def fake_creds(*_args, **_kwargs) -> str:
        return "xoxb-manta-test-token"

    monkeypatch.setattr(slack_alerts, "load_provider_credentials", fake_creds)
    monkeypatch.setattr(slack_alerts, "BASE_BACKOFF_SECONDS", 0.001)

    started = time.monotonic()
    async with httpx.AsyncClient(transport=httpx.MockTransport(slack_transport)) as client:
        outcome = await slack_alerts.handle_slack_alert(
            session,
            _make_msg(event_type, data),
            http_client=client,
        )
    elapsed = time.monotonic() - started

    assert outcome == "sent"
    assert elapsed < slack_alerts.DELIVERY_DEADLINE_SECONDS
    assert len(captured_requests) == 2

    req, payload = captured_requests[-1]
    assert req.url == httpx.URL(slack_alerts.SLACK_POST_MESSAGE_URL)
    assert req.headers["authorization"] == "Bearer xoxb-manta-test-token"
    assert payload["channel"] == "C0987654321"
    assert expected_severity in payload["text"]
    assert expected_title in payload["text"]

    blocks_json = json.dumps(payload["blocks"])
    assert "Core Payments" in blocks_json
    assert expected_severity in blocks_json
    expected_alert_type = (
        "DEPLOYMENT_FAILED"
        if event_type == "deployment.failed"
        else str(data.get("risk_type") or "")
    )
    assert slack_alerts.build_dashboard_url(PROJECT_ID, expected_alert_type) in blocks_json
    assert f"/projects/{PROJECT_ID}/dashboard" not in blocks_json
    for token in expected_tokens:
        assert token in blocks_json


# ------------------------------------------------------------------------------
# Scenario 2: Channel resolution & missing configuration guards
# ------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_slack_channel_resolution_and_missing_config_guards(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    http_calls: list[httpx.Request] = []

    def fail_if_called(request: httpx.Request) -> httpx.Response:
        http_calls.append(request)
        return httpx.Response(200, json={"ok": True})

    async with httpx.AsyncClient(transport=httpx.MockTransport(fail_if_called)) as client:
        # 1. Missing project -> no_channel
        s_missing = _ConsumerSession(set(), None)
        assert (
            await slack_alerts.handle_slack_alert(
                s_missing,
                _make_msg("deployment.failed", {"environment": "production"}),
                http_client=client,
            )
            == "no_channel"
        )

        # 2. Project without slack_channel_id -> no_channel
        s_no_chan = _ConsumerSession(set(), SimpleNamespace(name="Core", slack_channel_id=None))
        assert (
            await slack_alerts.handle_slack_alert(
                s_no_chan,
                _make_msg("deployment.failed", {"environment": "production"}),
                http_client=client,
            )
            == "no_channel"
        )

        # 3. Project has channel, but tenant has no Slack bot token -> no_token
        monkeypatch.setattr(
            slack_alerts, "load_provider_credentials", lambda *a, **kw: _async_none()
        )
        s_no_tok = _ConsumerSession(
            set(), SimpleNamespace(name="Core", slack_channel_id="C0123456789")
        )
        assert (
            await slack_alerts.handle_slack_alert(
                s_no_tok,
                _make_msg("deployment.failed", {"environment": "production"}),
                http_client=client,
            )
            == "no_token"
        )

    assert http_calls == []


async def _async_none() -> None:
    return None


# ------------------------------------------------------------------------------
# Scenario 3: Single Slack post under simulated outbox consumer redelivery
# ------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_single_slack_post_under_redis_and_db_redelivery(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis = _FakeRedis()
    ledger: set[uuid.UUID] = set()
    project = SimpleNamespace(name="Core Payments", slack_channel_id="C0123456789")
    slack_posts: list[dict] = []

    def slack_transport(request: httpx.Request) -> httpx.Response:
        slack_posts.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"ok": True, "ts": "1733227200.000200"})

    async def fake_creds(*_args, **_kwargs) -> str:
        return "xoxb-dedup-token"

    monkeypatch.setattr(slack_alerts, "load_provider_credentials", fake_creds)

    @asynccontextmanager
    async def session_factory(_tenant_id: uuid.UUID):
        yield _ConsumerSession(ledger, project)

    consumer = OutboxStreamConsumer(
        redis_client=redis,
        tenant_session_factory=session_factory,
        group_name="notification-consumers",
    )

    event_id, fields = _make_stream_fields(
        "risk.detected",
        {
            "risk_type": "STALE_PR",
            "severity": "HIGH",
            "external_pr_number": 19,
            "idle_hours": 52,
        },
    )
    stream = f"tenant_stream:{TENANT_ID}"

    async with httpx.AsyncClient(transport=httpx.MockTransport(slack_transport)) as client:

        async def handler(session, msg):
            return await slack_alerts.handle_slack_alert(session, msg, http_client=client)

        # 1. Initial delivery -> processed & posted once
        r1 = await consumer.process_message(stream, "1-1", fields, handler)
        assert r1.status == "processed"
        assert len(slack_posts) == 1

        # 2. Simulated outbox consumer redelivery (Tier-1 Redis dedup) -> still 1 Slack post
        r2 = await consumer.process_message(stream, "1-1", fields, handler)
        assert r2.status == "duplicate_redis"
        assert len(slack_posts) == 1

        # 3. Simulated Redis eviction + redelivery (Tier-2 DB ledger dedup) -> still 1 Slack post
        redis.kv.clear()
        r3 = await consumer.process_message(stream, "1-2", fields, handler)
        assert r3.status == "duplicate_postgres"
        assert len(slack_posts) == 1
        assert event_id in ledger


@pytest.mark.asyncio
async def test_single_slack_post_when_fcm_fails_and_consumer_retries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    redis = _FakeRedis()
    project = SimpleNamespace(name="Core Payments", slack_channel_id="C0123456789")
    session = _ConsumerSession(set(), project)
    slack_posts: list[dict] = []
    fcm_attempts = {"count": 0}

    def slack_transport(request: httpx.Request) -> httpx.Response:
        slack_posts.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"ok": True, "ts": "1733227200.000300"})

    async def fake_creds(*_args, **_kwargs) -> str:
        return "xoxb-partial-retry"

    async def flaky_fcm(_session, _msg) -> str:
        fcm_attempts["count"] += 1
        if fcm_attempts["count"] == 1:
            raise fcm_push.FcmTransientError("FCM transient outage")
        return "sent"

    monkeypatch.setattr(slack_alerts, "load_provider_credentials", fake_creds)
    monkeypatch.setattr(dispatcher, "handle_fcm_push", flaky_fcm)

    msg = _make_msg(
        "deployment.failed", {"environment": "production", "commit_sha": "deadbeef1234"}
    )

    async with httpx.AsyncClient(transport=httpx.MockTransport(slack_transport)) as client:
        orig_handler = dispatcher.handle_slack_alert

        async def wired_slack(sess, m):
            return await slack_alerts.handle_slack_alert(sess, m, http_client=client)

        monkeypatch.setattr(dispatcher, "handle_slack_alert", wired_slack)
        try:
            # Attempt 1: Slack succeeds, FCM fails transiently
            with pytest.raises(fcm_push.FcmTransientError):
                await dispatcher.dispatch_notifications(session, msg, redis_client=redis)

            # Attempt 2 (redelivery): Slack is skipped via notif:sent marker; FCM succeeds
            outcomes = await dispatcher.dispatch_notifications(session, msg, redis_client=redis)
        finally:
            monkeypatch.setattr(dispatcher, "handle_slack_alert", orig_handler)

    assert len(slack_posts) == 1
    assert fcm_attempts["count"] == 2
    assert outcomes["slack"] == "already_sent"
    assert outcomes["fcm"] == "sent"
