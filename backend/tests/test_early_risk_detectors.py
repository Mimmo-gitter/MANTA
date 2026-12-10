"""
TASK-401-6 (SRS §3.2.4): Repeated Review Cycles, WIP Congestion and
Communication Bottleneck detectors + WIPLimit CRUD.

Part 1: pure unit tests (no DB).
Part 2: live PostgreSQL tests under tenant RLS (skipped when the DB is unreachable).
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from typing import AsyncGenerator
import uuid

from httpx import ASGITransport, AsyncClient
import pytest
from sqlalchemy import select, text

from app.blockers.service import (
    RISK_DETECTED_EVENT_TYPE,
    RiskStatus,
    RiskSubjectType,
    RiskType,
    communication_wait_minutes,
    detect_tenant_blockers_in_session,
    evaluate_developer_wip,
    evaluate_review_cycles,
    evaluate_status_wip,
)
from app.db.models.models import (
    CommunicationEvent,
    Issue,
    OutboxEvent,
    Project,
    PullRequest,
    Repository,
    Risk,
    WIPLimit,
)
from app.db.session import async_engine, get_tenant_db_context
from app.main import app
from app.tenants.rate_limiter import registration_rate_limiter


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


LIVE_DB_AVAILABLE = _is_live_db_available()
skip_without_live_db = pytest.mark.skipif(
    not LIVE_DB_AVAILABLE, reason="PostgreSQL not reachable; skipping live RLS test"
)


@pytest.fixture(autouse=True)
async def _cleanup() -> AsyncGenerator[None, None]:
    registration_rate_limiter.reset()
    yield
    await async_engine.dispose()
    registration_rate_limiter.reset()


# ---------------------------------------------------------------------------
# Part 1: pure logic
# ---------------------------------------------------------------------------


def _pr(cycles: int, *, state: str = "OPEN", merged: bool = False) -> PullRequest:
    now = datetime(2026, 12, 1, tzinfo=timezone.utc)
    return PullRequest(
        id=uuid.uuid4(),
        state=state,
        review_cycles_count=cycles,
        merged_at=now if merged else None,
        closed_at=None,
    )


def test_review_cycles_threshold_boundary() -> None:
    prs = [_pr(2), _pr(3), _pr(5)]
    flagged = evaluate_review_cycles(prs, threshold=3)
    assert [p.review_cycles_count for p in flagged] == [3, 5]


def test_review_cycles_ignores_closed_and_merged_prs() -> None:
    prs = [_pr(4, state="CLOSED"), _pr(4, state="MERGED", merged=True), _pr(4)]
    assert len(evaluate_review_cycles(prs, threshold=3)) == 1


def test_status_wip_over_limit_only_when_strictly_greater() -> None:
    pid = uuid.uuid4()
    counts = {(pid, "in progress"): 4, (pid, "in review"): 2}
    limits = [(pid, "In Progress", 3), (pid, "In Review", 2), (pid, "Testing", 1)]
    over = evaluate_status_wip(counts, limits)
    assert over == [(pid, "in progress", 4, 3)]


def test_developer_wip_uses_project_limit() -> None:
    p1, p2 = uuid.uuid4(), uuid.uuid4()
    counts = {(p1, "dev-a"): 4, (p1, "dev-b"): 3, (p2, "dev-a"): 4}
    over = evaluate_developer_wip(counts, {p1: 3})
    assert over == [(p1, "dev-a", 4, 3)]


def test_communication_wait_minutes() -> None:
    now = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
    assert communication_wait_minutes(now - timedelta(minutes=150), now) == 150
    # naive datetimes are treated as UTC
    assert communication_wait_minutes((now - timedelta(minutes=10)).replace(tzinfo=None), now) == 10


def test_new_risk_types_registered() -> None:
    assert RiskType.REPEATED_REVIEW_CYCLES.value == "REPEATED_REVIEW_CYCLES"
    assert RiskType.WIP_CONGESTION.value == "WIP_CONGESTION"
    assert RiskType.COMMUNICATION_BOTTLENECK.value == "COMMUNICATION_BOTTLENECK"


# ---------------------------------------------------------------------------
# Part 2: live PostgreSQL + RLS
# ---------------------------------------------------------------------------

NOW = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)


async def _register_live_tenant(prefix: str) -> uuid.UUID:
    unique = uuid.uuid4().hex[:8]
    payload = {
        "name": f"Early Risk Org {unique}",
        "slug": f"{prefix}-{unique}",
        "admin_email": f"early-{unique}@test.org",
        "admin_name": f"Admin {unique}",
    }
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/tenants/register", json=payload)
        assert resp.status_code == 201, resp.text
        return uuid.UUID(resp.json()["tenant_id"])


async def _seed_project(
    tid: uuid.UUID, *, wip_limit_per_dev: int = 3
) -> tuple[uuid.UUID, uuid.UUID]:
    pid, rid = uuid.uuid4(), uuid.uuid4()
    async with get_tenant_db_context(tid) as session:
        session.add(
            Project(
                id=pid,
                tenant_id=tid,
                name="Early Risk Project",
                slug=f"early-{pid.hex[:8]}",
                pr_stale_threshold_hours=48,
                wip_limit_per_dev=wip_limit_per_dev,
                is_active=True,
                created_at=NOW,
                updated_at=NOW,
            )
        )
        await session.flush()
        session.add(
            Repository(
                id=rid,
                tenant_id=tid,
                project_id=pid,
                external_repo_id=int(uuid.uuid4().int % 1_000_000_000),
                full_name=f"org/early-{rid.hex[:6]}",
                created_at=NOW,
            )
        )
    return pid, rid


def _issue(tid: uuid.UUID, pid: uuid.UUID, key: str, status: str, **kw) -> Issue:
    return Issue(
        id=uuid.uuid4(),
        tenant_id=tid,
        project_id=pid,
        external_key=key,
        title=key,
        status=status,
        issue_type=kw.pop("issue_type", "Story"),
        **kw,
    )


async def _sweep(tid: uuid.UUID, now: datetime = NOW):
    async with get_tenant_db_context(tid) as session:
        return await detect_tenant_blockers_in_session(session, tenant_id=tid, now=now)


async def _risks(tid: uuid.UUID, risk_type: RiskType) -> list[Risk]:
    async with get_tenant_db_context(tid) as session:
        return list(
            (
                await session.execute(
                    select(Risk).where(Risk.tenant_id == tid, Risk.type == risk_type.value)
                )
            )
            .scalars()
            .all()
        )


@skip_without_live_db
@pytest.mark.asyncio
async def test_live_repeated_review_cycles_create_dedupe_and_auto_resolve() -> None:
    tid = await _register_live_tenant("early-rc")
    pid, rid = await _seed_project(tid)
    pr_id = uuid.uuid4()
    async with get_tenant_db_context(tid) as session:
        session.add(
            PullRequest(
                id=pr_id,
                tenant_id=tid,
                project_id=pid,
                repository_id=rid,
                author_pseudonym_id="a" * 64,
                external_pr_number=7,
                title="Needs many reviews",
                state="OPEN",
                head_branch="feat/x",
                base_branch="main",
                head_sha="a" * 40,
                created_in_git_at=NOW - timedelta(hours=2),
                updated_at=NOW - timedelta(hours=1),
                review_cycles_count=3,
            )
        )

    first = await _sweep(tid)
    assert first.review_cycles.risks_created == 1
    second = await _sweep(tid, NOW + timedelta(minutes=15))
    assert second.review_cycles.risks_created == 0
    assert second.review_cycles.duplicates_suppressed == 1

    risks = await _risks(tid, RiskType.REPEATED_REVIEW_CYCLES)
    assert len(risks) == 1
    assert risks[0].subject_type == RiskSubjectType.PULL_REQUEST.value
    assert risks[0].subject_id == str(pr_id)
    assert risks[0].status == RiskStatus.OPEN.value

    async with get_tenant_db_context(tid) as session:
        events = (
            (
                await session.execute(
                    select(OutboxEvent).where(
                        OutboxEvent.tenant_id == tid,
                        OutboxEvent.event_type == RISK_DETECTED_EVENT_TYPE,
                    )
                )
            )
            .scalars()
            .all()
        )
        assert len(events) == 1
        payload = events[0].payload["data"]
        assert payload["risk_type"] == "REPEATED_REVIEW_CYCLES"
        assert payload["project_id"] == str(pid)
        assert payload["review_cycles_count"] == 3

    # PR merged -> auto-resolve on next sweep
    async with get_tenant_db_context(tid) as session:
        pr = await session.get(PullRequest, pr_id)
        pr.state = "MERGED"
        pr.merged_at = NOW
    third = await _sweep(tid, NOW + timedelta(minutes=30))
    assert third.review_cycles.risks_resolved == 1
    assert (await _risks(tid, RiskType.REPEATED_REVIEW_CYCLES))[
        0
    ].status == RiskStatus.RESOLVED.value


@skip_without_live_db
@pytest.mark.asyncio
async def test_live_wip_congestion_status_and_developer() -> None:
    tid = await _register_live_tenant("early-wip")
    pid, _ = await _seed_project(tid, wip_limit_per_dev=2)
    dev = "d" * 64
    async with get_tenant_db_context(tid) as session:
        session.add(WIPLimit(tenant_id=tid, project_id=pid, status="In Progress", max_items=2))
        await session.flush()
        for i in range(3):
            session.add(_issue(tid, pid, f"ENG-{i}", "In Progress", assignee_pseudonym_id=dev))
        # resolved issue must not count
        session.add(
            _issue(tid, pid, "ENG-9", "In Progress", assignee_pseudonym_id=dev, resolved_at=NOW)
        )

    first = await _sweep(tid)
    assert first.wip_congestion.risks_created == 2  # status + developer
    risks = await _risks(tid, RiskType.WIP_CONGESTION)
    assert {r.subject_type for r in risks} == {
        RiskSubjectType.STATUS.value,
        RiskSubjectType.DEVELOPER.value,
    }
    by_type = {r.subject_type: r for r in risks}
    assert by_type["status"].subject_id == "in progress"
    assert by_type["developer"].subject_id == dev

    again = await _sweep(tid, NOW + timedelta(minutes=15))
    assert again.wip_congestion.risks_created == 0
    assert again.wip_congestion.duplicates_suppressed == 2

    # resolve two issues -> back within both limits -> auto-resolve
    async with get_tenant_db_context(tid) as session:
        rows = (
            (
                await session.execute(
                    select(Issue).where(Issue.tenant_id == tid, Issue.resolved_at.is_(None))
                )
            )
            .scalars()
            .all()
        )
        for row in rows[:2]:
            row.resolved_at = NOW
    final = await _sweep(tid, NOW + timedelta(minutes=30))
    assert final.wip_congestion.risks_resolved == 2
    assert all(
        r.status == RiskStatus.RESOLVED.value for r in await _risks(tid, RiskType.WIP_CONGESTION)
    )


@skip_without_live_db
@pytest.mark.asyncio
async def test_live_communication_bottleneck_sla_and_resolution() -> None:
    tid = await _register_live_tenant("early-comm")
    pid, _ = await _seed_project(tid)
    slow, fast, answered = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    async with get_tenant_db_context(tid) as session:
        for event_id, ts, asked, responded in (
            (slow, "1.1", NOW - timedelta(minutes=200), None),
            (fast, "1.2", NOW - timedelta(minutes=30), None),
            (answered, "1.3", NOW - timedelta(minutes=300), NOW - timedelta(minutes=250)),
        ):
            session.add(
                CommunicationEvent(
                    id=event_id,
                    tenant_id=tid,
                    project_id=pid,
                    channel_id="C123",
                    thread_ts=ts,
                    asked_at=asked,
                    first_response_at=responded,
                    is_resolved=False,
                )
            )

    first = await _sweep(tid)
    assert first.communication.risks_created == 1
    risks = await _risks(tid, RiskType.COMMUNICATION_BOTTLENECK)
    assert [r.subject_id for r in risks] == [str(slow)]
    assert risks[0].subject_type == RiskSubjectType.COMMUNICATION_THREAD.value

    # the thread gets an answer -> risk auto-resolves
    async with get_tenant_db_context(tid) as session:
        event = await session.get(CommunicationEvent, slow)
        event.first_response_at = NOW
    later = await _sweep(tid, NOW + timedelta(minutes=15))
    assert later.communication.risks_resolved == 1


@skip_without_live_db
@pytest.mark.asyncio
async def test_live_early_risks_are_tenant_isolated_and_rollback_is_atomic() -> None:
    tid_a = await _register_live_tenant("early-iso-a")
    tid_b = await _register_live_tenant("early-iso-b")
    pid_a, _ = await _seed_project(tid_a)
    await _seed_project(tid_b)
    async with get_tenant_db_context(tid_a) as session:
        session.add(
            CommunicationEvent(
                tenant_id=tid_a,
                project_id=pid_a,
                channel_id="C1",
                thread_ts="9.9",
                asked_at=NOW - timedelta(hours=5),
                is_resolved=False,
            )
        )
    await _sweep(tid_a)
    await _sweep(tid_b)
    assert len(await _risks(tid_a, RiskType.COMMUNICATION_BOTTLENECK)) == 1
    assert len(await _risks(tid_b, RiskType.COMMUNICATION_BOTTLENECK)) == 0

    # atomicity: an error after the sweep rolls back Risk and OutboxEvent together
    tid_c = await _register_live_tenant("early-atomic")
    pid_c, _ = await _seed_project(tid_c)
    async with get_tenant_db_context(tid_c) as session:
        session.add(
            CommunicationEvent(
                tenant_id=tid_c,
                project_id=pid_c,
                channel_id="C2",
                thread_ts="8.8",
                asked_at=NOW - timedelta(hours=5),
                is_resolved=False,
            )
        )
    with pytest.raises(RuntimeError):
        async with get_tenant_db_context(tid_c) as session:
            await detect_tenant_blockers_in_session(session, tenant_id=tid_c, now=NOW)
            raise RuntimeError("boom")
    assert await _risks(tid_c, RiskType.COMMUNICATION_BOTTLENECK) == []
    async with get_tenant_db_context(tid_c) as session:
        events = (
            (await session.execute(select(OutboxEvent).where(OutboxEvent.tenant_id == tid_c)))
            .scalars()
            .all()
        )
        assert [e for e in events if e.event_type == RISK_DETECTED_EVENT_TYPE] == []


@skip_without_live_db
@pytest.mark.asyncio
async def test_live_wip_limit_crud_conflict_and_tenant_isolation() -> None:
    from fastapi import HTTPException

    from app.projects.wip_limits import (
        WIPLimitCreateRequest,
        WIPLimitUpdateRequest,
        create_wip_limit,
        delete_wip_limit,
        list_wip_limits,
        update_wip_limit,
    )

    tid_a = await _register_live_tenant("early-crud-a")
    tid_b = await _register_live_tenant("early-crud-b")
    pid_a, _ = await _seed_project(tid_a)

    created = await create_wip_limit(
        tid_a, pid_a, WIPLimitCreateRequest(status=" In Progress ", max_items=3)
    )
    assert created.status == "In Progress" and created.max_items == 3

    with pytest.raises(HTTPException) as dup:
        await create_wip_limit(
            tid_a, pid_a, WIPLimitCreateRequest(status="In Progress", max_items=5)
        )
    assert dup.value.status_code == 409

    updated = await update_wip_limit(tid_a, pid_a, created.id, WIPLimitUpdateRequest(max_items=5))
    assert updated.max_items == 5
    assert [row.id for row in await list_wip_limits(tid_a, pid_a)] == [created.id]

    # another tenant cannot see or touch the project / limit (RLS + tenant filters)
    with pytest.raises(HTTPException) as foreign:
        await list_wip_limits(tid_b, pid_a)
    assert foreign.value.status_code == 404
    with pytest.raises(HTTPException) as foreign_delete:
        await delete_wip_limit(tid_b, pid_a, created.id)
    assert foreign_delete.value.status_code == 404

    await delete_wip_limit(tid_a, pid_a, created.id)
    assert await list_wip_limits(tid_a, pid_a) == []
    with pytest.raises(HTTPException) as gone:
        await delete_wip_limit(tid_a, pid_a, created.id)
    assert gone.value.status_code == 404
