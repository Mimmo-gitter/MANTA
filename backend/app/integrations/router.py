"""
SCRUM-322 & SCRUM-323: Integrations API Router.

Features:
- Provider connection with live credential verification (GitHub, Jira, Slack).
- Rejection of invalid credentials with HTTP 400 without storing any data.
- Strict administrator authorization (TENANT_ADMIN) with HTTP 403 on non-admin users.
- Automatic AES-256-GCM encryption of stored secrets via encryption_service (SCRUM-321).
- Cryptographically unguessable UUIDv4 webhook URLs bound 1-to-1 to integration and tenant (SCRUM-323).
"""

import logging
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status

from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.integrations.schemas import (
    DiscordConnectRequest,
    GitHubConnectRequest,
    IntegrationConnectResponse,
    IntegrationSummaryResponse,
    JiraConnectRequest,
    JiraProjectMappingCreate,
    JiraProjectMappingResponse,
    JiraProjectOption,
    SlackConnectRequest,
)
from app.integrations.jira_projects import (
    JiraProjectMappingError,
    create_jira_project_mapping,
    delete_jira_project_mapping,
    discover_jira_projects,
    list_jira_project_mappings,
)
from app.integrations.service import (
    delete_tenant_integration,
    generate_webhook_secret,
    get_tenant_integration,
    list_tenant_integrations,
    reconnect_tenant_integration,
    save_or_update_integration,
)
from app.integrations.validators import (
    InvalidCredentialsError,
    validate_discord_credentials,
    validate_github_credentials,
    validate_jira_credentials,
    validate_slack_credentials,
)

logger = logging.getLogger("app.integrations.router")

router = APIRouter(prefix="/api/v1/integrations", tags=["Integrations"])


# SCRUM-306 / SCRUM-322: Enforce MANAGE_WEBHOOK_INTEGRATIONS matrix permission (TENANT_ADMIN only)
require_tenant_admin = require_permission(Permission.MANAGE_WEBHOOK_INTEGRATIONS)


@router.get("/jira/projects", response_model=list[JiraProjectOption])
async def jira_projects(
    integration_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
) -> list[JiraProjectOption]:
    try:
        return await discover_jira_projects(user.tenant_uuid, integration_id)
    except JiraProjectMappingError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@router.get("/jira/mappings", response_model=list[JiraProjectMappingResponse])
async def jira_mappings(
    user: TokenClaims = Depends(require_tenant_admin),
) -> list[JiraProjectMappingResponse]:
    return await list_jira_project_mappings(user.tenant_uuid)


@router.post("/jira/mappings", response_model=JiraProjectMappingResponse, status_code=201)
async def create_jira_mapping(
    payload: JiraProjectMappingCreate,
    user: TokenClaims = Depends(require_tenant_admin),
) -> JiraProjectMappingResponse:
    try:
        return await create_jira_project_mapping(
            user.tenant_uuid,
            integration_id=payload.integration_id,
            project_id=payload.project_id,
            jira_project_key=payload.jira_project_key,
        )
    except JiraProjectMappingError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@router.delete("/jira/mappings/{mapping_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_jira_mapping(
    mapping_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
) -> Response:
    if not await delete_jira_project_mapping(user.tenant_uuid, mapping_id):
        raise HTTPException(status_code=404, detail="Jira project mapping not found")
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/github/connect",
    response_model=IntegrationConnectResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Connect GitHub integration with live credential validation",
)
async def connect_github(
    payload: GitHubConnectRequest,
    request: Request,
    user: TokenClaims = Depends(require_tenant_admin),
) -> IntegrationConnectResponse:
    """
    SCRUM-322: Validates GitHub personal access token / OAuth token against GitHub API.
    SCRUM-323: Generates unique webhook URL for GitHub webhook intake.
    """
    try:
        external_account_id = await validate_github_credentials(payload.access_token)
    except InvalidCredentialsError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    raw_wh_secret = payload.webhook_secret or generate_webhook_secret()
    api_creds = {"access_token": payload.access_token}

    return await save_or_update_integration(
        tenant_id=user.tenant_uuid,
        provider="github",
        external_account_id=external_account_id,
        raw_webhook_secret=raw_wh_secret,
        api_credentials=api_creds,
        base_url=str(request.base_url),
    )


@router.post(
    "/jira/connect",
    response_model=IntegrationConnectResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Connect Jira integration with live credential validation",
)
async def connect_jira(
    payload: JiraConnectRequest,
    request: Request,
    user: TokenClaims = Depends(require_tenant_admin),
) -> IntegrationConnectResponse:
    """
    SCRUM-322: Validates Jira email and API token against Jira REST API.
    SCRUM-323: Generates unique webhook URL for Jira webhook intake.
    """
    try:
        external_account_id = await validate_jira_credentials(
            base_url=payload.base_url,
            email=payload.email,
            api_token=payload.api_token,
        )
    except InvalidCredentialsError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    raw_wh_secret = payload.webhook_secret or generate_webhook_secret()
    api_creds = {
        "base_url": payload.base_url,
        "email": payload.email,
        "api_token": payload.api_token,
    }

    return await save_or_update_integration(
        tenant_id=user.tenant_uuid,
        provider="jira",
        external_account_id=external_account_id,
        raw_webhook_secret=raw_wh_secret,
        api_credentials=api_creds,
        base_url=str(request.base_url),
    )


