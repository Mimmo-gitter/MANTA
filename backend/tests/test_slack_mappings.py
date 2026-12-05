"""TASK-306-1 & TASK-306-2: schema validation, permission matrix & helper endpoint tests."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
import uuid

from fastapi import HTTPException
import httpx
from pydantic import ValidationError
import pytest

from app.auth.permissions import Permission
from app.notifications.slack_alerts import SlackPermanentError
from app.slack_mappings import router as slack_router_module
from app.slack_mappings.router import (
    list_slack_channels,
    list_slack_users,
    router,
    trigger_project_test_alert,
)
from app.slack_mappings.schemas import (
    GithubSlackMappingRequest,
    ProjectSlackChannelRequest,
    SlackTestAlertRequest,
)
from app.slack_mappings.service import ProjectNotFoundError
from app.slack_mappings.slack_client import (
    SlackApiUpstreamError,
    fetch_slack_channels,
    fetch_slack_users,
    send_project_test_alert,
)


def _mock_user() -> SimpleNamespace:
    return SimpleNamespace(
        tenant_uuid=uuid.UUID("11111111-1111-1111-1111-111111111111"),
        email="admin@acme.com",
    )


def test_github_login_is_lowercased_and_at_sign_removed():
    payload = GithubSlackMappingRequest(github_login="@Octo-Cat", slack_user_id="u01abc2def3")
    assert payload.github_login == "octo-cat"
    assert payload.slack_user_id == "U01ABC2DEF3"


def test_invalid_github_login_rejected():
    with pytest.raises(ValidationError):
        GithubSlackMappingRequest(github_login="bad login!", slack_user_id="U01ABC2DEF3")


def test_invalid_slack_user_id_rejected():
    with pytest.raises(ValidationError):
        GithubSlackMappingRequest(github_login="octocat", slack_user_id="not-a-slack-id")


def test_channel_id_validation_and_unlink():
    assert (
        ProjectSlackChannelRequest(slack_channel_id="c01abc2def3").slack_channel_id == "C01ABC2DEF3"
    )
    assert ProjectSlackChannelRequest(slack_channel_id=None).slack_channel_id is None
    assert ProjectSlackChannelRequest(slack_channel_id="  ").slack_channel_id is None
    with pytest.raises(ValidationError):
        ProjectSlackChannelRequest(slack_channel_id="general")


def test_test_alert_request_channel_override_validation():
    assert SlackTestAlertRequest(slack_channel_id="g09xyz12345").slack_channel_id == "G09XYZ12345"
    assert SlackTestAlertRequest(slack_channel_id="  ").slack_channel_id is None
    with pytest.raises(ValidationError):
        SlackTestAlertRequest(slack_channel_id="#alerts")


def test_every_route_requires_manage_webhook_integrations():
    assert len(router.routes) == 9
    for route in router.routes:
        required = []
        for dep in route.dependant.dependencies:
            required.extend(getattr(dep.call, "_required_permissions", ()))
        assert Permission.MANAGE_WEBHOOK_INTEGRATIONS in required, route.path


async def test_fetch_slack_channels_public_and_private():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer xoxb-test-token"
        assert request.url.params["types"] == "public_channel,private_channel"
        return httpx.Response(
            200,
            json={
                "ok": True,
                "channels": [
                    {
                        "id": "C02DEPLOY",
                        "name": "eng-deployments",
                        "is_private": False,
                        "is_member": False,
                        "num_members": 42,
                    },
                    {
                        "id": "C07PAY91K2",
                        "name": "alerts-payments",
                        "is_private": False,
                        "is_member": True,
                        "num_members": 28,
                    },
                    {
                        "id": "G01SECINC",
                        "name": "sec-incidents",
                        "is_private": True,
                        "is_member": True,
                        "num_members": 9,
                    },
                ],
                "response_metadata": {"next_cursor": ""},
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        channels, warning = await fetch_slack_channels("xoxb-test-token", client=client)

    assert warning is None
    assert [c["id"] for c in channels] == ["C07PAY91K2", "G01SECINC", "C02DEPLOY"]
    assert channels[1]["is_private"] is True


async def test_fetch_slack_channels_missing_groups_scope_falls_back_to_public():
    seen_types: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        types = request.url.params["types"]
        seen_types.append(types)
        if types == "public_channel,private_channel":
            return httpx.Response(200, json={"ok": False, "error": "missing_scope"})
        return httpx.Response(
            200,
            json={
                "ok": True,
                "channels": [
                    {
                        "id": "C07PAY91K2",
                        "name": "alerts-payments",
                        "is_private": False,
                        "is_member": True,
                        "num_members": 12,
                    }
                ],
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        channels, warning = await fetch_slack_channels("xoxb-test-token", client=client)

    assert seen_types == ["public_channel,private_channel", "public_channel"]
    assert warning == "missing_scope:groups:read"
    assert len(channels) == 1
    assert channels[0]["id"] == "C07PAY91K2"


async def test_fetch_slack_channels_missing_channels_scope_and_auth_error():
    def missing_scope_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": False, "error": "missing_scope"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(missing_scope_handler)) as client:
        channels, warning = await fetch_slack_channels("xoxb-test-token", client=client)

    assert channels == []
    assert warning == "missing_scope:channels:read"

    def invalid_auth_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": False, "error": "invalid_auth"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(invalid_auth_handler)) as client:
        with pytest.raises(SlackApiUpstreamError, match="invalid_auth"):
            await fetch_slack_channels("xoxb-bad", client=client)


async def test_fetch_slack_users_filters_bots_and_handles_missing_scope():
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "ok": True,
                "members": [
                    {"id": "USLACKBOT", "name": "slackbot", "deleted": False},
                    {"id": "U01BOT", "name": "manta-bot", "is_bot": True, "deleted": False},
                    {"id": "U02DEL", "name": "gone", "deleted": True},
                    {
                        "id": "u05l402tr",
                        "name": "mlysenko",
                        "deleted": False,
                        "is_bot": False,
                        "profile": {
                            "display_name": "Max Lysenko",
                            "real_name": "Max Lysenko",
                            "email": "max@acme.io",
                        },
                    },
                ],
                "response_metadata": {"next_cursor": ""},
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        users, warning = await fetch_slack_users("xoxb-test-token", client=client)

    assert warning is None
    assert users == [
        {
            "id": "U05L402TR",
            "username": "mlysenko",
            "real_name": "Max Lysenko",
            "display_name": "Max Lysenko",
            "email": "max@acme.io",
        }
    ]

    def no_scope_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": False, "error": "missing_scope"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(no_scope_handler)) as client:
        users2, warning2 = await fetch_slack_users("xoxb-test-token", client=client)

    assert users2 == []
    assert warning2 == "missing_scope:users:read"


async def test_send_project_test_alert_success_and_permanent_failure():
    captured_body: dict = {}

    def ok_handler(request: httpx.Request) -> httpx.Response:
        captured_body.update(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"ok": True, "ts": "1733300000.000100"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(ok_handler)) as client:
        ts, latency_ms = await send_project_test_alert(
            bot_token="xoxb-test",
            channel_id="C07PAY91K2",
            project_name="Core Payment Gateway",
            project_slug="core-payment-gateway",
            actor_email="admin@acme.com",
            client=client,
        )

    assert ts == "1733300000.000100"
    assert latency_ms >= 1
    assert captured_body["channel"] == "C07PAY91K2"
    assert "Core Payment Gateway" in captured_body["text"]

    def fail_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": False, "error": "not_in_channel"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(fail_handler)) as client:
        with pytest.raises(SlackPermanentError, match="not_in_channel"):
            await send_project_test_alert(
                bot_token="xoxb-test",
                channel_id="C07PAY91K2",
                project_name="Core",
                project_slug="core",
                client=client,
            )


async def test_router_channels_users_and_test_alert_handlers():
    db = AsyncMock()
    user = _mock_user()
    project_id = uuid.uuid4()

    # Not connected -> connected=False cleanly
    with patch.object(slack_router_module, "load_provider_credentials", return_value=None):
        ch_res = await list_slack_channels(user=user, db=db)
        usr_res = await list_slack_users(user=user, db=db)
    assert ch_res.connected is False and ch_res.channels == []
    assert usr_res.connected is False and usr_res.users == []

    # Connected -> returns channels and users
    with (
        patch.object(slack_router_module, "load_provider_credentials", return_value="xoxb-123"),
        patch.object(
            slack_router_module,
            "fetch_slack_channels",
            return_value=(
                [{"id": "C07PAY91K2", "name": "alerts", "is_private": False, "is_member": True}],
                None,
            ),
        ),
        patch.object(
            slack_router_module,
            "fetch_slack_users",
            return_value=(
                [
                    {
                        "id": "U04K892QA",
                        "username": "olenak",
                        "real_name": "Olena Kovalenko",
                        "display_name": "Olena Kovalenko",
                        "email": "olena@acme.io",
                    }
                ],
                None,
            ),
        ),
    ):
        ch_ok = await list_slack_channels(user=user, db=db)
        usr_ok = await list_slack_users(user=user, db=db)
    assert ch_ok.connected is True and ch_ok.channels[0].name == "alerts"
    assert usr_ok.connected is True and usr_ok.users[0].id == "U04K892QA"

    # test-alert 404 when project missing
    with patch.object(
        slack_router_module, "get_project_for_slack", side_effect=ProjectNotFoundError
    ):
        with pytest.raises(HTTPException) as exc404:
            await trigger_project_test_alert(project_id, None, user=user, db=db)
        assert exc404.value.status_code == 404

    # test-alert 400 when no channel bound
    proj_no_ch = SimpleNamespace(id=project_id, name="Core", slug="core", slack_channel_id=None)
    with patch.object(slack_router_module, "get_project_for_slack", return_value=proj_no_ch):
        with pytest.raises(HTTPException) as exc400:
            await trigger_project_test_alert(project_id, None, user=user, db=db)
        assert exc400.value.status_code == 400

    # test-alert 502 when Slack rejects message
    proj_ok = SimpleNamespace(
        id=project_id, name="Core", slug="core", slack_channel_id="C07PAY91K2"
    )
    with (
        patch.object(slack_router_module, "get_project_for_slack", return_value=proj_ok),
        patch.object(slack_router_module, "load_provider_credentials", return_value="xoxb-123"),
        patch.object(
            slack_router_module,
            "send_project_test_alert",
            side_effect=SlackPermanentError("not_in_channel"),
        ),
    ):
        with pytest.raises(HTTPException) as exc502:
            await trigger_project_test_alert(project_id, None, user=user, db=db)
        assert exc502.value.status_code == 502

    # test-alert 200 success
    with (
        patch.object(slack_router_module, "get_project_for_slack", return_value=proj_ok),
        patch.object(slack_router_module, "load_provider_credentials", return_value="xoxb-123"),
        patch.object(
            slack_router_module,
            "send_project_test_alert",
            return_value=("1733300000.000200", 184),
        ),
    ):
        res_ok = await trigger_project_test_alert(project_id, None, user=user, db=db)
    assert res_ok.ok is True
    assert res_ok.slack_channel_id == "C07PAY91K2"
    assert res_ok.message_ts == "1733300000.000200"
    assert res_ok.latency_ms == 184
