"""TASK-424-1: Pydantic schemas for Discord channel binding and GitHub -> Discord mappings."""

from datetime import datetime
import re
import uuid

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.slack_mappings.schemas import normalize_github_login

DISCORD_SNOWFLAKE_RE = re.compile(r"^\d{17,20}$")


def normalize_discord_snowflake(value: str, *, field_label: str = "Discord ID") -> str:
    cleaned = value.strip()
    if not DISCORD_SNOWFLAKE_RE.match(cleaned):
        raise ValueError(f"{field_label} must be a valid 17-20 digit Discord Snowflake ID.")
    return cleaned


def normalize_optional_discord_channel_id(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    return normalize_discord_snowflake(cleaned, field_label="Discord channel id")


class GithubDiscordMappingRequest(BaseModel):
    github_login: str
    discord_user_id: str

    @field_validator("github_login")
    @classmethod
    def check_github_login(cls, value: str) -> str:
        return normalize_github_login(value)

    @field_validator("discord_user_id")
    @classmethod
    def check_discord_user_id(cls, value: str) -> str:
        return normalize_discord_snowflake(value, field_label="Discord user id")


class GithubDiscordMappingResponse(BaseModel):
    id: uuid.UUID
    github_login: str
    discord_user_id: str
    created_at: datetime
    updated_at: datetime

    model_config = ConfigDict(from_attributes=True)


class ProjectDiscordChannelRequest(BaseModel):
    """Send `discord_channel_id: null` to unlink the channel."""

    discord_channel_id: str | None = None

    @field_validator("discord_channel_id")
    @classmethod
    def check_channel_id(cls, value: str | None) -> str | None:
        return normalize_optional_discord_channel_id(value)


class ProjectDiscordChannelResponse(BaseModel):
    project_id: uuid.UUID
    discord_channel_id: str | None = None


class DiscordChannelItem(BaseModel):
    id: str
    name: str
    type: int = 0
    parent_id: str | None = None
    position: int | None = None


class DiscordChannelsListResponse(BaseModel):
    connected: bool
    channels: list[DiscordChannelItem] = Field(default_factory=list)
    permission_warning: str | None = None


class DiscordMemberItem(BaseModel):
    id: str
    username: str
    global_name: str | None = None
    nick: str | None = None
    display_name: str


class DiscordMembersListResponse(BaseModel):
    connected: bool
    members: list[DiscordMemberItem] = Field(default_factory=list)
    permission_warning: str | None = None


class DiscordTestAlertRequest(BaseModel):
    discord_channel_id: str | None = None

    @field_validator("discord_channel_id")
    @classmethod
    def check_channel_id(cls, value: str | None) -> str | None:
        return normalize_optional_discord_channel_id(value)


class DiscordTestAlertResponse(BaseModel):
    ok: bool = True
    project_id: uuid.UUID
    discord_channel_id: str
    message_id: str
    latency_ms: int
