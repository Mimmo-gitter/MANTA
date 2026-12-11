"""
TASK-401-6: WIPLimit CRUD (per-project, per-status WIP limits) under tenant RLS.

The detector in app/blockers/service.py (WIP_CONGESTION) compares the number of
unresolved issues in a status with `WIPLimit.max_items` for that status.
"""

from datetime import datetime
import uuid

from fastapi import HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.db.models.models import Project, WIPLimit
from app.db.session import get_tenant_db_context


class WIPLimitCreateRequest(BaseModel):
    status: str = Field(
        ..., min_length=1, max_length=64, description="Issue status, e.g. 'In Progress'"
    )
    max_items: int = Field(..., ge=1, le=1000)

    @field_validator("status")
    @classmethod
    def _strip_status(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("status must not be blank")
        return cleaned


class WIPLimitUpdateRequest(BaseModel):
    max_items: int = Field(..., ge=1, le=1000)


class WIPLimitResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    project_id: uuid.UUID
    status: str
    max_items: int
    created_at: datetime


async def _require_project(session, tenant_id: uuid.UUID, project_id: uuid.UUID) -> None:
    found = (
        await session.execute(
            select(Project.id).where(
                Project.id == project_id,
                Project.tenant_id == tenant_id,
                Project.deleted_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if found is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found."
        )


async def _get_limit(
    session, tenant_id: uuid.UUID, project_id: uuid.UUID, wip_limit_id: uuid.UUID
) -> WIPLimit:
    row = (
        await session.execute(
            select(WIPLimit).where(
                WIPLimit.id == wip_limit_id,
                WIPLimit.project_id == project_id,
                WIPLimit.tenant_id == tenant_id,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"WIP limit '{wip_limit_id}' not found."
        )
    return row


async def list_wip_limits(tenant_id: uuid.UUID, project_id: uuid.UUID) -> list[WIPLimitResponse]:
    async with get_tenant_db_context(tenant_id) as session:
        await _require_project(session, tenant_id, project_id)
        rows = (
            (
                await session.execute(
                    select(WIPLimit)
                    .where(WIPLimit.tenant_id == tenant_id, WIPLimit.project_id == project_id)
                    .order_by(WIPLimit.status)
                )
            )
            .scalars()
            .all()
        )
        return [WIPLimitResponse.model_validate(row) for row in rows]


async def create_wip_limit(
    tenant_id: uuid.UUID, project_id: uuid.UUID, payload: WIPLimitCreateRequest
) -> WIPLimitResponse:
    async with get_tenant_db_context(tenant_id) as session:
        await _require_project(session, tenant_id, project_id)
        existing = (
            await session.execute(
                select(WIPLimit).where(
                    WIPLimit.tenant_id == tenant_id,
                    WIPLimit.project_id == project_id,
                    WIPLimit.status == payload.status,
                )
            )
        ).scalar_one_or_none()
        if existing is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"WIP limit for status '{payload.status}' already exists.",
            )
        row = WIPLimit(
            tenant_id=tenant_id,
            project_id=project_id,
            status=payload.status,
            max_items=payload.max_items,
        )
        session.add(row)
        try:
            await session.flush()
        except IntegrityError:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"WIP limit for status '{payload.status}' already exists.",
            )
        await session.refresh(row)
        return WIPLimitResponse.model_validate(row)


async def update_wip_limit(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    wip_limit_id: uuid.UUID,
    payload: WIPLimitUpdateRequest,
) -> WIPLimitResponse:
    async with get_tenant_db_context(tenant_id) as session:
        await _require_project(session, tenant_id, project_id)
        row = await _get_limit(session, tenant_id, project_id, wip_limit_id)
        row.max_items = payload.max_items
        await session.flush()
        await session.refresh(row)
        return WIPLimitResponse.model_validate(row)


async def delete_wip_limit(
    tenant_id: uuid.UUID, project_id: uuid.UUID, wip_limit_id: uuid.UUID
) -> None:
    async with get_tenant_db_context(tenant_id) as session:
        await _require_project(session, tenant_id, project_id)
        row = await _get_limit(session, tenant_id, project_id, wip_limit_id)
        await session.delete(row)
        await session.flush()