@router.post(
    "/slack/connect",
    response_model=IntegrationConnectResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Connect Slack integration with live credential validation",
)
async def connect_slack(
    payload: SlackConnectRequest,
    request: Request,
    user: TokenClaims = Depends(require_tenant_admin),
) -> IntegrationConnectResponse:
    """
    SCRUM-322: Validates Slack Bot token against Slack API auth.test.
    SCRUM-323: Generates unique webhook URL for Slack webhook intake.
    """
    try:
        external_account_id = await validate_slack_credentials(payload.bot_token)
    except InvalidCredentialsError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    raw_wh_secret = payload.signing_secret
    api_creds = {"bot_token": payload.bot_token}

    return await save_or_update_integration(
        tenant_id=user.tenant_uuid,
        provider="slack",
        external_account_id=external_account_id,
        raw_webhook_secret=raw_wh_secret,
        api_credentials=api_creds,
        base_url=str(request.base_url),
    )


@router.post(
    "/discord/connect",
    response_model=IntegrationConnectResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Connect Discord integration with live validation & /blocker slash command registration",
)
async def connect_discord(
    payload: DiscordConnectRequest,
    request: Request,
    user: TokenClaims = Depends(require_tenant_admin),
) -> IntegrationConnectResponse:
    """
    TASK-424-1: Validates Discord Bot Token + Guild ID against Discord REST API v10
    (`GET /users/@me`, `GET /guilds/{guild_id}`), resolves `application_id` and Ed25519
    `verify_key` via `GET /oauth2/applications/@me`, automatically registers the `/blocker`
    Guild Slash Command via `PUT /applications/{application_id}/guilds/{guild_id}/commands`,
    encrypts all credentials in the AES-256-GCM vault, and returns the unique Interactions
    Endpoint URL (`/api/v1/webhooks/integrations/{id}`).

    Discord Developer Portal Setup:
    Paste the returned `webhook_url` into Discord Developer Portal -> Your Application ->
    General Information -> **Interactions Endpoint URL** and save so Discord completes
    its Ed25519 `PING` (`type=1`) handshake.
    """
    try:
        validated = await validate_discord_credentials(
            bot_token=payload.bot_token,
            guild_id=payload.guild_id,
            public_key=payload.public_key,
            register_commands=True,
        )
    except InvalidCredentialsError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    api_creds = {
        "bot_token": payload.bot_token,
        "guild_id": validated.guild_id,
        "application_id": validated.application_id,
    }

    return await save_or_update_integration(
        tenant_id=user.tenant_uuid,
        provider="discord",
        external_account_id=validated.guild_id,
        raw_webhook_secret=validated.public_key,
        api_credentials=api_creds,
        base_url=str(request.base_url),
    )


@router.get(
    "",
    response_model=list[IntegrationSummaryResponse],
    summary="List integrations for the current tenant",
)
async def list_integrations(
    request: Request,
    user: TokenClaims = Depends(require_tenant_admin),
) -> list[IntegrationSummaryResponse]:
    """Lists all integrations configured for the tenant with masked secrets."""
    return await list_tenant_integrations(user.tenant_uuid, str(request.base_url))


@router.get(
    "/{integration_id}",
    response_model=IntegrationSummaryResponse,
    summary="Get an integration by ID",
)
async def get_integration(
    integration_id: uuid.UUID,
    request: Request,
    user: TokenClaims = Depends(require_tenant_admin),
) -> IntegrationSummaryResponse:
    """Retrieves an integration for the tenant by ID."""
    res = await get_tenant_integration(user.tenant_uuid, integration_id, str(request.base_url))
    if not res:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Integration '{integration_id}' not found",
        )
    return res


@router.post(
    "/{integration_id}/reconnect",
    response_model=IntegrationSummaryResponse,
    summary="Reconnect and re-validate an existing integration",
)
async def reconnect_integration(
    integration_id: uuid.UUID,
    request: Request,
    user: TokenClaims = Depends(require_tenant_admin),
) -> IntegrationSummaryResponse:
    """Re-validates stored provider credentials and transitions an integration back to connected."""
    try:
        res = await reconnect_tenant_integration(
            user.tenant_uuid, integration_id, str(request.base_url)
        )
    except InvalidCredentialsError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    if not res:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Integration '{integration_id}' not found",
        )
    return res


@router.delete(
    "/{integration_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Disconnect and remove an integration",
)
async def delete_integration(
    integration_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
) -> Response:
    """Removes an integration and invalidates its webhook URL."""
    deleted = await delete_tenant_integration(user.tenant_uuid, integration_id)
    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Integration '{integration_id}' not found",
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
