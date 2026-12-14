"""TASK-312-1 / TASK-425-1: request/response schemas for PR reviewer reassignment, Slack & Discord nudges."""

from typing import Literal, Optional
import uuid

from pydantic import BaseModel, field_validator

from app.slack_mappings.schemas import normalize_github_login


class ReassignReviewerRequest(BaseModel):
    new_reviewer_github_login: str
    remove_reviewer_github_login: Optional[str] = None

    @field_validator("new_reviewer_github_login")
    @classmethod
    def check_new_reviewer(cls, value: str) -> str:
        return normalize_github_login(value)

    @field_validator("remove_reviewer_github_login")
    @classmethod
    def check_removed_reviewer(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        return normalize_github_login(value)


class ReassignReviewerResponse(BaseModel):
    pull_request_id: uuid.UUID
    requested_reviewer: str
    removed_reviewer: Optional[str] = None


class NudgeSlackRequest(BaseModel):
    reviewer_github_login: str
    message: Optional[str] = None

    @field_validator("reviewer_github_login")
    @classmethod
    def check_reviewer(cls, value: str) -> str:
        return normalize_github_login(value)

    @field_validator("message")
    @classmethod
    def check_message(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned[:500] or None


class NudgeSlackResponse(BaseModel):
    pull_request_id: uuid.UUID
    reviewer_github_login: str
    slack_user_id: str
    delivered: bool = True


class NudgeDiscordRequest(BaseModel):
    reviewer_github_login: str
    message: Optional[str] = None

    @field_validator("reviewer_github_login")
    @classmethod
    def check_reviewer(cls, value: str) -> str:
        return normalize_github_login(value)

    @field_validator("message")
    @classmethod
    def check_message(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned[:500] or None


class NudgeDiscordResponse(BaseModel):
    pull_request_id: uuid.UUID
    reviewer_github_login: str
    discord_user_id: str
    delivery_mode: Literal["dm", "channel_mention"]
    channel_id: str
    message_id: Optional[str] = None
    delivered: bool = True
