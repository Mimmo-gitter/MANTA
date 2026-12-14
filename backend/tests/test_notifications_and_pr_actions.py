"""TASK-309-1 / 310-1 / 312-1 / 314-2: offline tests (fakes only, no database needed)."""

import asyncio
import base64
import json
from types import SimpleNamespace
import uuid

from fastapi import FastAPI
import httpx
from httpx import ASGITransport, AsyncClient
import pytest

from app.adr import extraction
from app.auth.permissions import Permission, get_permission_matrix
from app.auth.schemas import TokenClaims
from app.db.session import get_tenant_db
from app.notifications import dispatcher, fcm_push, slack_alerts
from app.outbox.consumer import OutboxStreamConsumer, OutboxStreamMessage
from app.pull_requests import router as pr_router_module
from app.pull_requests import service as pr_service
from app.pull_requests.router import require_reviewer_actions, router as pr_router

TENANT_ID = uuid.uuid4()
PROJECT_ID = uuid.uuid4()


def make_message(
    event_type: str, data: dict, event_id: uuid.UUID | None = None
) -> OutboxStreamMessage:
    event_id = event_id or uuid.uuid4()
    return OutboxStreamMessage(
        stream_key=f"tenant_stream:{TENANT_ID}",
        stream_entry_id="1-1",
        event_id=event_id,
        tenant_id=TENANT_ID,
        event_type=event_type,
        payload={
            "event_id": str(event_id),
            "event_type": event_type,
            "tenant_id": str(TENANT_ID),
            "project_id": str(PROJECT_ID),
            "data": data,
        },
        occurred_at="2026-12-02T10:00:00+00:00",
    )


# ---------------------------------------------------------------- TASK-309-1 (Slack)


def test_alert_mapping_for_three_event_types():
    failed = slack_alerts.build_alert_from_message(
        make_message(
            "deployment.failed",
            {"environment": "production", "commit_sha": "abcdef1234567890"},
        )
    )
    stale = slack_alerts.build_alert_from_message(
        make_message(
            "risk.detected",
            {
                "risk_type": "STALE_PR",
                "severity": "HIGH",
                "external_pr_number": 7,
                "idle_hours": 60,
            },
        )
    )
    spike = slack_alerts.build_alert_from_message(
        make_message(
            "risk.detected",
            {
                "risk_type": "INCIDENT_SPIKE",
                "severity": "CRITICAL",
                "incident_count": 3,
            },
        )
    )
    assert failed.alert_type == "DEPLOYMENT_FAILED"
    assert stale.alert_type == "STALE_PR"
    assert spike.alert_type == "INCIDENT_SPIKE"
    assert slack_alerts.build_alert_from_message(make_message("risk.resolved", {})) is None


def test_block_kit_contains_project_severity_and_dashboard_link():
    alert = slack_alerts.build_alert_from_message(
        make_message("deployment.failed", {"environment": "prod"})
    )
    url = slack_alerts.build_dashboard_url(PROJECT_ID)
    blocks = slack_alerts.build_slack_blocks(alert, "Payments API", url)
    dumped = json.dumps(blocks)
    assert "Payments API" in dumped
    assert "CRITICAL" in dumped
    assert url in dumped
    assert blocks[0]["type"] == "header"


