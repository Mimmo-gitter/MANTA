"""TASK-403-2 (US-50): reconciliation unit, RBAC, Valkey queue, and live PostgreSQL RLS tests."""

import asyncio
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta, timezone
import json
import logging
import time
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
from jwt.algorithms import RSAAlgorithm
import jwt as pyjwt
import pytest
import redis.asyncio as aioredis
from sqlalchemy import delete, select, text

from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.models.models import (
    AcceptanceCriteriaVersion,
    Integration,
    Issue,
    Project,
    ProjectLink,
    PullRequest,
    Repository,
)
from app.db.session import async_engine, get_tenant_db_context
from app.git.webhook_handler import handle_pull_request
from app.integrations.crypto import encryption_service
from app.jira.webhook_handler import handle_jira_event
from app.main import app
from app.reconciliation import providers, service
from app.reconciliation.providers import (
    ProviderOutageError,
    ProviderRequestError,
    compute_backoff_delay,
    fetch_github_pull_requests,
    fetch_jira_issues,
    request_with_backoff,
)
from app.tenants.rate_limiter import registration_rate_limiter
from workers import reconciler
from workers.worker import QUEUE_DEFAULT, WorkerSettings, dispatch_worker_job

TENANT = uuid.uuid4()
NOW = datetime(2026, 12, 9, 12, 0, tzinfo=UTC)


def _is_live_db_available() -> bool:
    try:

        async def _ping() -> None:
            await async_engine.dispose()
            try:
                async with async_engine.connect() as conn:
                    await conn.execute(text("SELECT 1"))
            finally:
                await async_engine.dispose()

        asyncio.run(_ping())
        return True
    except Exception:
        return False


def _is_live_redis_available() -> bool:
    try:

        async def _ping() -> bool:
            client = aioredis.from_url(
                settings.REDIS_URL,
                socket_timeout=1.0,
                socket_connect_timeout=1.0,
            )
            try:
                return bool(await client.ping())
            finally:
                await client.aclose()

        return asyncio.run(_ping())
    except Exception:
        return False


LIVE_DB_AVAILABLE = _is_live_db_available()
LIVE_REDIS_AVAILABLE = _is_live_redis_available()

skip_without_live_db = pytest.mark.skipif(
    not LIVE_DB_AVAILABLE,
    reason="PostgreSQL live MANTA database not reachable; skipping live PG RLS test",
)
skip_without_live_redis = pytest.mark.skipif(
    not LIVE_REDIS_AVAILABLE,
    reason="Valkey/Redis not reachable at settings.REDIS_URL; skipping live queue test",
)


@pytest.fixture(autouse=True)
async def _cleanup_reconciliation_test_state():
    registration_rate_limiter.reset()
    yield
    await async_engine.dispose()
    registration_rate_limiter.reset()


# ---------------------------------------------------------------- fakes


class _Result:
    def __init__(self, values):
        self._values = values

    def scalars(self):
        return self

    def all(self):
        return list(self._values)


class _Nested:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


class FakeDB:
    """Pretends the local DB already holds `local_values` (a deleted record is simply absent)."""

    def __init__(self, local_values):
        self.local_values = local_values

    async def execute(self, _stmt):
        return _Result(self.local_values)

    def begin_nested(self):
        return _Nested()


def fake_factory(local_values):
    @asynccontextmanager
    async def _ctx(_tenant_id):
        yield FakeDB(local_values)

    return _ctx


async def no_sleep(_seconds):
    return None


def github_pr(number, state="open", merged_at=None, updated_at="2026-12-09T10:00:00Z"):
    return {
        "number": number,
        "state": state,
        "merged_at": merged_at,
        "title": f"PR {number}",
        "updated_at": updated_at,
        "head": {"ref": f"feat/pr-{number}", "sha": f"{number:040x}"},
        "base": {"ref": "main"},
        "user": {"login": "dev-alice"},
        "created_at": "2026-12-09T09:00:00Z",
    }


# ---------------------------------------------------------------- backoff & providers


def test_backoff_is_exponential_and_capped():
    assert [compute_backoff_delay(a) for a in range(5)] == [1.0, 2.0, 4.0, 8.0, 16.0]
    assert compute_backoff_delay(10) == providers.MAX_DELAY_SECONDS


def test_backoff_honors_retry_after():
    assert compute_backoff_delay(0, retry_after=12.0) == 12.0


