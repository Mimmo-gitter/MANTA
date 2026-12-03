"""TASK-314-2: manual trigger for ADR extraction."""

import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.adr.extraction import enqueue_adr_extract_job
from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.db.models.models import Repository
from app.db.session import get_tenant_db

router = APIRouter(prefix="/api/v1/adrs", tags=["ADR Knowledge Management"])
require_adr_reviewer = require_permission(Permission.APPROVE_ADR_TENANT_PRIVATE)


class ExtractAdrRequest(BaseModel):
    repository_id: uuid.UUID


class ExtractAdrResponse(BaseModel):
    job_id: str
    repository_id: uuid.UUID
    status: str = "queued"


@router.post(
    "/extract", response_model=ExtractAdrResponse, status_code=status.HTTP_202_ACCEPTED
)
async def trigger_adr_extraction(
    payload: ExtractAdrRequest,
    user: TokenClaims = Depends(require_adr_reviewer),
    db: AsyncSession = Depends(get_tenant_db),
) -> ExtractAdrResponse:
    repo = (
        await db.execute(
            select(Repository.id).where(
                Repository.id == payload.repository_id,
                Repository.tenant_id == user.tenant_uuid,
            )
        )
    ).scalar_one_or_none()
    if repo is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Repository not found.")
    try:
        job_id = await enqueue_adr_extract_job(
            tenant_id=user.tenant_uuid,
            repository_id=payload.repository_id,
            trigger="manual",
        )
    except Exception as exc:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, detail="Job queue unavailable."
        ) from exc
    return ExtractAdrResponse(job_id=job_id, repository_id=payload.repository_id)
