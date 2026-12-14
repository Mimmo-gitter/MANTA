"""
TASK-416-3 (SCRUM-653): End-to-end pytest verification for the two-stage AC scope-creep pipeline.

Covers:
1. 2FA polarity flip ("must require 2FA" -> "must not require 2FA") -> Stage-1 polarity detection ->
   Stage-2 LLM verdict -> POSSIBLE_SCOPE_CHANGE Risk + OutboxEvent -> Slack, Discord, FCM, and
   Portal `/api/v1/projects/{project_id}/scope-alerts` endpoint.
2. Cosmetic rewrite -> Stage-1 suppresses -> 0 LLM calls, 0 RequirementChange rows, 0 alerts.
3. LLM timeout fallback -> degrades gracefully to Stage-1 lexical fallback without raising and
   still emits POSSIBLE_SCOPE_CHANGE + Slack/Discord alerts when Stage-1 flags scope expansion.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
from types import SimpleNamespace
from typing import Any, Optional
import uuid

import httpx
from httpx import ASGITransport, AsyncClient
import pytest

from app.ai.client_factory import ChatCompletionResult
from app.auth.schemas import TokenClaims
from app.blockers.service import RiskStatus, RiskSubjectType, RiskType
from app.db.models.models import (
    AcceptanceCriteriaVersion,
    OutboxEvent,
    RequirementChange,
    Risk,
    Tenant,
)
from app.jira import service as jira_service
from app.main import app
from app.notifications.discord_alerts import build_embed, post_discord_embed
from app.notifications.fcm_push import build_push_from_message
from app.notifications.slack_alerts import (
    build_alert_from_message,
    build_dashboard_url,
    build_slack_blocks,
)
from app.outbox.consumer import OutboxStreamMessage
from app.scope_creep import service as scope_service
from app.scope_creep import verifier
from app.scope_creep.service import ScopeAlertResponse
from app.tenants.rate_limiter import registration_rate_limiter

TENANT_ID = uuid.uuid4()
PROJECT_ID = uuid.uuid4()
USER_ID = uuid.uuid4()

AC_2FA_BEFORE = "The login flow must require 2FA for all users."
AC_2FA_AFTER = "The login flow must not require 2FA for all users."
AC_2FA_COSMETIC = "  - The login flow   must require 2FA for all users!\n"
AC_2FA_EXPANDED_AFTER = (
    "The login flow must not require 2FA for all users and must allow "
    "unauthenticated guest checkout with CSV and PDF export."
)


class FakeAIClient:
    mode = "local_only"
    allows_outbound_wan = False
    base_url = "http://localhost:11434/v1"

    def __init__(
        self,
        answer: str = "",
        *,
        delay: float = 0.0,
        error: Optional[Exception] = None,
    ) -> None:
        self.answer = answer
        self.delay = delay
        self.error = error
        self.calls = 0

    async def __aenter__(self) -> "FakeAIClient":
        return self

    async def __aexit__(self, *_exc: Any) -> bool:
        return False

    async def chat_complete_with_usage(
        self,
        messages: list[dict[str, str]],
        *,
        response_format: Any = None,
        temperature: float = 0.0,
    ) -> ChatCompletionResult:
        self.calls += 1
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error is not None:
            raise self.error
        return ChatCompletionResult(content=self.answer)


class _ScalarResult:
    def __init__(self, value: Any) -> None:
        self._value = value

    def scalar_one_or_none(self) -> Any:
        return self._value


class InMemoryScopeDB:
    """Minimal async DB double supporting `_record_ac_version` + `upsert_blocker_risk_with_outbox`."""

    def __init__(
        self,
        *,
        tenant_id: uuid.UUID,
        latest_ac: Optional[AcceptanceCriteriaVersion] = None,
        ai_processing_mode: str = "local_only",
    ) -> None:
        self.tenant = SimpleNamespace(id=tenant_id, ai_processing_mode=ai_processing_mode)
        self.latest_ac = latest_ac
        self.added: list[Any] = []
        self.risks: list[dict[str, Any]] = []
        self.outbox_events: list[OutboxEvent] = []

    async def get(self, model: Any, key: Any) -> Any:
        if model is Tenant and key == self.tenant.id:
            return self.tenant
        return None

    async def execute(self, stmt: Any) -> _ScalarResult:
        stmt_text = str(stmt)
        if "INSERT INTO risks" in stmt_text:
            params = stmt.compile().params
            risk_id = params.get("id") or uuid.uuid4()
            # Deduplicate active risks on (tenant_id, project_id, type, subject_type, subject_id)
            key = (
                params.get("tenant_id"),
                params.get("project_id"),
                params.get("type"),
                params.get("subject_type"),
                params.get("subject_id"),
            )
            for existing in self.risks:
                if existing["key"] == key and existing["status"] in ("OPEN", "ACKNOWLEDGED"):
                    return _ScalarResult(None)
            self.risks.append(
                {
                    "id": risk_id,
                    "key": key,
                    "type": params.get("type"),
                    "severity": params.get("severity"),
                    "status": params.get("status", "OPEN"),
                }
            )
            return _ScalarResult(risk_id)
        return _ScalarResult(self.latest_ac)

    def add(self, obj: Any) -> None:
        if getattr(obj, "id", None) is None:
            obj.id = uuid.uuid4()
        self.added.append(obj)
        if isinstance(obj, OutboxEvent):
            self.outbox_events.append(obj)

    async def flush(self) -> None:
        for obj in self.added:
            if getattr(obj, "id", None) is None:
                obj.id = uuid.uuid4()


def _make_latest_ac(text: str) -> AcceptanceCriteriaVersion:
    return AcceptanceCriteriaVersion(
        id=uuid.uuid4(),
        tenant_id=TENANT_ID,
        issue_id=uuid.uuid4(),
        version=1,
        raw_criteria_text=text,
        content_hash=jira_service._ac_hash(text),
        lexical_tokens_count=len(text.split()),
    )


def _make_issue() -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        project_id=PROJECT_ID,
        external_key="MANTA-416",
        title="Enforce 2FA on login",
        acceptance_criteria=None,
        acceptance_criteria_hash=None,
    )


def _outbox_to_stream_message(event: OutboxEvent) -> OutboxStreamMessage:
    return OutboxStreamMessage(
        stream_key=f"tenant_stream:{TENANT_ID}",
        stream_entry_id="1765000000000-0",
        event_id=event.id,
        tenant_id=event.tenant_id,
        event_type=event.event_type,
        payload=event.payload,
        occurred_at=datetime.now(timezone.utc).isoformat(),
    )


@pytest.fixture(autouse=True)
def _reset_rate_limiter():
    registration_rate_limiter.reset()
    yield
    registration_rate_limiter.reset()
    app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_e2e_2fa_polarity_flip_creates_portal_and_chat_alerts(monkeypatch) -> None:
    """
    "must require 2FA" -> "must not require 2FA" triggers Stage-1 polarity, Stage-2 LLM verdict,
    creates POSSIBLE_SCOPE_CHANGE risk + outbox event, formats Slack/Discord/FCM alerts,
    and is served via `/api/v1/projects/{project_id}/scope-alerts`.
    """
    fake_llm = FakeAIClient(
        json.dumps(
            {
                "scope_expanded": True,
                "severity": "CRITICAL",
                "reason": "Flips mandatory 2FA requirement to prohibited.",
            }
        )
    )
    monkeypatch.setattr(verifier, "create_ai_client", lambda *_a, **_kw: fake_llm)

    latest = _make_latest_ac(AC_2FA_BEFORE)
    db = InMemoryScopeDB(tenant_id=TENANT_ID, latest_ac=latest)
    issue = _make_issue()

    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT_ID,
        issue=issue,
        ac_text=AC_2FA_AFTER,
    )

    # 1. Stage-1 recorded RequirementChange with polarity flip
    changes = [obj for obj in db.added if isinstance(obj, RequirementChange)]
    assert len(changes) == 1
    change = changes[0]
    assert "polarity" in (change.change_types or [])
    assert change.scope_expansion is True
    assert fake_llm.calls == 1

    # 2. Risk & OutboxEvent created for POSSIBLE_SCOPE_CHANGE
    assert len(db.risks) == 1
    assert db.risks[0]["type"] == RiskType.POSSIBLE_SCOPE_CHANGE.value
    assert db.risks[0]["severity"] == "CRITICAL"
    assert db.risks[0]["status"] == RiskStatus.OPEN.value

    assert len(db.outbox_events) == 1
    outbox_event = db.outbox_events[0]
    assert outbox_event.event_type == "risk.detected"
    assert outbox_event.payload["data"]["risk_type"] == "POSSIBLE_SCOPE_CHANGE"
    assert outbox_event.payload["data"]["issue_key"] == "MANTA-416"
    assert outbox_event.payload["data"]["verified_by"] == "llm"

    stream_msg = _outbox_to_stream_message(outbox_event)

    # 3. Slack channel alert formatting
    slack_alert = build_alert_from_message(stream_msg)
    assert slack_alert is not None
    assert slack_alert.alert_type == "POSSIBLE_SCOPE_CHANGE"
    assert slack_alert.severity == "CRITICAL"
    blocks = build_slack_blocks(slack_alert, "Core Platform", build_dashboard_url(PROJECT_ID))
    rendered_slack = json.dumps(blocks)
    assert "Possible scope change" in rendered_slack
    assert "MANTA-416" in rendered_slack
    assert "Flips mandatory 2FA requirement to prohibited." in rendered_slack

    # 4. Discord channel alert formatting + delivery
    embed = build_embed(stream_msg, "Core Platform", PROJECT_ID)
    assert embed is not None
    assert embed["title"] == "Possible scope change"
    assert embed["color"] == 0xE5484D
    field_map = {f["name"]: f["value"] for f in embed["fields"]}
    assert field_map["Issue"] == "MANTA-416"
    assert field_map["Severity"] == "CRITICAL"
    assert "2FA" in field_map["Reason"]

    captured_discord_payloads: list[dict[str, Any]] = []

    def _discord_handler(request: httpx.Request) -> httpx.Response:
        captured_discord_payloads.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"id": "msg-discord-1"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(_discord_handler)) as http_client:
        msg_id = await post_discord_embed(
            bot_token="discord-test-token",
            channel_id="1234567890",
            embed=embed,
            client=http_client,
        )
    assert msg_id == "msg-discord-1"
    assert captured_discord_payloads[0]["allowed_mentions"] == {"parse": []}

    # 5. FCM push notification payload
    push = build_push_from_message(stream_msg, "Core Platform")
    assert push is not None
    assert push.data["alert_type"] == "POSSIBLE_SCOPE_CHANGE"
    assert push.data["issue_key"] == "MANTA-416"

    # 6. Portal API `/api/v1/projects/{project_id}/scope-alerts` returns the alert
    portal_alert = ScopeAlertResponse(
        requirement_change_id=change.id,
        risk_id=db.risks[0]["id"],
        issue_id=issue.id,
        issue_key=issue.external_key,
        issue_title=issue.title,
        project_id=PROJECT_ID,
        project_name="Core Platform",
        changed_at=datetime.now(timezone.utc),
        severity="CRITICAL",
        status="OPEN",
        reason=change.ai_summary,
        change_types=list(change.change_types or []),
        verified_by="llm",
        detected_at=datetime.now(timezone.utc),
        from_version=1,
        to_version=2,
        constraint_changes=list(change.constraint_changes or []),
        has_risk=True,
        scope_expansion=True,
    )

    async def _fake_list_scope_alerts(*_args, **_kwargs):
        return [portal_alert]

    async def _fake_user() -> TokenClaims:
        return TokenClaims(
            sub=str(USER_ID),
            email="pm@acme.test",
            name="PM User",
            tenant_id=str(TENANT_ID),
            roles=["PROJECT_MANAGER"],
            raw={},
        )

    from app.auth import middleware as auth_middleware
    from app.projects import router as projects_router

    class _FakeJwksClient:
        async def get_signing_key(self, _kid: str) -> str:
            return "fake-key"

    monkeypatch.setattr(app.state, "jwks_client", _FakeJwksClient(), raising=False)
    monkeypatch.setattr(auth_middleware, "read_kid", lambda _token: "fake-kid")
    monkeypatch.setattr(
        auth_middleware,
        "decode_token",
        lambda *_args, **_kwargs: {
            "sub": str(USER_ID),
            "email": "pm@acme.test",
            "name": "PM User",
            "tenant_id": str(TENANT_ID),
            "realm_access": {"roles": ["PROJECT_MANAGER"]},
        },
    )
    monkeypatch.setattr(projects_router, "list_scope_alerts", _fake_list_scope_alerts)
    app.dependency_overrides[projects_router.require_scope_alert_access] = _fake_user

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get(
            f"/api/v1/projects/{PROJECT_ID}/scope-alerts",
            headers={"Authorization": "Bearer fake-jwt-token"},
        )
    assert resp.status_code == 200
    body = resp.json()
    assert len(body) == 1
    assert body[0]["issue_key"] == "MANTA-416"
    assert body[0]["severity"] == "CRITICAL"
    assert body[0]["change_types"] == ["polarity"]
    assert body[0]["scope_expansion"] is True


@pytest.mark.asyncio
async def test_e2e_cosmetic_rewrite_creates_no_alert_and_zero_llm_calls(monkeypatch) -> None:
    """Cosmetic reformatting of 2FA AC produces zero RequirementChange rows, 0 LLM calls, and 0 alerts."""
    fake_llm = FakeAIClient(json.dumps({"scope_expanded": True, "severity": "HIGH", "reason": "x"}))
    monkeypatch.setattr(verifier, "create_ai_client", lambda *_a, **_kw: fake_llm)

    latest = _make_latest_ac(AC_2FA_BEFORE)
    db = InMemoryScopeDB(tenant_id=TENANT_ID, latest_ac=latest)
    issue = _make_issue()

    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT_ID,
        issue=issue,
        ac_text=AC_2FA_COSMETIC,
    )

    assert [obj for obj in db.added if isinstance(obj, RequirementChange)] == []
    assert db.risks == []
    assert db.outbox_events == []
    assert fake_llm.calls == 0


@pytest.mark.asyncio
async def test_e2e_llm_timeout_falls_back_gracefully_and_alerts_on_expansion(monkeypatch) -> None:
    """When Stage-2 LLM times out on an expanded AC change, it falls back to Stage-1 lexical and still alerts."""
    slow_llm = FakeAIClient(
        json.dumps({"scope_expanded": False, "severity": "LOW", "reason": "ignored"}),
        delay=2.0,
    )
    monkeypatch.setattr(verifier, "create_ai_client", lambda *_a, **_kw: slow_llm)
    monkeypatch.setattr(scope_service, "_timeout_seconds", lambda: 0.05)

    latest = _make_latest_ac(AC_2FA_BEFORE)
    db = InMemoryScopeDB(tenant_id=TENANT_ID, latest_ac=latest)
    issue = _make_issue()

    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT_ID,
        issue=issue,
        ac_text=AC_2FA_EXPANDED_AFTER,
    )

    changes = [obj for obj in db.added if isinstance(obj, RequirementChange)]
    assert len(changes) == 1
    assert changes[0].scope_expansion is True
    assert "LLM timeout" in (changes[0].ai_summary or "")

    assert len(db.risks) == 1
    assert db.risks[0]["type"] == RiskType.POSSIBLE_SCOPE_CHANGE.value
    assert len(db.outbox_events) == 1

    stream_msg = _outbox_to_stream_message(db.outbox_events[0])
    assert stream_msg.payload["data"]["verified_by"] == "lexical_fallback"
    assert build_alert_from_message(stream_msg) is not None
    assert build_embed(stream_msg, "Core Platform", PROJECT_ID) is not None


@pytest.mark.asyncio
async def test_e2e_llm_timeout_on_2fa_polarity_flip_still_alerts(monkeypatch) -> None:
    """When Stage-2 LLM times out on a 2FA polarity flip (without >20% volume growth), fallback still alerts."""
    slow_llm = FakeAIClient(
        json.dumps({"scope_expanded": False, "severity": "LOW", "reason": "ignored"}),
        delay=2.0,
    )
    monkeypatch.setattr(verifier, "create_ai_client", lambda *_a, **_kw: slow_llm)
    monkeypatch.setattr(scope_service, "_timeout_seconds", lambda: 0.05)

    latest = _make_latest_ac(AC_2FA_BEFORE)
    db = InMemoryScopeDB(tenant_id=TENANT_ID, latest_ac=latest)
    issue = _make_issue()

    await jira_service._record_ac_version(
        db,
        tenant_id=TENANT_ID,
        issue=issue,
        ac_text=AC_2FA_AFTER,
    )

    changes = [obj for obj in db.added if isinstance(obj, RequirementChange)]
    assert len(changes) == 1
    assert "polarity" in (changes[0].change_types or [])
    assert changes[0].scope_expansion is True
    assert "LLM timeout" in (changes[0].ai_summary or "")

    assert len(db.risks) == 1
    assert db.risks[0]["type"] == RiskType.POSSIBLE_SCOPE_CHANGE.value
    assert len(db.outbox_events) == 1

    stream_msg = _outbox_to_stream_message(db.outbox_events[0])
    assert stream_msg.payload["data"]["verified_by"] == "lexical_fallback"
    assert build_alert_from_message(stream_msg) is not None
    assert build_embed(stream_msg, "Core Platform", PROJECT_ID) is not None