@pytest.mark.asyncio
async def test_outage_is_retried_with_exponential_delays_then_raises():
    calls = []
    delays = []

    def handler(request):
        calls.append(1)
        return httpx.Response(503)

    async def record_sleep(seconds):
        delays.append(seconds)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(ProviderOutageError):
            await request_with_backoff(
                client,
                "GET",
                "https://api.github.com/x",
                headers={},
                max_attempts=4,
                sleep=record_sleep,
            )
    assert len(calls) == 4
    assert len(delays) == 3
    assert delays[0] < delays[1] < delays[2]


@pytest.mark.asyncio
async def test_rate_limit_429_and_github_403_are_retried():
    state = {"n": 0}

    def handler(request):
        state["n"] += 1
        if state["n"] == 1:
            return httpx.Response(429, headers={"Retry-After": "1"})
        if state["n"] == 2:
            return httpx.Response(403, headers={"x-ratelimit-remaining": "0"})
        return httpx.Response(200, json=[])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        response = await request_with_backoff(
            client,
            "GET",
            "https://api.github.com/x",
            headers={},
            max_attempts=4,
            sleep=no_sleep,
        )
    assert response.status_code == 200
    assert state["n"] == 3


@pytest.mark.asyncio
async def test_recovers_when_provider_comes_back():
    state = {"n": 0}

    def handler(request):
        state["n"] += 1
        if state["n"] < 3:
            return httpx.Response(502)
        return httpx.Response(200, json=[])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        response = await request_with_backoff(
            client,
            "GET",
            "https://api.github.com/x",
            headers={},
            max_attempts=5,
            sleep=no_sleep,
        )
    assert response.status_code == 200
    assert state["n"] == 3


@pytest.mark.asyncio
async def test_client_error_is_not_retried():
    state = {"n": 0}

    def handler(request):
        state["n"] += 1
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(ProviderRequestError):
            await request_with_backoff(
                client,
                "GET",
                "https://api.github.com/x",
                headers={},
                max_attempts=5,
                sleep=no_sleep,
            )
    assert state["n"] == 1


@pytest.mark.asyncio
async def test_github_cutoff_normalizes_non_utc_timezone():
    # 12:00+02:00 == 10:00Z; PR updated at 11:00Z must be kept, PR at 09:30Z excluded.
    non_utc_cutoff = datetime(2026, 12, 9, 12, 0, tzinfo=timezone(timedelta(hours=2)))
    prs = [
        github_pr(1, updated_at="2026-12-09T11:00:00Z"),
        github_pr(2, updated_at="2026-12-09T09:30:00Z"),
    ]

    def handler(request):
        return httpx.Response(200, json=prs)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        collected = await fetch_github_pull_requests(
            client,
            token="t",
            repo_full_name="org/repo",
            updated_since=non_utc_cutoff,
            sleep=no_sleep,
        )
    assert [p["number"] for p in collected] == [1]


@pytest.mark.asyncio
async def test_jira_pagination_continues_when_is_last_omitted():
    calls = []

    def handler(request):
        token = request.url.params.get("nextPageToken")
        calls.append(token)
        if not token:
            # Omit `isLast` while `nextPageToken` is provided — pagination MUST continue
            return httpx.Response(
                200,
                json={"issues": [{"key": "MANTA-1"}], "nextPageToken": "page-2"},
            )
        return httpx.Response(200, json={"issues": [{"key": "MANTA-2"}], "isLast": True})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        issues = await fetch_jira_issues(
            client,
            base_url="https://x.atlassian.net",
            email="a@b.c",
            api_token="tok",
            lookback_days=7,
            sleep=no_sleep,
        )
    assert calls == [None, "page-2"]
    assert [i["key"] for i in issues] == ["MANTA-1", "MANTA-2"]


# ---------------------------------------------------------------- diff + payloads


def test_diff_detects_deleted_pull_request():
    remote = [github_pr(1), github_pr(2), github_pr(3)]
    missing = service.find_missing_pull_requests(remote, {1, 3})
    assert [pr["number"] for pr in missing] == [2]


def test_drifted_pr_states_detected_and_merged_preserved():
    remote = [
        github_pr(10, state="closed", merged_at="2026-12-09T11:00:00Z"),  # OPEN -> MERGED
        github_pr(11, state="open"),  # CLOSED -> reopened
        github_pr(12, state="open"),  # MERGED locally -> never downgraded
        github_pr(13, state="open"),  # OPEN == OPEN -> no drift
    ]
    local_states = {10: "OPEN", 11: "CLOSED", 12: "MERGED", 13: "OPEN"}
    drifted = service.find_drifted_pull_requests(remote, local_states)
    assert [pr["number"] for pr in drifted] == [10, 11]

    reopened_payload = service.build_github_backfill_payload(
        remote[1], repo_external_id=42, repo_full_name="org/repo", local_state="CLOSED"
    )
    assert reopened_payload["action"] == "reopened"


