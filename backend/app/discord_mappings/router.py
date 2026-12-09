"""TASK-424-1: Discord channel binding, Guild discovery, and GitHub -> Discord mappings CRUD.

Split RBAC:
- Write endpoints (`POST`/`PUT`/`DELETE /mappings`, `PUT /projects/{id}/channel`),
  channel discovery (`GET /channels`), member discovery (`GET /members`), and
  project channel reads require `MANAGE_WEBHOOK_INTEGRATIONS` (TENANT_ADMIN only -> 403 Developer).
- Read-only `GET /api/v1/discord/mappings` allows `MANAGE_WEBHOOK_INTEGRATIONS` or manager
  reviewer/sprint permissions (TENANT_ADMIN, SCRUM_MASTER, DELIVERY_DIRECTOR, PROJECT_MANAGER)
  so Mobile SCRUM-687 managers never receive HTTP 403 while DEVELOPER still receives HTTP 403.
"""

import uuid

from fastapi import APIRouter, Body, Depends, HTTPException, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.db.session import get_tenant_db
from app.discord_mappings.discord_client import (
    DiscordApiUpstreamError,
    fetch_discord_channels,
    fetch_discord_members,
    send_project_discord_test_alert,
)
from app.discord_mappings.schemas import (
    DiscordChannelItem,
    DiscordChannelsListResponse,
    DiscordMemberItem,
    DiscordMembersListResponse,
    DiscordTestAlertRequest,
    DiscordTestAlertResponse,
    GithubDiscordMappingRequest,
    GithubDiscordMappingResponse,
    ProjectDiscordChannelRequest,
    ProjectDiscordChannelResponse,
)
from app.discord_mappings.service import (
    MappingConflictError,
    MappingNotFoundError,
    ProjectNotFoundError,
    create_mapping,
    delete_mapping,
    get_project_discord_channel,
    get_project_for_discord,
    list_mappings,
    load_discord_guild_credentials,
    set_project_discord_channel,
    update_mapping,
)

router = APIRouter(prefix="/api/v1/discord", tags=["Discord Mappings"])

require_tenant_admin = require_permission(Permission.MANAGE_WEBHOOK_INTEGRATIONS)
require_mapping_reader = require_permission(
    Permission.MANAGE_WEBHOOK_INTEGRATIONS,
    Permission.REASSIGN_PR_REVIEWER_MOBILE,
    Permission.VIEW_SPRINT_BURNDOWN_WIP,
)


@router.get("/mappings", response_model=list[GithubDiscordMappingResponse])
async def list_github_discord_mappings(
    user: TokenClaims = Depends(require_mapping_reader),
    db: AsyncSession = Depends(get_tenant_db),
) -> list[GithubDiscordMappingResponse]:
    rows = await list_mappings(db, user.tenant_uuid)
    return [GithubDiscordMappingResponse.model_validate(row) for row in rows]


@router.post(
    "/mappings",
    response_model=GithubDiscordMappingResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_github_discord_mapping(
    payload: GithubDiscordMappingRequest,
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> GithubDiscordMappingResponse:
    try:
        row = await create_mapping(
            db, user.tenant_uuid, payload.github_login, payload.discord_user_id
        )
    except MappingConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return GithubDiscordMappingResponse.model_validate(row)


@router.put("/mappings/{mapping_id}", response_model=GithubDiscordMappingResponse)
async def update_github_discord_mapping(
    mapping_id: uuid.UUID,
    payload: GithubDiscordMappingRequest,
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> GithubDiscordMappingResponse:
    try:
        row = await update_mapping(
            db, user.tenant_uuid, mapping_id, payload.github_login, payload.discord_user_id
        )
    except MappingNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Mapping not found."
        ) from exc
    except MappingConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return GithubDiscordMappingResponse.model_validate(row)


@router.delete("/mappings/{mapping_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_github_discord_mapping(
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


@router.get("/projects/{project_id}/channel", response_model=ProjectDiscordChannelResponse)
async def get_discord_channel_for_project(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> ProjectDiscordChannelResponse:
    try:
        channel_id = await get_project_discord_channel(db, user.tenant_uuid, project_id)
    except ProjectNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Project not found."
        ) from exc
    return ProjectDiscordChannelResponse(project_id=project_id, discord_channel_id=channel_id)


@router.put("/projects/{project_id}/channel", response_model=ProjectDiscordChannelResponse)
async def set_discord_channel_for_project(
    project_id: uuid.UUID,
    payload: ProjectDiscordChannelRequest,
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> ProjectDiscordChannelResponse:
    try:
        channel_id = await set_project_discord_channel(
            db, user.tenant_uuid, project_id, payload.discord_channel_id
        )
    except ProjectNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Project not found."
        ) from exc
    return ProjectDiscordChannelResponse(project_id=project_id, discord_channel_id=channel_id)


@router.get("/channels", response_model=DiscordChannelsListResponse)
async def list_discord_channels(
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> DiscordChannelsListResponse:
    creds = await load_discord_guild_credentials(db, tenant_id=user.tenant_uuid)
    if not creds:
        return DiscordChannelsListResponse(connected=False, channels=[])

    bot_token, guild_id = creds
    try:
        channels, permission_warning = await fetch_discord_channels(bot_token, guild_id)
    except DiscordApiUpstreamError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Discord API error: {exc.message}",
        ) from exc

    return DiscordChannelsListResponse(
        connected=True,
        channels=[DiscordChannelItem(**item) for item in channels],
        permission_warning=permission_warning,
    )


@router.get("/members", response_model=DiscordMembersListResponse)
async def list_discord_members(
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> DiscordMembersListResponse:
    creds = await load_discord_guild_credentials(db, tenant_id=user.tenant_uuid)
    if not creds:
        return DiscordMembersListResponse(connected=False, members=[])

    bot_token, guild_id = creds
    try:
        members, permission_warning = await fetch_discord_members(bot_token, guild_id)
    except DiscordApiUpstreamError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Discord API error: {exc.message}",
        ) from exc

    return DiscordMembersListResponse(
        connected=True,
        members=[DiscordMemberItem(**item) for item in members],
        permission_warning=permission_warning,
    )


@router.post("/projects/{project_id}/test-alert", response_model=DiscordTestAlertResponse)
async def trigger_project_discord_test_alert(
    project_id: uuid.UUID,
    payload: DiscordTestAlertRequest | None = Body(default=None),
    user: TokenClaims = Depends(require_tenant_admin),
    db: AsyncSession = Depends(get_tenant_db),
) -> DiscordTestAlertResponse:
    try:
        project = await get_project_for_discord(db, user.tenant_uuid, project_id)
    except ProjectNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Project not found."
        ) from exc

    target_channel = (
        payload.discord_channel_id if payload is not None and payload.discord_channel_id else None
    ) or project.discord_channel_id
    if not target_channel:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No Discord alert channel is configured for this project.",
        )

    creds = await load_discord_guild_credentials(db, tenant_id=user.tenant_uuid)
    if not creds:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Discord guild integration is not connected.",
        )

    bot_token, _guild_id = creds
    try:
        message_id, latency_ms = await send_project_discord_test_alert(
            bot_token=bot_token,
            channel_id=target_channel,
            project_name=project.name,
            project_slug=project.slug,
            actor_email=user.email,
        )
    except DiscordApiUpstreamError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Unable to deliver Discord test alert: {exc.message}",
        ) from exc

    return DiscordTestAlertResponse(
        ok=True,
        project_id=project_id,
        discord_channel_id=target_channel,
        message_id=message_id,
        latency_ms=latency_ms,
    )