@pytest.mark.asyncio
async def test_slack_backoff_retries_rate_limit_then_succeeds():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if len(calls) == 1:
            return httpx.Response(429, headers={"Retry-After": "0"}, json={"ok": False})
        return httpx.Response(200, json={"ok": True, "ts": "1.2"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        ts = await slack_alerts.post_slack_message(
            bot_token="xoxb-test",
            channel="C0123456789",
            text="hi",
            client=client,
            base_backoff=0.001,
        )
    assert ts == "1.2"
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_slack_permanent_error_is_not_retried():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(200, json={"ok": False, "error": "channel_not_found"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(slack_alerts.SlackPermanentError):
            await slack_alerts.post_slack_message(
                bot_token="xoxb-test", channel="C0123456789", text="hi", client=client
            )
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_slack_gives_up_with_transient_error_inside_deadline():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, json={})

    loop = asyncio.get_event_loop()
    started = loop.time()
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(slack_alerts.SlackTransientError):
            await slack_alerts.post_slack_message(
                bot_token="xoxb-test", channel="C0123456789", text="hi", client=client
            )
    assert loop.time() - started < 5.0


class _ScalarResult:
    def __init__(self, value):
        self.value = value

    def scalar_one_or_none(self):
        return self.value

    def scalar_one(self):
        return self.value

    def scalars(self):
        return SimpleNamespace(all=lambda: self.value)


class _FakeSession:
    def __init__(self, results):
        self.results = list(results)
        self.statements = []

    async def execute(self, stmt):
        self.statements.append(stmt)
        return self.results.pop(0)

    async def flush(self):
        return None


@pytest.mark.asyncio
async def test_slack_handler_skips_when_project_has_no_channel():
    project = SimpleNamespace(name="P", slack_channel_id=None)
    session = _FakeSession([_ScalarResult(project)])
    outcome = await slack_alerts.handle_slack_alert(session, make_message("deployment.failed", {}))
    assert outcome == "no_channel"


@pytest.mark.asyncio
async def test_slack_handler_sends_block_kit_message(monkeypatch):
    project = SimpleNamespace(name="Payments API", slack_channel_id="C0123456789")
    session = _FakeSession([_ScalarResult(project)])
    sent = {}

    async def fake_token(*args, **kwargs):
        return "xoxb-secret"

    async def fake_post(**kwargs):
        sent.update(kwargs)
        return "1.0"

    monkeypatch.setattr(slack_alerts, "load_provider_credentials", fake_token)
    monkeypatch.setattr(slack_alerts, "post_slack_message", fake_post)

    outcome = await slack_alerts.handle_slack_alert(
        session, make_message("deployment.failed", {"environment": "production"})
    )
    assert outcome == "sent"
    assert sent["channel"] == "C0123456789"
    assert sent["bot_token"] == "xoxb-secret"
    assert "Payments API" in json.dumps(sent["blocks"])


# ---------------------------------------------------------------- TASK-310-1 (FCM)


def test_push_rules_for_three_triggers():
    failed = fcm_push.build_push_from_message(make_message("deployment.failed", {}), "P")
    spike = fcm_push.build_push_from_message(
        make_message(
            "risk.detected",
            {"risk_type": "INCIDENT_SPIKE", "incident_count": 3, "window_minutes": 60},
        ),
        "P",
    )
    fresh_pr = fcm_push.build_push_from_message(
        make_message("risk.detected", {"risk_type": "STALE_PR", "idle_hours": 47}), "P"
    )
    old_pr = fcm_push.build_push_from_message(
        make_message(
            "risk.detected",
            {"risk_type": "STALE_PR", "idle_hours": 49, "external_pr_number": 5},
        ),
        "P",
    )
    assert failed is not None and failed.data["alert_type"] == "DEPLOYMENT_FAILED"
    assert spike is not None and "3 incidents" in spike.body
    assert fresh_pr is None
    assert old_pr is not None and old_pr.data["alert_type"] == "STALE_PR"


def test_firebase_error_classification():
    class UnregisteredError(Exception):
        code = "NOT_FOUND"

    class UnavailableError(Exception):
        code = "UNAVAILABLE"

    assert fcm_push.classify_fcm_exception(None) is None
    assert fcm_push.classify_fcm_exception(UnregisteredError()) == "UNREGISTERED"
    assert fcm_push.classify_fcm_exception(UnavailableError()) == "UNAVAILABLE"


@pytest.mark.asyncio
async def test_fcm_handler_deactivates_dead_tokens(monkeypatch):
    project = SimpleNamespace(name="P")
    session = _FakeSession([_ScalarResult(project)])
    deactivated = {}

    async def fake_tokens(sess, tenant_id):
        return ["tok-a", "tok-b", "tok-c"]

    async def fake_send(tokens, push):
        return [
            fcm_push.PushResult("tok-a", True),
            fcm_push.PushResult("tok-b", False, "UNREGISTERED"),
            fcm_push.PushResult("tok-c", True),
        ]

    async def fake_deactivate(sess, tenant_id, results):
        deactivated["tokens"] = [r.token for r in results if not r.success]
        return 1

    monkeypatch.setattr(fcm_push, "ensure_firebase_app", lambda: True)
    monkeypatch.setattr(fcm_push, "list_active_device_tokens", fake_tokens)
    monkeypatch.setattr(fcm_push, "send_push_to_tokens", fake_send)
    monkeypatch.setattr(fcm_push, "deactivate_dead_tokens", fake_deactivate)

    outcome = await fcm_push.handle_fcm_push(session, make_message("deployment.failed", {}))
    assert outcome == "sent"
    assert deactivated["tokens"] == ["tok-b"]


@pytest.mark.asyncio
async def test_deactivate_dead_tokens_only_touches_invalid_tokens():
    session = _FakeSession([SimpleNamespace(rowcount=2)])
    results = [
        fcm_push.PushResult("ok", True),
        fcm_push.PushResult("dead", False, "UNREGISTERED"),
        fcm_push.PushResult("bad", False, "INVALID_ARGUMENT"),
        fcm_push.PushResult("flaky", False, "UNAVAILABLE"),
    ]
    count = await fcm_push.deactivate_dead_tokens(session, TENANT_ID, results)
    assert count == 2
    params = session.statements[0].compile().params
    flat = json.dumps({k: str(v) for k, v in params.items()})
    assert "dead" in flat and "bad" in flat and "flaky" not in flat


@pytest.mark.asyncio
async def test_fcm_handler_without_credentials_does_nothing(monkeypatch):
    session = _FakeSession([_ScalarResult(SimpleNamespace(name="P"))])
    monkeypatch.setattr(fcm_push, "ensure_firebase_app", lambda: False)
    outcome = await fcm_push.handle_fcm_push(session, make_message("deployment.failed", {}))
    assert outcome == "no_credentials"


# ------------------------------------------------ dispatcher + consumer redelivery dedup


class _FakeRedis:
    def __init__(self):
        self.kv = {}
        self.acks = []

    async def exists(self, key):
        return 1 if key in self.kv else 0

    async def set(self, key, value, nx=False, ex=None):
        if nx and key in self.kv:
            return None
        self.kv[key] = value
        return True

    async def xack(self, stream, group, entry_id):
        self.acks.append(entry_id)
        return 1


@pytest.mark.asyncio
async def test_dispatcher_does_not_resend_a_channel_that_already_succeeded(monkeypatch):
    redis = _FakeRedis()
    calls = {"slack": 0, "fcm": 0}
    fcm_should_fail = {"value": True}

    async def fake_slack(session, msg):
        calls["slack"] += 1
        return "sent"

    async def fake_fcm(session, msg):
        calls["fcm"] += 1
        if fcm_should_fail["value"]:
            raise fcm_push.FcmTransientError("down")
        return "sent"

    monkeypatch.setattr(dispatcher, "handle_slack_alert", fake_slack)
    monkeypatch.setattr(dispatcher, "handle_fcm_push", fake_fcm)

    async def fake_discord(session, msg):
        return "ignored"

    monkeypatch.setattr(dispatcher, "handle_discord_alert", fake_discord)
    msg = make_message("deployment.failed", {})

    with pytest.raises(fcm_push.FcmTransientError):
        await dispatcher.dispatch_notifications(None, msg, redis_client=redis)
    fcm_should_fail["value"] = False
    outcomes = await dispatcher.dispatch_notifications(None, msg, redis_client=redis)

    assert calls == {"slack": 1, "fcm": 2}
    assert outcomes["slack"] == "already_sent"
    assert outcomes["fcm"] == "sent"


class _SessionContext:
    def __init__(self, claimed_ids):
        self.claimed_ids = claimed_ids

    async def __aenter__(self):
        return _LedgerSession(self.claimed_ids)

    async def __aexit__(self, *exc):
        return False


class _LedgerSession:
    def __init__(self, claimed_ids):
        self.claimed_ids = claimed_ids

    async def execute(self, stmt, params=None):
        event_id = params["event_id"]
        if event_id in self.claimed_ids:
            return _ScalarResult(None)
        self.claimed_ids.add(event_id)
        return _ScalarResult(event_id)


@pytest.mark.asyncio
async def test_redelivered_outbox_event_is_notified_only_once():
    redis = _FakeRedis()
    ledger: set = set()
    consumer = OutboxStreamConsumer(
        redis_client=redis,
        tenant_session_factory=lambda tenant_id: _SessionContext(ledger),
        group_name="notification-consumers",
    )
    event_id = uuid.uuid4()
    fields = {
        "event_id": str(event_id),
        "tenant_id": str(TENANT_ID),
        "event_type": "deployment.failed",
        "payload": json.dumps({"data": {}, "project_id": str(PROJECT_ID)}),
        "occurred_at": "2026-12-02T10:00:00+00:00",
    }
    handled = []

    async def handler(session, msg):
        handled.append(msg.event_id)

    stream = f"tenant_stream:{TENANT_ID}"
    first = await consumer.process_message(stream, "1-1", fields, handler)
    second = await consumer.process_message(stream, "1-2", fields, handler)

    assert first.status == "processed"
    assert second.status == "duplicate_redis"
    assert handled == [event_id]


# ---------------------------------------------------------------- TASK-312-1 (PR actions)


def test_reviewer_actions_permission_matrix():
    matrix = get_permission_matrix()
    perm = Permission.REASSIGN_PR_REVIEWER_MOBILE
    assert matrix.is_allowed(["DEVELOPER"], [perm]) is False
    for role in ("SCRUM_MASTER", "DELIVERY_DIRECTOR", "TENANT_ADMIN"):
        assert matrix.is_allowed([role], [perm]) is True


def test_both_pr_routes_require_reassign_permission():
    paths = {route.path: route for route in pr_router.routes}
    assert "/api/v1/pull-requests/{pr_id}/reassign-reviewer" in paths
    assert "/api/v1/pull-requests/{pr_id}/nudge-slack" in paths
    assert "/api/v1/pull-requests/{pr_id}/nudge-discord" in paths
    for route in paths.values():
        required = []
        for dep in route.dependant.dependencies:
            required.extend(getattr(dep.call, "_required_permissions", ()))
        assert Permission.REASSIGN_PR_REVIEWER_MOBILE in required


@pytest.mark.asyncio
async def test_nudge_with_unmapped_handle_returns_clear_error(monkeypatch):
    async def fake_nudge(*args, **kwargs):
        raise pr_service.UnmappedGithubHandleError("octocat")

    monkeypatch.setattr(pr_router_module, "nudge_reviewer_in_slack", fake_nudge)

    app = FastAPI()
    app.include_router(pr_router)
    claims = TokenClaims(sub=str(uuid.uuid4()), tenant_id=str(TENANT_ID), roles=["SCRUM_MASTER"])
    app.dependency_overrides[require_reviewer_actions] = lambda: claims
    app.dependency_overrides[get_tenant_db] = lambda: None

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post(
            f"/api/v1/pull-requests/{uuid.uuid4()}/nudge-slack",
            json={"reviewer_github_login": "OctoCat"},
        )
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail["code"] == "GITHUB_HANDLE_UNMAPPED"
    assert detail["github_login"] == "octocat"


@pytest.mark.asyncio
async def test_nudge_service_makes_no_slack_call_for_unmapped_handle(monkeypatch):
    pr = SimpleNamespace(id=uuid.uuid4(), project_id=PROJECT_ID, external_pr_number=3, title="T")
    repo = SimpleNamespace(full_name="acme/api")

    async def fake_context(db, tenant_id, pr_id):
        return pr, repo

    async def no_mapping(db, tenant_id, login):
        return None

    async def forbidden_slack(**kwargs):
        raise AssertionError("Slack must not be called for an unmapped handle")

    monkeypatch.setattr(pr_service, "get_pull_request_context", fake_context)
    monkeypatch.setattr(pr_service, "find_mapping_by_login", no_mapping)
    monkeypatch.setattr(pr_service, "post_slack_message", forbidden_slack)

    with pytest.raises(pr_service.UnmappedGithubHandleError):
        await pr_service.nudge_reviewer_in_slack(
            None, tenant_id=TENANT_ID, pr_id=pr.id, reviewer_login="octocat"
        )


@pytest.mark.asyncio
async def test_nudge_service_sends_dm_to_mapped_slack_user(monkeypatch):
    pr = SimpleNamespace(
        id=uuid.uuid4(), project_id=PROJECT_ID, external_pr_number=3, title="Fix bug"
    )
    repo = SimpleNamespace(full_name="acme/api")
    sent = {}

    async def fake_context(db, tenant_id, pr_id):
        return pr, repo

    async def mapping(db, tenant_id, login):
        return SimpleNamespace(slack_user_id="U01ABC2DEF3")

    async def token(*args, **kwargs):
        return "xoxb-secret"

    async def fake_post(**kwargs):
        sent.update(kwargs)
        return "1.0"

    monkeypatch.setattr(pr_service, "get_pull_request_context", fake_context)
    monkeypatch.setattr(pr_service, "find_mapping_by_login", mapping)
    monkeypatch.setattr(pr_service, "load_provider_credentials", token)
    monkeypatch.setattr(pr_service, "post_slack_message", fake_post)

    _, slack_user = await pr_service.nudge_reviewer_in_slack(
        None, tenant_id=TENANT_ID, pr_id=pr.id, reviewer_login="octocat"
    )
    assert slack_user == "U01ABC2DEF3"
    assert sent["channel"] == "U01ABC2DEF3"
    assert "https://github.com/acme/api/pull/3" in sent["text"]


@pytest.mark.asyncio
async def test_reassign_reviewer_calls_github_add_and_remove(monkeypatch):
    pr = SimpleNamespace(
        id=uuid.uuid4(),
        project_id=PROJECT_ID,
        external_pr_number=9,
        integration_id=None,
        review_requested_at=None,
    )
    repo = SimpleNamespace(full_name="acme/api", integration_id=None)
    requests = []

    async def fake_context(db, tenant_id, pr_id):
        return pr, repo

    async def token(*args, **kwargs):
        return "ghp_secret"

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append((request.method, str(request.url), json.loads(request.content)))
        return httpx.Response(201 if request.method == "POST" else 200, json={})

    monkeypatch.setattr(pr_service, "get_pull_request_context", fake_context)
    monkeypatch.setattr(pr_service, "load_provider_credentials", token)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        _, added, removed = await pr_service.reassign_reviewer(
            _FakeSession([]),
            tenant_id=TENANT_ID,
            pr_id=pr.id,
            new_reviewer="alice",
            remove_reviewer="bob",
            http_client=client,
        )
    assert (added, removed) == ("alice", "bob")
    assert requests[0][0] == "POST" and requests[0][2] == {"reviewers": ["alice"]}
    assert requests[1][0] == "DELETE" and requests[1][2] == {"reviewers": ["bob"]}
    assert requests[0][1].endswith("/repos/acme/api/pulls/9/requested_reviewers")
    assert pr.review_requested_at is not None


@pytest.mark.asyncio
async def test_reassign_reviewer_maps_github_failure(monkeypatch):
    pr = SimpleNamespace(
        id=uuid.uuid4(),
        project_id=PROJECT_ID,
        external_pr_number=9,
        integration_id=None,
    )
    repo = SimpleNamespace(full_name="acme/api", integration_id=None)

    async def fake_context(db, tenant_id, pr_id):
        return pr, repo

    async def token(*args, **kwargs):
        return "ghp_secret"

    monkeypatch.setattr(pr_service, "get_pull_request_context", fake_context)
    monkeypatch.setattr(pr_service, "load_provider_credentials", token)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(422, json={"message": "not a collaborator"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(pr_service.GithubApiError):
            await pr_service.reassign_reviewer(
                _FakeSession([]),
                tenant_id=TENANT_ID,
                pr_id=pr.id,
                new_reviewer="alice",
                http_client=client,
            )


# ---------------------------------------------------------------- TASK-314-2 (ADR extraction)


def test_adr_path_filter():
    assert extraction.is_adr_path("docs/adr/0001-use-postgres.md")
    assert not extraction.is_adr_path("docs/adr/README.md")
    assert not extraction.is_adr_path("docs/adr/sub/0002.md")
    assert not extraction.is_adr_path("docs/other/0001.md")
    assert not extraction.is_adr_path("docs/adr/0001.txt")


def test_push_payload_detection():
    touching = {"commits": [{"added": ["docs/adr/0003-cache.md"], "modified": []}]}
    other = {"commits": [{"added": ["src/app.py"], "modified": ["README.md"]}]}
    assert extraction.push_touches_adr_files(touching) is True
    assert extraction.push_touches_adr_files(other) is False
    assert extraction.push_touches_adr_files({}) is False


def test_draft_title_hides_raw_heading():
    markdown = "# Secret customer Acme migration\n\nDecision..."
    digest = extraction.compute_content_hash(markdown)
    title = extraction.draft_title_for_hash(digest)
    assert "Acme" not in title
    assert digest[:8] in title
    assert extraction.compute_content_hash(markdown) == digest


@pytest.mark.asyncio
async def test_fetch_adr_files_reads_only_adr_markdown():
    contents = {
        "docs/adr/0001-a.md": "# A\nbody",
        "docs/adr/0002-b.md": "# B\nbody",
    }

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "/commits/main" in url:
            return httpx.Response(200, json={"sha": "a" * 40})
        if "/git/trees/" in url:
            tree = [
                {"type": "blob", "path": "docs/adr/0001-a.md", "size": 10},
                {"type": "blob", "path": "docs/adr/README.md", "size": 10},
                {"type": "blob", "path": "docs/adr/0002-b.md", "size": 10},
                {"type": "blob", "path": "src/main.py", "size": 10},
            ]
            return httpx.Response(200, json={"tree": tree})
        for path, text in contents.items():
            if f"/contents/{path}" in url:
                encoded = base64.b64encode(text.encode()).decode()
                return httpx.Response(200, json={"encoding": "base64", "content": encoded})
        return httpx.Response(404, json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        sha, files = await extraction.fetch_adr_files_from_github(
            token="ghp_x", repo_full_name="acme/api", branch="main", http_client=client
        )
    assert sha == "a" * 40
    assert [path for path, _ in files] == ["docs/adr/0001-a.md", "docs/adr/0002-b.md"]