def test_diff_detects_deleted_jira_issue():
    remote = [{"key": "MANTA-1"}, {"key": "MANTA-2"}]
    assert service.find_missing_issues(remote, {"MANTA-1"}) == [{"key": "MANTA-2"}]


def test_closed_merged_pr_gets_single_closed_payload():
    payload = service.build_github_backfill_payload(
        github_pr(7, state="closed", merged_at="2026-12-08T10:00:00Z"),
        repo_external_id=42,
        repo_full_name="org/repo",
    )
    assert payload["action"] == "closed"
    assert payload["pull_request"]["merged"] is True
    assert payload["repository"] == {"id": 42, "full_name": "org/repo"}


def test_closed_unmerged_pr_is_not_marked_merged():
    payload = service.build_github_backfill_payload(
        github_pr(9, state="closed"), repo_external_id=1, repo_full_name="org/repo"
    )
    assert payload["action"] == "closed"
    assert payload["pull_request"]["merged"] is False


def test_open_pr_gets_opened_payload():
    payload = service.build_github_backfill_payload(
        github_pr(8), repo_external_id=1, repo_full_name="org/repo"
    )
    assert payload["action"] == "opened"


# ---------------------------------------------------------------- service & worker scenarios


def _github_client(prs):
    def handler(request):
        if request.url.params.get("page", "1") != "1":
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=prs)

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.mark.asyncio
async def test_deleted_github_pr_is_backfilled_and_repair_logged(monkeypatch, caplog):
    ingested = []

    async def fake_handler(db, event, tenant_id):
        ingested.append((event.payload["action"], event.payload["number"]))
        return "persisted_pr:abc"

    monkeypatch.setattr(service, "handle_pull_request", fake_handler)

    async with _github_client([github_pr(1), github_pr(2)]) as client:
        with caplog.at_level(logging.WARNING, logger="app.reconciliation"):
            result = await service.reconcile_github_repository(
                TENANT,
                repo_id=uuid.uuid4(),
                repo_external_id=42,
                repo_full_name="org/repo",
                token="t",
                http_client=client,
                now=NOW,
                sleep=no_sleep,
                tenant_session_factory=fake_factory([(1, "OPEN")]),
            )

    assert result.prs_checked == 2
    assert result.prs_missing == 1
    assert result.prs_restored == 1
    assert ingested == [("opened", 2)]
    assert result.repairs == ["github:org/repo#2:restored"]
    assert any(
        "RECONCILIATION_REPAIR" in r.message and "org/repo#2" in r.message for r in caplog.records
    )


@pytest.mark.asyncio
async def test_nothing_missing_means_no_repairs(monkeypatch):
    async def fail_handler(*a, **k):
        raise AssertionError("must not ingest anything")

    monkeypatch.setattr(service, "handle_pull_request", fail_handler)
    async with _github_client([github_pr(1)]) as client:
        result = await service.reconcile_github_repository(
            TENANT,
            repo_id=uuid.uuid4(),
            repo_external_id=42,
            repo_full_name="org/repo",
            token="t",
            http_client=client,
            now=NOW,
            sleep=no_sleep,
            tenant_session_factory=fake_factory([(1, "OPEN")]),
        )
    assert result.prs_missing == 0
    assert result.prs_drifted == 0
    assert result.repairs == []


@pytest.mark.asyncio
async def test_github_outage_is_reported_not_raised():
    def handler(request):
        return httpx.Response(503)

    delays = []

    async def record_sleep(seconds):
        delays.append(seconds)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        result = await service.reconcile_github_repository(
            TENANT,
            repo_id=uuid.uuid4(),
            repo_external_id=42,
            repo_full_name="org/repo",
            token="t",
            http_client=client,
            now=NOW,
            sleep=record_sleep,
            tenant_session_factory=fake_factory([]),
        )
    assert len(result.outages) == 1
    assert result.prs_restored == 0
    assert len(delays) >= 1


