"""TASK-415-2: the live Jira path (`_record_ac_version` & `handle_jira_event`) records requirement_changes."""

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
import uuid

from httpx import ASGITransport, AsyncClient
import pytest
from sqlalchemy import select, text

from app.db.models.models import (
    AcceptanceCriteriaVersion,
    Issue,
    Project,
    RequirementChange,
)
from app.db.session import async_engine, get_tenant_db_context
from app.jira import service as jira_service
from app.jira.webhook_handler import handle_jira_event
from app.main import app
from app.tenants.rate_limiter import registration_rate_limiter

TENANT = uuid.uuid4()


@pytest.fixture(autouse=True)
def _no_real_llm(monkeypatch):
    from app.scope_creep import verifier

    def _unreachable(*_args, **_kwargs):
        raise ConnectionError("no LLM in unit tests")

    monkeypatch.setattr(verifier, "create_ai_client", _unreachable)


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
    not LIVE_DB_AVAILABLE,
    reason="PostgreSQL live MANTA database not reachable; skipping live PG RLS test",
)


@pytest.fixture(autouse=True)
async def _cleanup_state():
    registration_rate_limiter.reset()
    yield
    await async_engine.dispose()
    registration_rate_limiter.reset()


class _Result:
    def __init__(self, value):
        self._value = value

    def scalar_one_or_none(self):
        return self._value


class FakeDB:
    def __init__(self, latest):
        self.latest = latest
        self.added = []

    async def execute(self, _stmt):
        return _Result(self.latest)

    async def get(self, _model, _key):
        return None

    def add(self, obj):
        if getattr(obj, "id", None) is None:
            obj.id = uuid.uuid4()
        self.added.append(obj)

    async def flush(self):
        for obj in self.added:
            if getattr(obj, "id", None) is None:
                obj.id = uuid.uuid4()


def make_latest(text):
    return SimpleNamespace(
        id=uuid.uuid4(),
        version=1,
        raw_criteria_text=text,
        content_hash=jira_service._ac_hash(text),
    )


def make_issue():
    return SimpleNamespace(id=uuid.uuid4(), acceptance_criteria=None, acceptance_criteria_hash=None)


@pytest.mark.asyncio
async def test_ac_edit_records_polarity_and_numeric_change():
    latest = make_latest("The API must not return stale data within 500 ms.")
    db = FakeDB(latest)
    issue = make_issue()

    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT,
        issue=issue,
        ac_text="The API must return stale data within 900 ms.",
    )

    versions = [o for o in db.added if isinstance(o, AcceptanceCriteriaVersion)]
    changes = [o for o in db.added if isinstance(o, RequirementChange)]
    assert len(versions) == 1
    assert len(changes) == 1
    change = changes[0]
    assert change.from_version_id == latest.id
    assert change.to_version_id == versions[0].id
    assert set(change.change_types) == {"polarity", "numeric"}


@pytest.mark.asyncio
async def test_ac_edit_records_except_and_percentage_change():
    latest = make_latest(
        "All authenticated API endpoints must strictly enforce bearer auth with 99.9% uptime."
    )
    db = FakeDB(latest)
    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT,
        issue=make_issue(),
        ac_text="All authenticated API endpoints except status must strictly enforce bearer auth with 99.5% uptime.",
    )
    changes = [o for o in db.added if isinstance(o, RequirementChange)]
    assert len(changes) == 1
    assert set(changes[0].change_types) == {"polarity", "numeric"}


@pytest.mark.asyncio
async def test_cosmetic_rewording_records_no_requirement_change():
    latest = make_latest("- The API must not return stale data within 500 ms.")
    db = FakeDB(latest)

    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT,
        issue=make_issue(),
        ac_text="1. THE API must NOT return stale data, within 500ms!",
    )

    assert [o for o in db.added if isinstance(o, RequirementChange)] == []

@pytest.mark.asyncio
async def test_ac_edit_records_new_requirement_below_volume_threshold():
    old_text = (
        "The API must require a valid authentication token. "
        "The service must validate every incoming request. "
        "The system must log authentication failures. "
        "The response must include an appropriate status code. "
        "The application must protect sensitive user information."
    )
    latest = make_latest(old_text)
    db = FakeDB(latest)

    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT,
        issue=make_issue(),
        ac_text=old_text + " The system must support OAuth 2.0 authentication.",
    )

    versions = [
        obj for obj in db.added
        if isinstance(obj, AcceptanceCriteriaVersion)
    ]
    changes = [
        obj for obj in db.added
        if isinstance(obj, RequirementChange)
    ]

    assert len(versions) == 1
    assert len(changes) == 1
    assert "requirement_added" in changes[0].change_types
    assert changes[0].from_version_id == latest.id
    assert changes[0].to_version_id == versions[0].id

@pytest.mark.asyncio
async def test_first_ac_version_records_no_requirement_change():
    db = FakeDB(None)
    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT,
        issue=make_issue(),
        ac_text="The API must respond in 500 ms.",
    )
    assert [o for o in db.added if isinstance(o, AcceptanceCriteriaVersion)]
    assert [o for o in db.added if isinstance(o, RequirementChange)] == []


# ---------------------------------------------------------------------------
# Live PostgreSQL RLS End-to-End Verification (handle_jira_event -> DB)
# ---------------------------------------------------------------------------


