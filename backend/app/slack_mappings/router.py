"""TASK-306-1: Tenant Admin CRUD for Slack channel binding and GitHub -> Slack mappings.

Every route requires MANAGE_WEBHOOK_INTEGRATIONS (TENANT_ADMIN only), so Developers get 403.
"""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.db.session import get_tenant_db
from app.slack_mappings.schemas import (
    GithubSlackMappingRequest,
    GithubSlackMappingResponse,
    ProjectSlackChannelRequest,
    ProjectSlackChannelResponse,
)
from app.slack_mappings.service import (
    MappingConflictError,
    MappingNotFoundError,
    ProjectNotFoundError,
    create_mapping,
    delete_mapping,
    get_project_slack_channel,
    list_mappings,
    set_project_slack_channel,
    update_mapping,
)

router = APIRouter(prefix="/api/v1/slack", tags=["Slack Mappings"])

require_tenant_admin = require_permission(Permission.MANAGE_WEBHOOK_INTEGRATIONS)


@router.get("/mappings", response_model=list[GithubSlackMappingResponse])
async def list_github_slack_mappings(
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> list[GithubSlackMappingResponse]:
    rows = await list_mappings(db, user.tenant_uuid)
    return [GithubSlackMappingResponse.model_validate(row) for row in rows]


@router.post(
    "/mappings", response_model=GithubSlackMappingResponse, status_code=status.HTTP_201_CREATED
)
async def create_github_slack_mapping(
    payload: GithubSlackMappingRequest,
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> GithubSlackMappingResponse:
    try:
        row = await create_mapping(
            db, user.tenant_uuid, payload.github_login, payload.slack_user_id
        )
    except MappingConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return GithubSlackMappingResponse.model_validate(row)


@router.put("/mappings/{mapping_id}", response_model=GithubSlackMappingResponse)
async def update_github_slack_mapping(
    mapping_id: uuid.UUID,
    payload: GithubSlackMappingRequest,
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> GithubSlackMappingResponse:
    try:
        row = await update_mapping(
            db, user.tenant_uuid, mapping_id, payload.github_login, payload.slack_user_id
        )
    except MappingNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Mapping not found."
        ) from exc
    except MappingConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return GithubSlackMappingResponse.model_validate(row)


@router.delete("/mappings/{mapping_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_github_slack_mapping(
    mapping_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> Response:
    try:
        await delete_mapping(db, user.tenant_uuid, mapping_id)
    except MappingNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Mapping not found."
        ) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/projects/{project_id}/channel", response_model=ProjectSlackChannelResponse)
async def get_slack_channel_for_project(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> ProjectSlackChannelResponse:
    try:
        channel_id = await get_project_slack_channel(db, user.tenant_uuid, project_id)
    except ProjectNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Project not found."
        ) from exc
    return ProjectSlackChannelResponse(project_id=project_id, slack_channel_id=channel_id)


@router.put("/projects/{project_id}/channel", response_model=ProjectSlackChannelResponse)
async def set_slack_channel_for_project(
    project_id: uuid.UUID,
    payload: ProjectSlackChannelRequest,
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> ProjectSlackChannelResponse:
    try:
        channel_id = await set_project_slack_channel(
            db, user.tenant_uuid, project_id, payload.slack_channel_id
        )
    except ProjectNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Project not found."
        ) from exc
    return ProjectSlackChannelResponse(project_id=project_id, slack_channel_id=channel_id)