@pytest.mark.asyncio
async def test_deleted_jira_issue_is_backfilled_and_repair_logged(monkeypatch, caplog):
    ingested = []

    async def fake_handler(db, event, tenant_id):
        assert event.event_type == "jira:issue_created"
        ingested.append(event.payload["issue"]["key"])
        return "persisted_issue:abc"

    monkeypatch.setattr(service, "handle_jira_event", fake_handler)

    def handler(request):
        assert request.headers["authorization"].startswith("Basic ")
        return httpx.Response(
            200,
            json={"issues": [{"key": "MANTA-1"}, {"key": "MANTA-2"}], "isLast": True},
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with caplog.at_level(logging.WARNING, logger="app.reconciliation"):
            result = await service.reconcile_jira(
                TENANT,
                base_url="https://x.atlassian.net",
                email="a@b.c",
                api_token="tok",
                integration_id=None,
                http_client=client,
                sleep=no_sleep,
                tenant_session_factory=fake_factory(["MANTA-1"]),
            )

    assert result.issues_checked == 2
    assert result.issues_missing == 1
    assert result.issues_restored == 1
    assert ingested == ["MANTA-2"]
    assert result.repairs == ["jira:MANTA-2:restored"]
    assert any(
        "RECONCILIATION_REPAIR" in r.message and "MANTA-2" in r.message for r in caplog.records
    )


@pytest.mark.asyncio
async def test_empty_jira_response_skips_db_query():
    def handler(request):
        return httpx.Response(200, json={"issues": [], "isLast": True})

    def fail_factory(_tenant_id):
        raise AssertionError("should not open DB session when remote_keys is empty")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        result = await service.reconcile_jira(
            TENANT,
            base_url="https://x.atlassian.net",
            email="a@b.c",
            api_token="tok",
            integration_id=None,
            http_client=client,
            sleep=no_sleep,
            tenant_session_factory=fail_factory,
        )
    assert result.issues_checked == 0
    assert result.issues_restored == 0


@pytest.mark.asyncio
async def test_jira_outage_is_reported_with_retries():
    state = {"n": 0}

    def handler(request):
        state["n"] += 1
        return httpx.Response(500)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        result = await service.reconcile_jira(
            TENANT,
            base_url="https://x.atlassian.net",
            email="a@b.c",
            api_token="tok",
            integration_id=None,
            http_client=client,
            sleep=no_sleep,
            tenant_session_factory=fake_factory([]),
        )
    assert state["n"] == service.MAX_ATTEMPTS
    assert len(result.outages) == 1


@pytest.mark.asyncio
async def test_noop_result_is_reported_as_skipped_not_repaired(monkeypatch):
    async def noop_handler(db, event, tenant_id):
        return "noop:unlinked_github_repository"

    monkeypatch.setattr(service, "handle_pull_request", noop_handler)
    async with _github_client([github_pr(2)]) as client:
        result = await service.reconcile_github_repository(
            TENANT,
            repo_id=uuid.uuid4(),
            repo_external_id=42,
            repo_full_name="org/repo",
            token="t",
            http_client=client,
            now=NOW,
            sleep=no_sleep,
            tenant_session_factory=fake_factory([]),
        )
    assert result.prs_missing == 1
    assert result.prs_restored == 0
    assert result.repairs == []
    assert result.skipped == ["github:org/repo#2:noop:unlinked_github_repository"]


@pytest.mark.asyncio
async def test_reconcile_tenant_queries_all_active_jira_integrations(monkeypatch):
    integ_1 = Integration(
        id=uuid.uuid4(),
        tenant_id=TENANT,
        project_id=uuid.uuid4(),
        provider="jira",
        external_account_id="jira-1",
        webhook_secret_hash="sec",
        api_credentials_vault_ref=encryption_service.encrypt(
            json.dumps(
                {"base_url": "https://one.atlassian.net", "email": "a@one.io", "api_token": "t1"}
            )
        ),
        is_active=True,
    )
    integ_2 = Integration(
        id=uuid.uuid4(),
        tenant_id=TENANT,
        project_id=uuid.uuid4(),
        provider="jira",
        external_account_id="jira-2",
        webhook_secret_hash="sec",
        api_credentials_vault_ref=encryption_service.encrypt(
            json.dumps(
                {"base_url": "https://two.atlassian.net", "email": "b@two.io", "api_token": "t2"}
            )
        ),
        is_active=True,
    )

    class _MultiIntegrationsDB:
        def __init__(self):
            self.call = 0

        async def execute(self, _stmt):
            self.call += 1
            if self.call == 1:
                return _Result([])  # repo_rows
            return _Result([integ_1, integ_2])

    @asynccontextmanager
    async def _factory(_tid):
        yield _MultiIntegrationsDB()

    seen_urls = []

    async def fake_reconcile_jira(tenant_id, *, base_url, **kwargs):
        seen_urls.append(base_url)
        return service.ReconciliationResult(tenant_id=tenant_id, issues_checked=1)

    monkeypatch.setattr(service, "reconcile_jira", fake_reconcile_jira)
    res = await service.reconcile_tenant(TENANT, tenant_session_factory=_factory)
    assert seen_urls == ["https://one.atlassian.net", "https://two.atlassian.net"]
    assert res.issues_checked == 2


@pytest.mark.asyncio
async def test_enqueue_failure_falls_back_to_inline_repair(monkeypatch):
    class _BrokenRedis:
        async def rpush(self, *_args, **_kwargs):
            raise ConnectionError("redis down")

    ingested = []

    async def fake_handler(db, event, tenant_id):
        ingested.append(event.payload["number"])
        return "persisted_pr:fallback"

    monkeypatch.setattr(service, "handle_pull_request", fake_handler)

    async with _github_client([github_pr(55)]) as client:
        result = await service.reconcile_github_repository(
            TENANT,
            repo_id=uuid.uuid4(),
            repo_external_id=42,
            repo_full_name="org/repo",
            token="t",
            http_client=client,
            now=NOW,
            sleep=no_sleep,
            tenant_session_factory=fake_factory([]),
            enqueue_backfill=True,
            redis_client=_BrokenRedis(),
        )
    assert ingested == [55]
    assert result.prs_restored == 1
    assert result.prs_enqueued == 0


# ---------------------------------------------------------------- worker & cron & RBAC


def test_next_run_is_on_six_hour_boundary_and_registered_in_worker():
    assert reconciler.seconds_until_next_run(datetime(2026, 12, 9, 5, 0, tzinfo=UTC)) == 3600
    assert (
        reconciler.seconds_until_next_run(datetime(2026, 12, 9, 18, 0, 1, tzinfo=UTC))
        == 6 * 3600 - 1
    )
    cron_names = {getattr(job, "name", None) for job in WorkerSettings.cron_jobs}
    assert reconciler.RECONCILIATION_CRON_NAME in cron_names


@pytest.mark.asyncio
async def test_cron_isolates_tenant_failures(monkeypatch):
    t1, t2 = uuid.uuid4(), uuid.uuid4()

    async def fake_reconcile_tenant(tid, **_kwargs):
        if tid == t1:
            raise RuntimeError("boom")
        return service.ReconciliationResult(tenant_id=tid, prs_restored=2)

    monkeypatch.setattr(reconciler, "reconcile_tenant", fake_reconcile_tenant)
    summary = await reconciler.run_reconciliation_cron(tenant_ids=[t1, t2])
    assert summary["tenants"] == 2
    assert summary["failed_tenants"] == 1
    assert summary["prs_restored"] == 2
    assert len(summary["errors"]) == 1


@pytest.mark.asyncio
async def test_reconciliation_loop_respects_redis_lock(monkeypatch):
    runs = []

    async def fake_cron():
        runs.append(1)
        return {"tenants": 0}

    monkeypatch.setattr(reconciler, "run_reconciliation_cron", fake_cron)

    class _FakeRedis:
        def __init__(self, allow):
            self.allow = allow
            self.calls = []

        async def set(self, key, val, nx=False, ex=None):
            self.calls.append((key, val, nx, ex))
            return self.allow

    stop = asyncio.Event()
    await reconciler.run_reconciliation_loop(
        stop,
        redis=_FakeRedis(False),
        worker_id="w-blocked",
        max_iterations=1,
        sleep_seconds_fn=lambda: 0.0,
    )
    assert runs == []

    await reconciler.run_reconciliation_loop(
        stop,
        redis=_FakeRedis(True),
        worker_id="w-leader",
        max_iterations=1,
        sleep_seconds_fn=lambda: 0.0,
    )
    assert runs == [1]


@pytest.mark.asyncio
async def test_dispatch_worker_job_routes_reconciliation_run_and_backfill(monkeypatch):
    called = []

    async def fake_run(payload):
        called.append(("run", payload["tenant_id"]))
        return {"ok": True}

    async def fake_backfill(payload):
        called.append(("backfill", payload["payload"]["entity"]))
        return {"restored": True}

    monkeypatch.setattr(reconciler, "process_reconciliation_job", fake_run)
    monkeypatch.setattr(reconciler, "process_reconciliation_backfill_job", fake_backfill)

    res_run = await dispatch_worker_job(
        {"job_type": "reconciliation.run", "tenant_id": str(TENANT)}
    )
    res_bf = await dispatch_worker_job(
        {
            "job_type": "reconciliation.backfill",
            "tenant_id": str(TENANT),
            "payload": {"entity": "org/repo#9"},
        }
    )
    assert res_run == {"ok": True}
    assert res_bf == {"restored": True}
    assert called == [("run", str(TENANT)), ("backfill", "org/repo#9")]


@pytest.mark.asyncio
async def test_manual_reconciliation_trigger_rbac_and_enqueue(monkeypatch):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk_dict = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk_dict.update({"kid": "rec-key", "kty": "RSA", "alg": "RS256", "use": "sig"})

    async def _jwks_handler(_req):
        return httpx.Response(200, json={"keys": [jwk_dict]})

    orig_jwks = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = JWKSClient(
        jwks_url="http://mock-idp/certs",
        ttl_seconds=300.0,
        transport=httpx.MockTransport(_jwks_handler),
    )

    def _token(role: str) -> str:
        now_ts = int(time.time())
        return pyjwt.encode(
            {
                "sub": f"user-{role.lower()}",
                "email": f"{role.lower()}@manta.local",
                "tenant_id": str(TENANT),
                "aud": settings.OIDC_AUDIENCE,
                "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
                "realm_access": {"roles": [role]},
                "exp": now_ts + 3600,
            },
            private_key,
            algorithm="RS256",
            headers={"kid": "rec-key", "alg": "RS256"},
        )

    pushed = []

    async def fake_enqueue(_redis, envelope, priority="default"):
        pushed.append((priority, json.loads(envelope)))

    monkeypatch.setattr("app.reconciliation.router.enqueue_job", fake_enqueue)
    monkeypatch.setattr("app.reconciliation.router.get_redis", lambda: object())

    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            forbidden = await client.post(
                "/api/v1/reconciliation/run",
                headers={"Authorization": f"Bearer {_token('DEVELOPER')}"},
            )
            assert forbidden.status_code == 403

            accepted = await client.post(
                "/api/v1/reconciliation/run",
                headers={"Authorization": f"Bearer {_token('TENANT_ADMIN')}"},
                json={"enqueue_backfill": True},
            )
            assert accepted.status_code == 202
            body = accepted.json()
            assert body["status"] == "queued"
            assert body["enqueue_backfill"] is True
            assert len(pushed) == 1
            assert pushed[0][1]["job_type"] == "reconciliation.run"
            assert pushed[0][1]["payload"]["enqueue_backfill"] is True
    finally:
        app.state.jwks_client = orig_jwks


# ---------------------------------------------------------------- live Redis & live PostgreSQL RLS


@skip_without_live_redis
@pytest.mark.asyncio
async def test_live_redis_reconciliation_backfill_queue_roundtrip(monkeypatch):
    redis_client = aioredis.from_url(settings.REDIS_URL, decode_responses=True)
    consumed_entities = []

    async def fake_pr_handler(_db, event, _tid):
        consumed_entities.append(("github", event.payload["number"]))
        return "persisted_pr:live-redis"

    async def fake_jira_handler(_db, event, _tid):
        consumed_entities.append(("jira", event.payload["issue"]["key"]))
        return "persisted_issue:live-redis"

    monkeypatch.setattr(service, "handle_pull_request", fake_pr_handler)
    monkeypatch.setattr(service, "handle_jira_event", fake_jira_handler)
    monkeypatch.setattr(service, "get_tenant_db_context", fake_factory([]))

    try:
        await redis_client.delete(QUEUE_DEFAULT)
        async with _github_client([github_pr(88)]) as client:
            gh_res = await service.reconcile_github_repository(
                TENANT,
                repo_id=uuid.uuid4(),
                repo_external_id=42,
                repo_full_name="org/repo",
                token="t",
                http_client=client,
                now=NOW,
                sleep=no_sleep,
                tenant_session_factory=fake_factory([]),
                enqueue_backfill=True,
                redis_client=redis_client,
            )
        assert gh_res.prs_enqueued == 1
        assert gh_res.repairs == ["github:org/repo#88:enqueued"]

        def jira_handler(_req):
            return httpx.Response(200, json={"issues": [{"key": "MANTA-88"}], "isLast": True})

        async with httpx.AsyncClient(transport=httpx.MockTransport(jira_handler)) as client:
            jira_res = await service.reconcile_jira(
                TENANT,
                base_url="https://x.atlassian.net",
                email="a@b.c",
                api_token="tok",
                integration_id=None,
                http_client=client,
                sleep=no_sleep,
                tenant_session_factory=fake_factory([]),
                enqueue_backfill=True,
                redis_client=redis_client,
            )
        assert jira_res.issues_enqueued == 1
        assert jira_res.repairs == ["jira:MANTA-88:enqueued"]

        # Drain queued envelopes from Redis and route via dispatch_worker_job
        popped = []
        while True:
            raw = await redis_client.lpop(QUEUE_DEFAULT)
            if raw is None:
                break
            popped.append(json.loads(raw))
        assert len(popped) == 2

        for envelope in popped:
            res = await dispatch_worker_job(envelope)
            assert res["restored"] is True
        assert set(consumed_entities) == {("github", 88), ("jira", "MANTA-88")}
    finally:
        await redis_client.delete(QUEUE_DEFAULT)
        await redis_client.aclose()


async def _register_test_tenant(slug_prefix: str) -> uuid.UUID:
    unique = uuid.uuid4().hex[:8]
    payload = {
        "name": f"Reconcile Tenant {unique}",
        "slug": f"{slug_prefix}-{unique}",
        "admin_email": f"reconcile-{unique}@test.org",
        "admin_name": f"Admin {unique}",
    }
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/tenants/register", json=payload)
        assert resp.status_code == 201, resp.text
        return uuid.UUID(resp.json()["tenant_id"])


@skip_without_live_db
@pytest.mark.asyncio
async def test_live_db_reconcile_restores_deleted_pr_and_jira_issue(caplog):
    tenant_id = await _register_test_tenant("us50-live")
    proj_slug = f"manta-{uuid.uuid4().hex[:6]}"
    repo_ext_id = int(uuid.uuid4().int % 1_000_000_000)
    repo_full_name = f"acme/{proj_slug}"
    issue_key = f"{proj_slug.upper()}-50"

    gh_pr_obj = github_pr(101, state="open", updated_at="2026-12-09T11:30:00Z")
    jira_issue_obj = {
        "id": "55050",
        "key": issue_key,
        "fields": {
            "summary": "US-50 Restored Jira Story",
            "issuetype": {"name": "Story"},
            "status": {"name": "In Progress"},
            "project": {"id": "10000", "key": proj_slug},
            "description": "# Acceptance Criteria\n- System must backfill missed webhooks.",
            "created": "2026-12-09T09:00:00Z",
            "updated": "2026-12-09T11:30:00Z",
        },
    }

    async with get_tenant_db_context(tenant_id) as db:
        project = Project(tenant_id=tenant_id, name="US50 Project", slug=proj_slug)
        db.add(project)
        await db.flush()

        gh_integ = Integration(
            tenant_id=tenant_id,
            project_id=project.id,
            provider="github",
            external_account_id=f"gh-{uuid.uuid4().hex[:8]}",
            webhook_secret_hash="gh-secret",
            api_credentials_vault_ref=encryption_service.encrypt(
                json.dumps({"access_token": "ghp_test_token"})
            ),
            is_active=True,
        )
        jira_integ = Integration(
            tenant_id=tenant_id,
            project_id=project.id,
            provider="jira",
            external_account_id=f"jira-{uuid.uuid4().hex[:8]}",
            webhook_secret_hash="jira-secret",
            api_credentials_vault_ref=encryption_service.encrypt(
                json.dumps(
                    {
                        "base_url": "https://manta.atlassian.net",
                        "email": "bot@manta.local",
                        "api_token": "jira-token",
                    }
                )
            ),
            is_active=True,
        )
        db.add_all([gh_integ, jira_integ])
        await db.flush()

        repo = Repository(
            tenant_id=tenant_id,
            project_id=project.id,
            integration_id=gh_integ.id,
            external_repo_id=repo_ext_id,
            full_name=repo_full_name,
        )
        db.add(repo)
        db.add(
            ProjectLink(
                tenant_id=tenant_id,
                project_id=project.id,
                integration_id=jira_integ.id,
                link_type="jira_project",
                external_id=proj_slug,
            )
        )
        await db.flush()

        # Ingest initial PR & Jira issue through canonical webhook handlers
        await handle_pull_request(
            db,
            service.make_event(
                "pull_request",
                service.build_github_backfill_payload(
                    gh_pr_obj, repo_external_id=repo_ext_id, repo_full_name=repo_full_name
                ),
                gh_integ.id,
                NOW,
            ),
            tenant_id,
        )
        await handle_jira_event(
            db,
            service.make_event(
                "jira:issue_created",
                service.build_jira_backfill_payload(jira_issue_obj),
                jira_integ.id,
                NOW,
            ),
            tenant_id,
        )

        # Simulate missed webhooks by deleting both local rows
        await db.execute(
            delete(PullRequest).where(
                PullRequest.tenant_id == tenant_id, PullRequest.external_pr_number == 101
            )
        )
        await db.execute(
            delete(Issue).where(Issue.tenant_id == tenant_id, Issue.external_key == issue_key)
        )
        await db.flush()

    def provider_http_handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.github.com":
            if request.url.params.get("page", "1") == "1":
                return httpx.Response(200, json=[gh_pr_obj])
            return httpx.Response(200, json=[])
        if request.url.host == "manta.atlassian.net":
            return httpx.Response(200, json={"issues": [jira_issue_obj], "isLast": True})
        raise AssertionError(f"Unexpected URL {request.url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(provider_http_handler)) as client:
        with caplog.at_level(logging.WARNING, logger="app.reconciliation"):
            res = await service.reconcile_tenant(
                tenant_id, http_client=client, now=NOW, sleep=no_sleep
            )

    assert res.prs_missing == 1
    assert res.prs_restored == 1
    assert res.issues_missing == 1
    assert res.issues_restored == 1
    assert set(res.repairs) == {
        f"github:{repo_full_name}#101:restored",
        f"jira:{issue_key}:restored",
    }
    assert any("RECONCILIATION_REPAIR" in r.message for r in caplog.records)

    # Verify both records and AC version are restored in PostgreSQL
    async with get_tenant_db_context(tenant_id) as db:
        pr_row = (
            await db.execute(
                select(PullRequest).where(
                    PullRequest.tenant_id == tenant_id, PullRequest.external_pr_number == 101
                )
            )
        ).scalar_one_or_none()
        issue_row = (
            await db.execute(
                select(Issue).where(Issue.tenant_id == tenant_id, Issue.external_key == issue_key)
            )
        ).scalar_one_or_none()
        assert pr_row is not None and pr_row.state == "OPEN"
        assert issue_row is not None and "backfill" in (issue_row.acceptance_criteria or "")
        ac_rows = (
            (
                await db.execute(
                    select(AcceptanceCriteriaVersion).where(
                        AcceptanceCriteriaVersion.issue_id == issue_row.id
                    )
                )
            )
            .scalars()
            .all()
        )
        assert len(ac_rows) == 1

    # Second run is strictly idempotent (zero missing, zero repairs)
    async with httpx.AsyncClient(transport=httpx.MockTransport(provider_http_handler)) as client:
        res_again = await service.reconcile_tenant(
            tenant_id, http_client=client, now=NOW, sleep=no_sleep
        )
    assert res_again.prs_missing == 0
    assert res_again.prs_restored == 0
    assert res_again.issues_missing == 0
    assert res_again.issues_restored == 0
    assert res_again.repairs == []


@skip_without_live_db
@pytest.mark.asyncio
async def test_live_db_outage_preserves_existing_records_and_rls_isolation():
    tenant_a = await _register_test_tenant("us50-rls-a")
    tenant_b = await _register_test_tenant("us50-rls-b")

    proj_a = f"rlsa-{uuid.uuid4().hex[:6]}"
    repo_ext_a = int(uuid.uuid4().int % 1_000_000_000)

    async with get_tenant_db_context(tenant_a) as db:
        p_a = Project(tenant_id=tenant_a, name="Project A", slug=proj_a)
        db.add(p_a)
        await db.flush()
        integ_a = Integration(
            tenant_id=tenant_a,
            project_id=p_a.id,
            provider="github",
            external_account_id=f"gh-{uuid.uuid4().hex[:8]}",
            webhook_secret_hash="sec",
            api_credentials_vault_ref=encryption_service.encrypt(
                json.dumps({"access_token": "tok-a"})
            ),
            is_active=True,
        )
        db.add(integ_a)
        await db.flush()
        db.add(
            Repository(
                tenant_id=tenant_a,
                project_id=p_a.id,
                integration_id=integ_a.id,
                external_repo_id=repo_ext_a,
                full_name=f"acme/{proj_a}",
            )
        )
        await db.flush()
        pr_res = await handle_pull_request(
            db,
            service.make_event(
                "pull_request",
                service.build_github_backfill_payload(
                    github_pr(1), repo_external_id=repo_ext_a, repo_full_name=f"acme/{proj_a}"
                ),
                integ_a.id,
                NOW,
            ),
            tenant_a,
        )
        assert pr_res.startswith("persisted_pr:")

    def outage_handler(_req):
        return httpx.Response(503)

    async with httpx.AsyncClient(transport=httpx.MockTransport(outage_handler)) as client:
        res = await service.reconcile_tenant(tenant_a, http_client=client, now=NOW, sleep=no_sleep)
    assert len(res.outages) == 1

    # Local PR in Tenant A remains intact, and Tenant B cannot see Tenant A's PR
    async with get_tenant_db_context(tenant_a) as db_a:
        prs_a = (await db_a.execute(select(PullRequest))).scalars().all()
        assert len(prs_a) == 1
    async with get_tenant_db_context(tenant_b) as db_b:
        prs_b = (await db_b.execute(select(PullRequest))).scalars().all()
        assert prs_b == []
