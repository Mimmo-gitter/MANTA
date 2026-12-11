"""TASK-314-2: manual trigger for ADR extraction."""

from __future__ import annotations

from typing import Literal, Optional
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import select

from app.adr.extraction import (
    ZERO_SHA,
    enqueue_adr_extract_job,
    queue_name_for_priority,
)
from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.db.models.models import Repository
from app.db.session import get_tenant_db_context
from app.projects import access as project_access

router = APIRouter(prefix="/api/v1/adrs", tags=["ADR Knowledge Management"])
require_adr_reviewer = require_permission(Permission.APPROVE_ADR_TENANT_PRIVATE)


class ExtractAdrRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    repository_id: uuid.UUID
    branch: Optional[str] = Field(default=None, min_length=1, max_length=128)
    commit_sha: Optional[str] = Field(default=None, pattern=r"^[0-9a-fA-F]{40}$")
    priority: Literal["default", "high"] = "default"
    enqueue_generalize: bool = True

    @field_validator("commit_sha")
    @classmethod
    def validate_commit_sha(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        lowered = value.lower()
        if lowered == ZERO_SHA:
            raise ValueError("commit_sha must not be the all-zero SHA")
        return lowered


class ExtractAdrResponse(BaseModel):
    job_id: str
    repository_id: uuid.UUID
    status: str = "queued"
    queue: str
    trigger: str = "manual"


@router.post(
    "/extract",
    response_model=ExtractAdrResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Trigger Git ADR Extraction",
    description=(
        "Enqueue an asynchronous `adr.extract` ARQ job to discover `docs/adr/*.md` files "
        "idempotently, store raw Markdown/paths strictly in `adr_sources`, and create `draft` ADRs."
    ),
)
async def trigger_adr_extraction(
    payload: ExtractAdrRequest,
    request: Request,
    user: TokenClaims = Depends(require_adr_reviewer),
) -> ExtractAdrResponse:
    async with get_tenant_db_context(user.tenant_uuid) as db:
        repo_project_id = (
            await db.execute(
                select(Repository.project_id).where(
                    Repository.id == payload.repository_id,
                    Repository.tenant_id == user.tenant_uuid,
                )
            )
        ).scalar_one_or_none()
    if repo_project_id is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Repository not found.")
    await project_access.assert_project_access(user, repo_project_id)

    redis_override = getattr(request.app.state, "adr_redis", None)
    try:
        job_id = await enqueue_adr_extract_job(
            tenant_id=user.tenant_uuid,
            repository_id=payload.repository_id,
            trigger="manual",
            priority=payload.priority,
            branch=payload.branch,
            commit_sha=payload.commit_sha,
            enqueue_generalize=payload.enqueue_generalize,
            redis_client=redis_override,
        )
    except Exception as exc:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, detail="Job queue unavailable."
        ) from exc
    return ExtractAdrResponse(
        job_id=job_id,
        repository_id=payload.repository_id,
        queue=queue_name_for_priority(payload.priority),
    )
