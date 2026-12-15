"""Pydantic schemas for GDPR Article 17 Compliance & Contributor Erasure (SCRUM-655 / TASK-417-1)."""

from __future__ import annotations

from datetime import datetime
from typing import Literal, Optional
import uuid

from pydantic import BaseModel, ConfigDict, Field, model_validator


class AnonymizeContributorRequest(BaseModel):
    """Target contributor identifier(s) for GDPR Article 17 irreversible anonymization."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    pseudonym_id: Optional[str] = Field(default=None, min_length=1, max_length=128)
    contributor_id: Optional[str] = Field(default=None, min_length=1, max_length=128)
    user_id: Optional[uuid.UUID] = None
    email: Optional[str] = Field(default=None, min_length=3, max_length=255)
    github_handle: Optional[str] = Field(default=None, min_length=1, max_length=255)
    reason: Optional[str] = Field(default=None, max_length=500)

    @model_validator(mode="after")
    def _require_at_least_one_identifier(self) -> "AnonymizeContributorRequest":
        if not any(
            [
                self.pseudonym_id,
                self.contributor_id,
                self.user_id,
                self.email,
                self.github_handle,
            ]
        ):
            raise ValueError(
                "At least one identifier (pseudonym_id, contributor_id, user_id, email, or github_handle) is required."
            )
        return self


class AnonymizeContributorResponse(BaseModel):
    """Verification receipt returned after GDPR Article 17 cryptographic erasure."""

    pseudonym_id: str
    tenant_id: uuid.UUID
    status: Literal["ERASED", "ALREADY_ERASED"]
    erased_at: datetime
    salt_destroyed: bool
    salt_destruction_queued: bool = False
    postgres_pii_overwritten: bool = True
    discord_mappings_scrubbed: int = 0
    slack_mappings_scrubbed: int = 0
    metric_snapshots_unlinked: int = 0
    vectors_purged: int = 0
    redis_entries_trimmed: int = 0
    reembed_jobs_queued: int = 0
    audit_log_id: Optional[uuid.UUID] = None
    detail: str


class ErasurePreviewBreakdown(BaseModel):
    contributor: int = 0
    salts: int = 0
    discord_mappings: int = 0
    slack_mappings: int = 0
    metric_snapshots: int = 0
    anonymized_adrs: int = 0
    adr_sources: int = 0


class ErasurePreviewResponse(BaseModel):
    pseudonym_id: str
    estimated_records: int
    breakdown: ErasurePreviewBreakdown