async def _register_test_tenant(slug_prefix: str) -> uuid.UUID:
    unique = uuid.uuid4().hex[:8]
    payload = {
        "name": f"AC Diff Tenant {unique}",
        "slug": f"{slug_prefix}-{unique}",
        "admin_email": f"ac-diff-{unique}@test.org",
        "admin_name": f"Admin {unique}",
    }
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post("/tenants/register", json=payload)
        assert resp.status_code == 201, resp.text
        return uuid.UUID(resp.json()["tenant_id"])


def _jira_webhook_event(
    *,
    event_name: str,
    issue_key: str,
    project_key: str,
    ac_body: str,
    changelog_id: str,
    ts_ms: int,
) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        event_type=event_name,
        integration_id=None,
        received_at=datetime.now(timezone.utc),
        payload={
            "webhookEvent": event_name,
            "timestamp": ts_ms,
            "changelog": {"id": changelog_id, "items": []},
            "issue": {
                "id": "99001",
                "key": issue_key,
                "fields": {
                    "summary": "US-60 Lexical AC Diff Verification Story",
                    "issuetype": {"name": "Story"},
                    "status": {"name": "In Progress"},
                    "project": {"id": "10000", "key": project_key},
                    "description": f"# Acceptance Criteria\n{ac_body}",
                    "created": "2026-12-09T10:00:00Z",
                    "updated": "2026-12-09T11:00:00Z",
                },
            },
        },
    )


@skip_without_live_db
@pytest.mark.asyncio
async def test_live_db_jira_webhook_records_and_isolates_requirement_changes():
    tenant_a = await _register_test_tenant("us60-a")
    tenant_b = await _register_test_tenant("us60-b")
    proj_slug = f"proj-{uuid.uuid4().hex[:6]}"
    issue_key = f"{proj_slug.upper()}-60"

    async with get_tenant_db_context(tenant_a) as db:
        db.add(Project(tenant_id=tenant_a, name="Scope Creep Project", slug=proj_slug))
        await db.flush()

        res1 = await handle_jira_event(
            db,
            _jira_webhook_event(
                event_name="jira:issue_created",
                issue_key=issue_key,
                project_key=proj_slug,
                ac_body="- The API must not return stale data within 500 ms.",
                changelog_id="100",
                ts_ms=1765274400000,
            ),
            tenant_a,
        )
        assert res1.startswith("persisted_issue:")

        res2 = await handle_jira_event(
            db,
            _jira_webhook_event(
                event_name="jira:issue_updated",
                issue_key=issue_key,
                project_key=proj_slug,
                ac_body="- The API must return stale data within 900 ms.",
                changelog_id="101",
                ts_ms=1765274460000,
            ),
            tenant_a,
        )
        assert res2.startswith("persisted_issue:")

        # Cosmetic rewording (case, punctuation, numbered list, equivalent unit) -> 0 new changes
        res3 = await handle_jira_event(
            db,
            _jira_webhook_event(
                event_name="jira:issue_updated",
                issue_key=issue_key,
                project_key=proj_slug,
                ac_body="1. THE API SHALL return stale data within 0.9 seconds!",
                changelog_id="102",
                ts_ms=1765274520000,
            ),
            tenant_a,
        )
        assert res3.startswith("persisted_issue:")

        # Adding 'except' + >20% volume expansion
        res4 = await handle_jira_event(
            db,
            _jira_webhook_event(
                event_name="jira:issue_updated",
                issue_key=issue_key,
                project_key=proj_slug,
                ac_body=(
                    "1. The API shall return stale data except emergency fallback within 900 ms "
                    "and emit structured audit telemetry to the compliance log."
                ),
                changelog_id="103",
                ts_ms=1765274580000,
            ),
            tenant_a,
        )
        assert res4.startswith("persisted_issue:")

        issue_row = (
            await db.execute(
                select(Issue).where(Issue.tenant_id == tenant_a, Issue.external_key == issue_key)
            )
        ).scalar_one()
        versions = (
            (
                await db.execute(
                    select(AcceptanceCriteriaVersion)
                    .where(AcceptanceCriteriaVersion.issue_id == issue_row.id)
                    .order_by(AcceptanceCriteriaVersion.version.asc())
                )
            )
            .scalars()
            .all()
        )
        changes = (
            (
                await db.execute(
                    select(RequirementChange)
                    .where(RequirementChange.issue_id == issue_row.id)
                    .order_by(RequirementChange.changed_at.asc())
                )
            )
            .scalars()
            .all()
        )

        assert len(versions) == 4
        assert len(changes) == 2
        assert set(changes[0].change_types) == {"polarity", "numeric"}
        assert changes[0].from_version_id == versions[0].id
        assert changes[0].to_version_id == versions[1].id
        assert float(changes[0].diff_elapsed_ms) < 10.0

        assert "polarity" in changes[1].change_types
        assert "volume_expansion" in changes[1].change_types
        assert changes[1].scope_expansion is True
        assert float(changes[1].volume_change_ratio) > 0.20

    # Cross-tenant RLS isolation: Tenant B sees zero requirement_changes from Tenant A
    async with get_tenant_db_context(tenant_b) as db_b:
        leaked = (await db_b.execute(select(RequirementChange))).scalars().all()
        assert leaked == []
