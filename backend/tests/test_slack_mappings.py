"""TASK-306-1: schema validation + permission matrix checks for Slack mappings."""

from pydantic import ValidationError
import pytest

from app.auth.permissions import Permission
from app.slack_mappings.router import router
from app.slack_mappings.schemas import (
    GithubSlackMappingRequest,
    ProjectSlackChannelRequest,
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


def test_every_route_requires_manage_webhook_integrations():
    assert len(router.routes) == 6
    for route in router.routes:
        required = []
        for dep in route.dependant.dependencies:
            required.extend(getattr(dep.call, "_required_permissions", ()))
        assert Permission.MANAGE_WEBHOOK_INTEGRATIONS in required, route.path
