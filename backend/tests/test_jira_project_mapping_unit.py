from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
import uuid

import pytest

from app.integrations import jira_projects
from app.jira.webhook_handler import resolve_jira_project_id


@pytest.mark.asyncio
async def test_jira_project_discovery_paginates_without_exposing_credentials(monkeypatch):
    calls = []

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return False

        async def get(self, url, *, headers, params):
            calls.append((url, headers, params))
            if len(calls) > 3:
                raise AssertionError("Jira pagination did not advance")
            if params["startAt"] == 0:
                return SimpleNamespace(
                    status_code=200,
                    json=lambda: {
                        "values": [{"id": "1", "key": "SAM1", "name": "Sample"}],
                        "total": 2,
                    },
                )
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "values": [{"id": "2", "key": "OPS", "name": "Operations"}],
                    "total": 2,
                },
            )

    monkeypatch.setattr(jira_projects.httpx, "AsyncClient", lambda **_kwargs: FakeClient())
    result = await jira_projects._discover_with_credentials(
        {
            "base_url": "https://example.atlassian.net",
            "email": "person@example.com",
            "api_token": "secret-token",
        }
    )

    assert [(item.id, item.key, item.name) for item in result] == [
        ("1", "SAM1", "Sample"),
        ("2", "OPS", "Operations"),
    ]
    assert [call[2]["startAt"] for call in calls] == [0, 1]
    assert all("secret-token" not in call[0] for call in calls)


@pytest.mark.asyncio
async def test_explicit_integration_mapping_takes_precedence():
    tenant_id, integration_id = uuid.uuid4(), uuid.uuid4()
    mapped_project_id = uuid.uuid4()
    mapping_result = MagicMock()
    mapping_result.scalar_one_or_none.return_value = mapped_project_id
    db = AsyncMock()
    db.execute.return_value = mapping_result

    result = await resolve_jira_project_id(
        db,
        tenant_id=tenant_id,
        integration_id=integration_id,
        payload={"issue": {"key": "SAM1-42", "fields": {"project": {"key": "SAM1"}}}},
    )

    assert result == mapped_project_id
    assert db.execute.await_count == 1
