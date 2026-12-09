"""TASK-415-2: the live Jira path (`_record_ac_version`) records requirement_changes."""

import uuid
from types import SimpleNamespace

import pytest

from app.db.models.models import AcceptanceCriteriaVersion, RequirementChange
from app.jira import service as jira_service

TENANT = uuid.uuid4()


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
async def test_cosmetic_rewording_records_no_requirement_change():
    latest = make_latest("The API must not return stale data within 500 ms.")
    db = FakeDB(latest)

    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT,
        issue=make_issue(),
        ac_text="THE API must NOT return stale data, within 500ms!",
    )

    assert [o for o in db.added if isinstance(o, RequirementChange)] == []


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
