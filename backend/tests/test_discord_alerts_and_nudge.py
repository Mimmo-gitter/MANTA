"""TASK-425-1: Discord Rich Embeds parallel fan-out, 5-event parity, dedup & /nudge-discord tests."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import time
from types import SimpleNamespace
import uuid

from fastapi import FastAPI
import httpx
from httpx import ASGITransport, AsyncClient
import pytest

from app.auth import permissions as auth_permissions
from app.auth.permissions import Permission
from app.auth.schemas import TokenClaims
from app.db.session import get_tenant_db
from app.discord_mappings import discord_client
from app.notifications import discord_alerts, dispatcher, fcm_push, slack_alerts
from app.outbox.consumer import OutboxStreamConsumer, OutboxStreamMessage
from app.pull_requests import router as pr_router_module, service as pr_service
from app.pull_requests.router import require_reviewer_actions, router as pr_router

TENANT_ID = uuid.uuid4()
PROJECT_ID = uuid.uuid4()
PR_ID = uuid.uuid4()


def _synthetic_bot_token() -> str:
    return ".".join(("MTIzNDU2Nzg5MDEyMzQ1Njc4OQ", "GhIjKl", "testBotTokenPayload0123456789"))


def _make_msg(
    event_type: str,
    data: dict,
    *,
    event_id: uuid.UUID | None = None,
    occurred_at: str = "2026-12-14T12:00:00Z",
) -> OutboxStreamMessage:
    eid = event_id or uuid.uuid4()
    return OutboxStreamMessage(
        stream_key=f"tenant_stream:{TENANT_ID}",
        stream_entry_id="1734177600000-1",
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
        occurred_at=occurred_at,
    )


class _ScalarResult:
    def __init__(self, value: object) -> None:
        self._value = value

    def scalar_one_or_none(self) -> object:
        return self._value


class _FakeSession:
    def __init__(self, results: list[object]) -> None:
        self._results = list(results)

    async def execute(self, _stmt: object, _params: dict | None = None) -> _ScalarResult:
        return _ScalarResult(self._results.pop(0) if self._results else None)

    async def flush(self) -> None:
        return None


class _FakeRedis:
    def __init__(self) -> None:
        self.kv: dict[str, str] = {}
        self.acks: list[str] = []

    async def exists(self, key: str) -> int:
        return 1 if key in self.kv else 0

    async def set(
        self, key: str, value: str, nx: bool = False, ex: int | None = None
    ) -> bool | None:
        if nx and key in self.kv:
            return None
        self.kv[key] = value
        return True

    async def xack(self, _stream: str, _group: str, entry_id: str) -> int:
        self.acks.append(entry_id)
        return 1


# ---------------------------------------------------------------------------
# 1. All 5 Critical Event Types Across Discord, Slack, and FCM
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("event_type", "data", "expected_title", "expected_color", "expected_tokens"),
    [
        (
            "deployment.failed",
            {
                "environment": "production",
                "commit_sha": "abcdef1234567890",
                "failure_reason": "Readiness probe failed",
            },
            "Deployment failed",
            discord_alerts.SEVERITY_COLOR["CRITICAL"],
            ("production", "abcdef123456", "Readiness probe failed"),
        ),
        (
            "risk.detected",
            {
                "risk_type": "STALE_PR",
                "severity": "HIGH",
                "external_pr_number": 77,
                "pr_title": "Add OAuth PKCE",
                "idle_hours": 64,
            },
            "Stale pull request",
            discord_alerts.SEVERITY_COLOR["HIGH"],
            ("#77", "Add OAuth PKCE", "64"),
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
            discord_alerts.SEVERITY_COLOR["CRITICAL"],
            ("4", "60"),
        ),
        (
            "risk.detected",
            {
                "risk_type": "POSSIBLE_SCOPE_CHANGE",
                "severity": "HIGH",
                "issue_key": "SCRUM-651",
                "reason": "Added export billing PDF requirement",
                "verified_by": "llm",
            },
            "Possible scope change",
            discord_alerts.SEVERITY_COLOR["HIGH"],
            ("SCRUM-651", "Added export billing PDF requirement", "llm"),
        ),
        (
            "verification.failed",
            {
                "run_id": str(uuid.uuid4()),
                "pull_request_id": str(PR_ID),
                "commit_sha": "deadbeef12345678",
                "mutation_score": 0.52,
                "failed_stage": "tier_4_mutation",
                "verdict": "VERIFICATION_FAILED",
                "failure_code": "MUTATION_SCORE_BELOW_BASELINE",
                "summary": "Tier-4 mutation score 52.00% below 85.00%.",
            },
            "Verification failed",
            discord_alerts.SEVERITY_COLOR["HIGH"],
            ("tier_4_mutation", "deadbeef1234", "52.00%", "MUTATION_SCORE_BELOW_BASELINE"),
        ),
    ],
)
def test_five_critical_event_types_parity_across_discord_slack_fcm(
    event_type: str,
    data: dict,
    expected_title: str,
    expected_color: int,
    expected_tokens: tuple[str, ...],
) -> None:
    msg = _make_msg(event_type, data)
    embed = discord_alerts.build_embed(msg, "Payments API", PROJECT_ID)
    slack_alert = slack_alerts.build_alert_from_message(msg)
    fcm_push_obj = fcm_push.build_push_from_message(msg, "Payments API")

    assert embed is not None
    assert embed["title"] == expected_title
    assert embed["color"] == expected_color
    assert embed["timestamp"] == "2026-12-14T12:00:00+00:00"
    assert f"/projects/{PROJECT_ID}/dashboard" not in embed["url"]
    if event_type == "deployment.failed":
        assert embed["url"].endswith("/delivery-analytics")
    elif event_type == "verification.failed":
        assert embed["url"].endswith(f"/verification/{data['run_id']}")
    elif data.get("risk_type") == "POSSIBLE_SCOPE_CHANGE":
        assert embed["url"].endswith(f"/scope-creep?project={PROJECT_ID}")
    else:
        assert embed["url"].endswith("/risks-alerts")
    dumped_embed = json.dumps(embed)
    assert "Payments API" in dumped_embed
    for token in expected_tokens:
        assert token in dumped_embed

    assert slack_alert is not None
    assert fcm_push_obj is not None
    assert fcm_push_obj.data["dashboard_url"] == embed["url"]


def test_scope_change_alert_deep_link_includes_project_and_change_id() -> None:
    change_id = str(uuid.uuid4())
    msg = _make_msg(
        "risk.detected",
        {
            "risk_type": "POSSIBLE_SCOPE_CHANGE",
            "severity": "CRITICAL",
            "issue_key": "SCRUM-690",
            "requirement_change_id": change_id,
            "reason": "Expanded PII export scope",
            "verified_by": "llm",
        },
    )
    expected_suffix = f"/scope-creep?project={PROJECT_ID}&change={change_id}"

    embed = discord_alerts.build_embed(msg, "TestDeployMANTA1", PROJECT_ID)
    assert embed is not None
    assert embed["url"].endswith(expected_suffix)

    slack_alert = slack_alerts.build_alert_from_message(msg)
    assert slack_alert is not None
    slack_url = slack_alerts.build_dashboard_url(
        slack_alert.project_id,
        slack_alert.alert_type,
        requirement_change_id=slack_alert.requirement_change_id,
        run_id=slack_alert.run_id,
    )
    assert slack_url.endswith(expected_suffix)

    push = fcm_push.build_push_from_message(msg, "TestDeployMANTA1")
    assert push is not None
    assert push.data["dashboard_url"].endswith(expected_suffix)


@pytest.mark.asyncio
async def test_fcm_handler_dispatches_verification_failed_and_scope_change(monkeypatch) -> None:
    """Regression test: handle_fcm_push must NOT ignore verification.failed or scope change."""
    sent_titles: list[str] = []

    async def fake_tokens(_sess, _tenant_id):
        return ["device-token-1"]

    async def fake_send(_tokens, push):
        sent_titles.append(push.title)
        return [fcm_push.PushResult("device-token-1", True)]

    async def fake_deactivate(_sess, _tenant_id, _results):
        return 0

    monkeypatch.setattr(fcm_push, "ensure_firebase_app", lambda: True)
    monkeypatch.setattr(fcm_push, "list_active_device_tokens", fake_tokens)
    monkeypatch.setattr(fcm_push, "send_push_to_tokens", fake_send)
    monkeypatch.setattr(fcm_push, "deactivate_dead_tokens", fake_deactivate)

    ver_msg = _make_msg(
        "verification.failed",
        {
            "run_id": str(uuid.uuid4()),
            "failed_stage": "tier_4_mutation",
            "commit_sha": "abcdef123456",
            "mutation_score": 0.45,
        },
    )
    scope_msg = _make_msg(
        "risk.detected",
        {
            "risk_type": "POSSIBLE_SCOPE_CHANGE",
            "issue_key": "SCRUM-651",
            "severity": "HIGH",
            "reason": "New endpoint added to AC",
        },
    )

    sess1 = _FakeSession([SimpleNamespace(name="Core API")])
    sess2 = _FakeSession([SimpleNamespace(name="Core API")])
    assert await fcm_push.handle_fcm_push(sess1, ver_msg) == "sent"
    assert await fcm_push.handle_fcm_push(sess2, scope_msg) == "sent"
    assert sent_titles == [
        "Verification failed: Core API",
        "Possible scope change: Core API",
    ]


# ---------------------------------------------------------------------------
# 2. Discord Backoff, Permanent Error & Parallel Fan-Out + Dedup
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_discord_embed_retries_429_and_503_within_5s() -> None:
    attempts = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return httpx.Response(429, headers={"Retry-After": "0.01"}, json={"retry_after": 0.01})
        if attempts == 2:
            return httpx.Response(503, json={})
        return httpx.Response(201, json={"id": "9001"})

    started = time.perf_counter()
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        msg_id = await discord_alerts.post_discord_embed(
            bot_token=_synthetic_bot_token(),
            channel_id="123456789012345678",
            embed={"title": "Test"},
            client=client,
            base_backoff=0.01,
        )
    assert msg_id == "9001"
    assert attempts == 3
    assert time.perf_counter() - started < 5.0


@pytest.mark.asyncio
async def test_discord_permanent_error_is_not_retried() -> None:
    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(403, json={"message": "Missing Permissions"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(discord_alerts.DiscordPermanentError):
            await discord_alerts.post_discord_embed(
                bot_token=_synthetic_bot_token(),
                channel_id="123456789012345678",
                embed={"title": "Test"},
                client=client,
            )
    assert calls == 1


@pytest.mark.asyncio
async def test_parallel_fanout_executes_concurrently_and_serializes_session(monkeypatch) -> None:
    redis = _FakeRedis()
    in_flight_db = 0
    max_concurrent_db = 0

    class _ConcurrentCheckingSession:
        async def execute(self, _stmt: object) -> _ScalarResult:
            nonlocal in_flight_db, max_concurrent_db
            in_flight_db += 1
            max_concurrent_db = max(max_concurrent_db, in_flight_db)
            await asyncio.sleep(0.02)
            in_flight_db -= 1
            return _ScalarResult(SimpleNamespace(name="Core"))

    async def slow_slack(session, _msg):
        await session.execute("SELECT 1")
        await asyncio.sleep(0.20)
        return "sent"

    async def slow_fcm(session, _msg):
        await session.execute("SELECT 1")
        await asyncio.sleep(0.20)
        return "sent"

    async def slow_discord(session, _msg):
        await session.execute("SELECT 1")
        await asyncio.sleep(0.20)
        return "sent"

    monkeypatch.setattr(dispatcher, "handle_slack_alert", slow_slack)
    monkeypatch.setattr(dispatcher, "handle_fcm_push", slow_fcm)
    monkeypatch.setattr(dispatcher, "handle_discord_alert", slow_discord)

    started = time.perf_counter()
    outcomes = await dispatcher.dispatch_notifications(
        _ConcurrentCheckingSession(),  # type: ignore[arg-type]
        _make_msg("verification.failed", {"failed_stage": "tier_4_mutation"}),
        redis_client=redis,
    )
    elapsed = time.perf_counter() - started

    assert outcomes == {"slack": "sent", "fcm": "sent", "discord": "sent"}
    # Three 0.20s I/O operations running in parallel finish well under 0.50s (sequential > 0.66s)
    assert elapsed < 0.50
    # Shared AsyncSession lock guarantees no concurrent DB queries on the underlying connection
    assert max_concurrent_db == 1


@pytest.mark.asyncio
async def test_partial_failure_retry_and_outbox_redelivery_dedup(monkeypatch) -> None:
    redis = _FakeRedis()
    calls = {"slack": 0, "fcm": 0, "discord": 0}
    discord_fail = {"value": True}

    async def fake_slack(_sess, _msg):
        calls["slack"] += 1
        return "sent"

    async def fake_fcm(_sess, _msg):
        calls["fcm"] += 1
        return "sent"

    async def fake_discord(_sess, _msg):
        calls["discord"] += 1
        if discord_fail["value"]:
            raise discord_alerts.DiscordTransientError("503")
        return "sent"

    monkeypatch.setattr(dispatcher, "handle_slack_alert", fake_slack)
    monkeypatch.setattr(dispatcher, "handle_fcm_push", fake_fcm)
    monkeypatch.setattr(dispatcher, "handle_discord_alert", fake_discord)

    msg = _make_msg("verification.failed", {"failed_stage": "tier_4_mutation"})
    with pytest.raises(discord_alerts.DiscordTransientError):
        await dispatcher.dispatch_notifications(None, msg, redis_client=redis)

    discord_fail["value"] = False
    outcomes = await dispatcher.dispatch_notifications(None, msg, redis_client=redis)
    assert outcomes == {"slack": "already_sent", "fcm": "already_sent", "discord": "sent"}
    assert calls == {"slack": 1, "fcm": 1, "discord": 2}

    # Now verify OutboxStreamConsumer suppresses duplicate stream delivery completely
    claimed: set[uuid.UUID] = set()

    class _LedgerSession:
        async def execute(self, _stmt: object, params: dict | None = None) -> _ScalarResult:
            eid = params["event_id"]
            if eid in claimed:
                return _ScalarResult(None)
            claimed.add(eid)
            return _ScalarResult(eid)

    class _Ctx:
        async def __aenter__(self):
            return _LedgerSession()

        async def __aexit__(self, *_a):
            return False

    consumer_redis = _FakeRedis()
    consumer = OutboxStreamConsumer(
        redis_client=consumer_redis,
        tenant_session_factory=lambda _tid: _Ctx(),
        group_name="notification-consumers",
    )
    eid = uuid.uuid4()
    fields = {
        "event_id": str(eid),
        "tenant_id": str(TENANT_ID),
        "event_type": "verification.failed",
        "payload": json.dumps({"project_id": str(PROJECT_ID), "data": {"failed_stage": "tier_4"}}),
        "occurred_at": "2026-12-14T12:00:00Z",
    }
    dispatched = 0

    async def handler(_sess, _m):
        nonlocal dispatched
        dispatched += 1

    r1 = await consumer.process_message(f"tenant_stream:{TENANT_ID}", "1-1", fields, handler)
    r2 = await consumer.process_message(f"tenant_stream:{TENANT_ID}", "1-2", fields, handler)
    assert r1.status == "processed"
    assert r2.status == "duplicate_redis"
    assert dispatched == 1


# ---------------------------------------------------------------------------
# 3. POST /api/v1/pull-requests/{pr_id}/nudge-discord (DM, 50007 Fallback, 422, 403)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_nudge_discord_dm_success_and_50007_channel_fallback(monkeypatch) -> None:
    pr = SimpleNamespace(
        id=PR_ID,
        project_id=PROJECT_ID,
        external_pr_number=19,
        title="Harden verification gate",
    )
    repo = SimpleNamespace(full_name="acme/manta")
    project = SimpleNamespace(
        id=PROJECT_ID,
        name="MANTA Core",
        discord_channel_id="999888777666555444",
    )

    async def fake_context(_db, _tid, _pr_id):
        return pr, repo

    async def fake_mapping(_db, _tid, _login):
        return SimpleNamespace(discord_user_id="111222333444555666")

    async def fake_creds(_db, *, tenant_id):
        return _synthetic_bot_token(), "777666555444333222"

    monkeypatch.setattr(pr_service, "get_pull_request_context", fake_context)
    monkeypatch.setattr(pr_service, "find_discord_mapping_by_login", fake_mapping)
    monkeypatch.setattr(pr_service, "load_discord_guild_credentials", fake_creds)

    # Case A: Bot DM succeeds
    def dm_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/users/@me/channels"):
            assert json.loads(request.content) == {"recipient_id": "111222333444555666"}
            return httpx.Response(200, json={"id": "dm-ch-1"})
        if request.url.path.endswith("/channels/dm-ch-1/messages"):
            body = json.loads(request.content)
            assert "https://github.com/acme/manta/pull/19" in body["content"]
            return httpx.Response(200, json={"id": "msg-dm-1"})
        return httpx.Response(404, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(dm_handler)) as client:
        _, uid, mode, ch_id, msg_id = await pr_service.nudge_reviewer_in_discord(
            _FakeSession([project]),  # type: ignore[arg-type]
            tenant_id=TENANT_ID,
            pr_id=PR_ID,
            reviewer_login="OctoCat",
            http_client=client,
        )
    assert (uid, mode, ch_id, msg_id) == ("111222333444555666", "dm", "dm-ch-1", "msg-dm-1")

    # Case B: Discord 50007 on DM message send -> clean fallback to <@user_id> in project channel
    def fallback_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/users/@me/channels"):
            return httpx.Response(200, json={"id": "dm-ch-1"})
        if request.url.path.endswith("/channels/dm-ch-1/messages"):
            return httpx.Response(
                403,
                json={"message": "Cannot send messages to this user", "code": 50007},
            )
        if request.url.path.endswith("/channels/999888777666555444/messages"):
            body = json.loads(request.content)
            assert body["content"].startswith("<@111222333444555666> ")
            assert body["allowed_mentions"] == {"users": ["111222333444555666"]}
            return httpx.Response(200, json={"id": "msg-fb-2"})
        return httpx.Response(404, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(fallback_handler)) as client:
        _, uid, mode, ch_id, msg_id = await pr_service.nudge_reviewer_in_discord(
            _FakeSession([project]),  # type: ignore[arg-type]
            tenant_id=TENANT_ID,
            pr_id=PR_ID,
            reviewer_login="octocat",
            http_client=client,
        )
    assert (uid, mode, ch_id, msg_id) == (
        "111222333444555666",
        "channel_mention",
        "999888777666555444",
        "msg-fb-2",
    )

    # Case C: Discord 50007 on /users/@me/channels with no project.discord_channel_id -> 409 Conflict
    def dm_create_50007(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            403,
            json={
                "message": "Cannot send messages to this user",
                "code": discord_client.DISCORD_ERROR_CANNOT_DM_USER,
            },
        )

    no_channel_project = SimpleNamespace(id=PROJECT_ID, name="MANTA Core", discord_channel_id=None)
    async with httpx.AsyncClient(transport=httpx.MockTransport(dm_create_50007)) as client:
        with pytest.raises(pr_service.MissingIntegrationError):
            await pr_service.nudge_reviewer_in_discord(
                _FakeSession([no_channel_project]),  # type: ignore[arg-type]
                tenant_id=TENANT_ID,
                pr_id=PR_ID,
                reviewer_login="octocat",
                http_client=client,
            )


@pytest.mark.asyncio
async def test_nudge_discord_unmapped_handle_returns_422_without_calling_discord(
    monkeypatch,
) -> None:
    pr = SimpleNamespace(id=PR_ID, project_id=PROJECT_ID, external_pr_number=19, title="T")
    repo = SimpleNamespace(full_name="acme/manta")

    async def fake_context(_db, _tid, _pr_id):
        return pr, repo

    async def no_mapping(_db, _tid, _login):
        return None

    async def forbidden_discord(**_kwargs):
        raise AssertionError("Discord API must not be called for an unmapped handle")

    monkeypatch.setattr(pr_service, "get_pull_request_context", fake_context)
    monkeypatch.setattr(pr_service, "find_discord_mapping_by_login", no_mapping)
    monkeypatch.setattr(pr_service, "send_discord_user_nudge", forbidden_discord)

    with pytest.raises(pr_service.UnmappedGithubHandleError):
        await pr_service.nudge_reviewer_in_discord(
            _FakeSession([]),  # type: ignore[arg-type]
            tenant_id=TENANT_ID,
            pr_id=PR_ID,
            reviewer_login="ghost-dev",
        )

    app = FastAPI()
    app.include_router(pr_router)
    claims = TokenClaims(sub=str(uuid.uuid4()), tenant_id=str(TENANT_ID), roles=["SCRUM_MASTER"])
    app.dependency_overrides[require_reviewer_actions] = lambda: claims
    app.dependency_overrides[get_tenant_db] = lambda: _FakeSession([])

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(
            f"/api/v1/pull-requests/{PR_ID}/nudge-discord",
            json={"reviewer_github_login": "Ghost-Dev"},
        )
    assert resp.status_code == 422
    detail = resp.json()["detail"]
    assert detail["code"] == "GITHUB_HANDLE_UNMAPPED"
    assert detail["github_login"] == "ghost-dev"


@pytest.mark.asyncio
async def test_handle_discord_alert_outcomes(monkeypatch) -> None:
    m_ignored = _make_msg("deployment.succeeded", {})
    assert await discord_alerts.handle_discord_alert(None, m_ignored) == "ignored"

    m_valid = _make_msg("verification.failed", {"failed_stage": "tier_4"})
    no_channel_proj = SimpleNamespace(id=PROJECT_ID, name="Core", discord_channel_id=None)
    assert (
        await discord_alerts.handle_discord_alert(_FakeSession([no_channel_proj]), m_valid)
        == "no_channel"
    )

    channel_proj = SimpleNamespace(
        id=PROJECT_ID, name="Core", discord_channel_id="123456789012345678"
    )

    async def no_creds(_session, *, tenant_id):
        return None

    async def no_provider_creds(*_args, **_kwargs):
        return None

    monkeypatch.setattr(discord_alerts, "load_discord_guild_credentials", no_creds)
    monkeypatch.setattr(discord_alerts, "load_provider_credentials", no_provider_creds)

    assert (
        await discord_alerts.handle_discord_alert(_FakeSession([channel_proj]), m_valid)
        == "no_token"
    )

    async def has_creds(_session, *, tenant_id):
        return (_synthetic_bot_token(), "123456789012345678")

    monkeypatch.setattr(discord_alerts, "load_discord_guild_credentials", has_creds)

    def mock_post(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"id": "msg-111"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(mock_post)) as client:
        result = await discord_alerts.handle_discord_alert(
            _FakeSession([channel_proj]), m_valid, http_client=client
        )
        assert result == "sent"

    def mock_perm_error(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, json={"message": "Missing Access", "code": 50001})

    async with httpx.AsyncClient(transport=httpx.MockTransport(mock_perm_error)) as client:
        result = await discord_alerts.handle_discord_alert(
            _FakeSession([channel_proj]), m_valid, http_client=client
        )
        assert result == "permanent_failure"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("role", "expected_status"),
    [
        ("DEVELOPER", 403),
        ("SCRUM_MASTER", 200),
        ("DELIVERY_DIRECTOR", 200),
        ("TENANT_ADMIN", 200),
    ],
)
async def test_nudge_discord_rbac_and_route_permission(
    monkeypatch, role: str, expected_status: int
) -> None:
    async def fake_nudge(*_args, **_kwargs):
        return (
            SimpleNamespace(id=PR_ID),
            "111222333444555666",
            "dm",
            "dm-ch-1",
            "msg-dm-1",
        )

    monkeypatch.setattr(pr_router_module, "nudge_reviewer_in_discord", fake_nudge)

    app = FastAPI()
    app.include_router(pr_router)
    claims_payload = {
        "sub": str(uuid.uuid4()),
        "tenant_id": str(TENANT_ID),
        "email": f"{role.lower()}@manta.local",
        "realm_access": {"roles": [role]},
    }

    @app.middleware("http")
    async def inject_claims(request, call_next):
        request.state.claims = claims_payload
        return await call_next(request)

    app.dependency_overrides[get_tenant_db] = lambda: None

    @asynccontextmanager
    async def _no_db(_tid):
        raise OSError("DB offline in RBAC unit test")
        yield

    monkeypatch.setattr(auth_permissions, "get_tenant_db_context", _no_db)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(
            f"/api/v1/pull-requests/{PR_ID}/nudge-discord",
            json={"reviewer_github_login": "octocat"},
        )
    assert resp.status_code == expected_status
    if expected_status == 200:
        body = resp.json()
        assert body["delivery_mode"] == "dm"
        assert body["discord_user_id"] == "111222333444555666"
        assert body["delivered"] is True

    # Confirm the route itself declares REASSIGN_PR_REVIEWER_MOBILE
    paths = {route.path: route for route in pr_router.routes}
    nudge_route = paths["/api/v1/pull-requests/{pr_id}/nudge-discord"]
    required: list[str] = []
    for dep in nudge_route.dependant.dependencies:
        required.extend(getattr(dep.call, "_required_permissions", ()))
    assert Permission.REASSIGN_PR_REVIEWER_MOBILE in required
