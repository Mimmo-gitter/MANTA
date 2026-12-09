"""TASK-403-2: reconciliation scenarios (deleted PR / deleted Jira issue, outage backoff, repair logs)."""

import logging
import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime

import httpx
import pytest

from app.reconciliation import providers, service
from app.reconciliation.providers import (
    ProviderOutageError,
    ProviderRequestError,
    compute_backoff_delay,
    request_with_backoff,
)

TENANT = uuid.uuid4()
NOW = datetime(2026, 12, 9, 12, 0, tzinfo=UTC)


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


def github_pr(number, state="open", merged_at=None):
    return {
        "number": number,
        "state": state,
        "merged_at": merged_at,
        "title": f"PR {number}",
        "updated_at": "2026-12-09T10:00:00Z",
    }


# ---------------------------------------------------------------- backoff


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
    # exponential growth (jitter is small, so each delay is at least the previous base)
    assert delays[0] < delays[1] < delays[2]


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


# ---------------------------------------------------------------- diff + payloads


def test_diff_detects_deleted_pull_request():
    remote = [github_pr(1), github_pr(2), github_pr(3)]
    missing = service.find_missing_pull_requests(remote, {1, 3})
    assert [pr["number"] for pr in missing] == [2]


def test_diff_detects_deleted_jira_issue():
    remote = [{"key": "MANTA-1"}, {"key": "MANTA-2"}]
    assert service.find_missing_issues(remote, {"MANTA-1"}) == [{"key": "MANTA-2"}]


def test_closed_merged_pr_gets_opened_then_closed_payload():
    payloads = service.build_github_backfill_payloads(
        github_pr(7, state="closed", merged_at="2026-12-08T10:00:00Z"),
        repo_external_id=42,
        repo_full_name="org/repo",
    )
    assert [p["action"] for p in payloads] == ["opened", "closed"]
    assert payloads[1]["pull_request"]["merged"] is True
    assert payloads[0]["repository"] == {"id": 42, "full_name": "org/repo"}


def test_open_pr_gets_single_opened_payload():
    payloads = service.build_github_backfill_payloads(
        github_pr(8), repo_external_id=1, repo_full_name="org/repo"
    )
    assert [p["action"] for p in payloads] == ["opened"]


# ---------------------------------------------------------------- scenarios


def _github_client(prs):
    def handler(request):
        if request.url.params.get("page", "1") != "1":
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=prs)

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


@pytest.mark.asyncio
async def test_deleted_github_pr_is_backfilled_and_repair_logged(monkeypatch, caplog):
    ingested = []

    async def fake_ingest(db, *, tenant_id, payload, event_id, integration_id=None):
        ingested.append((payload["action"], payload["number"]))
        return "ok"

    monkeypatch.setattr(service, "ingest_github_pull_request_in_session", fake_ingest)

    # PR #2 was deleted locally; #1 still exists.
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
                tenant_session_factory=fake_factory([1]),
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
    async def fail_ingest(*a, **k):
        raise AssertionError("must not ingest anything")

    monkeypatch.setattr(service, "ingest_github_pull_request_in_session", fail_ingest)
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
            tenant_session_factory=fake_factory([1]),
        )
    assert result.prs_missing == 0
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
    assert len(delays) >= 1  # backoff was used


@pytest.mark.asyncio
async def test_deleted_jira_issue_is_backfilled_and_repair_logged(monkeypatch, caplog):
    ingested = []

    async def fake_ingest(db, *, tenant_id, payload, event_id, integration_id=None):
        ingested.append(payload["issue"]["key"])
        return "created"

    monkeypatch.setattr(service, "ingest_jira_event_in_session", fake_ingest)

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


def test_next_run_is_on_six_hour_boundary():
    from workers.reconciliation import seconds_until_next_run

    assert seconds_until_next_run(datetime(2026, 12, 9, 5, 0, tzinfo=UTC)) == 3600
    assert seconds_until_next_run(datetime(2026, 12, 9, 18, 0, 1, tzinfo=UTC)) == 6 * 3600 - 1
