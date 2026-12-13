"""TASK-306-1 & TASK-424-1: Slack channel binding and GitHub -> Slack mappings CRUD.

Split RBAC:
- Write endpoints, channel binding, channel/user discovery, and test alerts require
  MANAGE_WEBHOOK_INTEGRATIONS (TENANT_ADMIN only).
- Read-only GET /api/v1/slack/mappings allows MANAGE_WEBHOOK_INTEGRATIONS or manager
  reviewer/sprint permissions (TENANT_ADMIN, SCRUM_MASTER, DELIVERY_DIRECTOR, PROJECT_MANAGER)
  so Mobile SCRUM-687 managers can resolve mappings while DEVELOPER still receives HTTP 403.
"""

import uuid

from fastapi import APIRouter, Body, Depends, HTTPException, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.db.session import get_tenant_db
from app.integrations.credentials import load_provider_credentials
from app.notifications.slack_alerts import SlackPermanentError, SlackTransientError
from app.slack_mappings.schemas import (
    GithubSlackMappingRequest,
    GithubSlackMappingResponse,
    ProjectSlackChannelRequest,
    ProjectSlackChannelResponse,
    SlackChannelItem,
    SlackChannelsListResponse,
    SlackTestAlertRequest,
    SlackTestAlertResponse,
    SlackUserItem,
    SlackUsersListResponse,
)
from app.slack_mappings.service import (
    MappingConflictError,
    MappingNotFoundError,
    ProjectNotFoundError,
    create_mapping,
    delete_mapping,
    get_project_for_slack,
    get_project_slack_channel,
    list_mappings,
    set_project_slack_channel,
    update_mapping,
)
from app.slack_mappings.slack_client import (
    SlackApiUpstreamError,
    fetch_slack_channels,
    fetch_slack_users,
    send_project_test_alert,
)

router = APIRouter(prefix="/api/v1/slack", tags=["Slack Mappings"])

require_tenant_admin = require_permission(Permission.MANAGE_WEBHOOK_INTEGRATIONS)
require_mapping_reader = require_permission(
    Permission.MANAGE_WEBHOOK_INTEGRATIONS,
    Permission.REASSIGN_PR_REVIEWER_MOBILE,
    Permission.VIEW_SPRINT_BURNDOWN_WIP,
)


@router.get("/mappings", response_model=list[GithubSlackMappingResponse])
async def list_github_slack_mappings(
    user: TokenClaims = Depends(require_mapping_reader),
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


@router.get("/channels", response_model=SlackChannelsListResponse)
async def list_slack_channels(
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> SlackChannelsListResponse:
    bot_token = await load_provider_credentials(
        db,
        tenant_id=user.tenant_uuid,
        provider="slack",
        key="bot_token",
    )
    if not bot_token:
        return SlackChannelsListResponse(connected=False, channels=[])

    try:
        channels, scope_warning = await fetch_slack_channels(bot_token)
    except SlackApiUpstreamError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Slack API error: {exc.message}",
        ) from exc

    return SlackChannelsListResponse(
        connected=True,
        channels=[SlackChannelItem(**item) for item in channels],
        scope_warning=scope_warning,
    )


@router.get("/users", response_model=SlackUsersListResponse)
async def list_slack_users(
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> SlackUsersListResponse:
    bot_token = await load_provider_credentials(
        db,
        tenant_id=user.tenant_uuid,
        provider="slack",
        key="bot_token",
    )
    if not bot_token:
        return SlackUsersListResponse(connected=False, users=[])

    try:
        users, scope_warning = await fetch_slack_users(bot_token)
    except SlackApiUpstreamError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Slack API error: {exc.message}",
        ) from exc

    return SlackUsersListResponse(
        connected=True,
        users=[SlackUserItem(**item) for item in users],
        scope_warning=scope_warning,
    )


@router.post("/projects/{project_id}/test-alert", response_model=SlackTestAlertResponse)
async def trigger_project_test_alert(
    project_id: uuid.UUID,
    payload: SlackTestAlertRequest | None = Body(default=None),
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> SlackTestAlertResponse:
    try:
        project = await get_project_for_slack(db, user.tenant_uuid, project_id)
    except ProjectNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Project not found."
        ) from exc

    target_channel = (
        payload.slack_channel_id if payload is not None and payload.slack_channel_id else None
    ) or project.slack_channel_id
    if not target_channel:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No Slack alert channel is configured for this project.",
        )

    bot_token = await load_provider_credentials(
        db,
        tenant_id=user.tenant_uuid,
        provider="slack",
        key="bot_token",
        project_id=project_id,
    )
    if not bot_token:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Slack workspace integration is not connected.",
        )

    try:
        message_ts, latency_ms = await send_project_test_alert(
            bot_token=bot_token,
            channel_id=target_channel,
            project_name=project.name,
            project_slug=project.slug,
            actor_email=user.email,
        )
    except SlackPermanentError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Slack rejected the test alert: {exc}",
        ) from exc
    except SlackTransientError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Unable to deliver Slack test alert: {exc}",
        ) from exc

    return SlackTestAlertResponse(
        ok=True,
        project_id=project_id,
        slack_channel_id=target_channel,
        message_ts=message_ts,
        latency_ms=latency_ms,
    )
