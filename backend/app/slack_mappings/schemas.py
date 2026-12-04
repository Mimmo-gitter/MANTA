"""TASK-306-1: schemas for Slack channel binding and GitHub -> Slack user mappings."""

from datetime import datetime
import re
import uuid

from pydantic import BaseModel, ConfigDict, Field, field_validator

GITHUB_LOGIN_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$")
SLACK_USER_ID_RE = re.compile(r"^[UW][A-Z0-9]{8,63}$")
SLACK_CHANNEL_ID_RE = re.compile(r"^[CG][A-Z0-9]{8,63}$")


def normalize_github_login(value: str) -> str:
    """GitHub logins are case-insensitive, so we always store them lowercased."""
    cleaned = value.strip().lstrip("@").lower()
    if not GITHUB_LOGIN_RE.match(cleaned):
        raise ValueError("Invalid GitHub login.")
    return cleaned


class GithubSlackMappingRequest(BaseModel):
    github_login: str
    slack_user_id: str

    @field_validator("github_login")
    @classmethod
    def check_github_login(cls, value: str) -> str:
        return normalize_github_login(value)

    @field_validator("slack_user_id")
    @classmethod
    def check_slack_user_id(cls, value: str) -> str:
        cleaned = value.strip().upper()
        if not SLACK_USER_ID_RE.match(cleaned):
            raise ValueError("Slack user id must look like U01ABC2DEF3 or W01ABC2DEF3.")
        return cleaned


class GithubSlackMappingResponse(BaseModel):
    id: uuid.UUID
    github_login: str
    slack_user_id: str
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


def normalize_optional_channel_id(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip().upper()
    if not cleaned:
        return None
    if not SLACK_CHANNEL_ID_RE.match(cleaned):
        raise ValueError("Slack channel id must look like C01ABC2DEF3 or G01ABC2DEF3.")
    return cleaned


class ProjectSlackChannelRequest(BaseModel):
    """Send `slack_channel_id: null` to unlink the channel."""

    slack_channel_id: str | None = None

    @field_validator("slack_channel_id")
    @classmethod
    def check_channel_id(cls, value: str | None) -> str | None:
        return normalize_optional_channel_id(value)


class ProjectSlackChannelResponse(BaseModel):
    project_id: uuid.UUID
    slack_channel_id: str | None = None


class SlackChannelItem(BaseModel):
    id: str
    name: str
    is_private: bool = False
    is_member: bool = False
    num_members: int | None = None


class SlackChannelsListResponse(BaseModel):
    connected: bool
    channels: list[SlackChannelItem] = Field(default_factory=list)
    scope_warning: str | None = None


class SlackUserItem(BaseModel):
    id: str
    username: str
    real_name: str
    display_name: str
    email: str | None = None


class SlackUsersListResponse(BaseModel):
    connected: bool
    users: list[SlackUserItem] = Field(default_factory=list)
    scope_warning: str | None = None


class SlackTestAlertRequest(BaseModel):
    slack_channel_id: str | None = None

    @field_validator("slack_channel_id")
    @classmethod
    def check_channel_id(cls, value: str | None) -> str | None:
        return normalize_optional_channel_id(value)


class SlackTestAlertResponse(BaseModel):
    ok: bool = True
    project_id: uuid.UUID
    slack_channel_id: str
    message_ts: str
    latency_ms: int
