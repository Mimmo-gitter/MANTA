from typing import Optional
import uuid

from fastapi import APIRouter, Body, Depends, Header, Query, Request, Response, status

from app.auth.permissions import (
    Permission,
    require_permission,
)
from app.auth.schemas import TokenClaims
from app.blockers.acknowledge import (
    AcknowledgeRiskRequest,
    AcknowledgeRiskResponse,
    acknowledge_risk,
)
from app.dora.schemas import DoraMetricsResponse, DoraWindow
from app.dora.service import (
    get_project_dora_metrics as get_project_dora_metrics_service,
    resolve_dora_timeframe_days,
)
from app.projects.access import require_project_access
from app.projects.dashboard_state import (
    DashboardStateResponse,
    get_dashboard_state_response,
)
from app.projects.flow_metrics import (
    get_burndown_response,
    get_flow_metrics_response,
    list_project_sprints_response,
)
from app.projects.health_service import (
    get_project_health_config as get_project_health_config_service,
    handle_project_health_signal_http,
    list_project_health_signals as list_project_health_signals_service,
    rotate_project_health_secret as rotate_project_health_secret_service,
    update_project_health_config as update_project_health_config_service,
)
from app.projects.schemas import (
    DeploymentSignalResponse,
    ProjectMemberAssignRequest,
    ProjectMemberResponse,
    DeploymentSignalUpdateRequest,
    HealthProbeConfigResponse,
    HealthProbeConfigUpdateRequest,
    HealthSignalIngestResponse,
    ProductionFailureResponse,
    ProjectCreateRequest,
    ProjectIncidentResponse,
    ProjectResponse,
    ProjectUpdateRequest,
    RepositoryLinkRequest,
    RepositoryResponse,
)
from app.projects.wip_limits import (
    WIPLimitCreateRequest,
    WIPLimitResponse,
    WIPLimitUpdateRequest,
    create_wip_limit,
    delete_wip_limit,
    list_wip_limits,
    update_wip_limit,
)
from app.scope_creep.service import (
    ScopeAlertDetailResponse,
    ScopeAlertHistoryResponse,
    ScopeAlertResponse,
    ScopeAlertReviewRequest,
    get_scope_alert_detail,
    get_scope_alert_history,
    list_scope_alerts,
    review_scope_alert,
)
from app.projects.service import (
    archive_project as archive_project_service,
    assign_project_member as assign_project_member_service,
    list_project_members as list_project_members_service,
    create_project as create_project_service,
    get_deployment_signal as get_deployment_signal_service,
    get_project as get_project_service,
    link_repository as link_repository_service,
    list_project_incidents as list_project_incidents_service,
    list_projects as list_projects_service,
    unlink_repository as unlink_repository_service,
    update_deployment_signal as update_deployment_signal_service,
    update_project as update_project_service,
)

router = APIRouter(prefix="/api/v1/projects", tags=["Projects", "Sprint & Risk Management"])

# Permissions:
# - Mutations (create project, link/unlink repos) require administrative tenant control:
#   Permission.MANAGE_WEBHOOK_INTEGRATIONS strictly grants access ONLY to TENANT_ADMIN (HTTP 403 for DEVELOPER).
# - Queries (list, get project) require project viewing authority:
#   Permission.VIEW_PROJECT_DORA allows authorized tenant roles.
require_tenant_admin = require_permission(Permission.MANAGE_WEBHOOK_INTEGRATIONS)
require_project_view = require_permission(Permission.VIEW_PROJECT_DORA)

# ABAC (TASK-304-1): RBAC permission first, then project_members assignment (HTTP 403).
require_project_member_dora = require_project_access(Permission.VIEW_PROJECT_DORA)
require_project_member_flow = require_project_access(Permission.VIEW_SPRINT_BURNDOWN_WIP)
require_scope_alert_access = require_project_access(Permission.RECEIVE_SCOPE_CREEP_ALERT)


# ==============================================================================
# SCRUM-377: PROJECT CRUD & REPOSITORY LINKING ENDPOINTS
# ==============================================================================


@router.post(
    "",
    response_model=ProjectResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create a new project",
    description="Creates a project record scoped to the authenticated tenant under PostgreSQL RLS.",
)
async def create_project(
    payload: ProjectCreateRequest,
    user: TokenClaims = Depends(require_tenant_admin),
) -> ProjectResponse:
    """Creates a new project under the caller's tenant context. Requires TENANT_ADMIN."""
    return await create_project_service(user.tenant_uuid, user, payload)


@router.get(
    "",
    response_model=list[ProjectResponse],
    summary="List accessible projects",
    description="Returns projects accessible to the authenticated user.",
)
async def list_projects(
    user: TokenClaims = Depends(require_project_view),
) -> list[ProjectResponse]:
    return await list_projects_service(
        user.tenant_uuid,
        user,
    )


@router.get(
    "/{project_id}",
    response_model=ProjectResponse,
    summary="Get project by ID",
    description="Retrieves single project by ID with its linked repositories under tenant RLS isolation.",
)
async def get_project(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_project_member_dora),
) -> ProjectResponse:
    """Retrieves project details. Returns HTTP 404 if project is missing or cross-tenant."""
    return await get_project_service(user.tenant_uuid, project_id)


@router.patch(
    "/{project_id}",
    response_model=ProjectResponse,
    summary="Update project metadata and thresholds",
    description="Updates project name, slug, description, or DORA/WIP thresholds. Requires TENANT_ADMIN.",
)
async def update_project(
    project_id: uuid.UUID,
    payload: ProjectUpdateRequest,
    user: TokenClaims = Depends(require_tenant_admin),
) -> ProjectResponse:
    """Updates an existing project under caller's tenant context."""
    return await update_project_service(user.tenant_uuid, project_id, payload)


@router.delete(
    "/{project_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Archive a project",
    description="Soft-archives a project and removes it from active listings. Requires TENANT_ADMIN.",
)
async def archive_project(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
) -> Response:
    """Archives an active project under caller's tenant context."""
    await archive_project_service(user.tenant_uuid, project_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get(
    "/{project_id}/incidents",
    response_model=list[ProjectIncidentResponse],
    summary="List production failure incidents for a project",
    description="Lists incidents recorded against the project for Change Failure Rate and MTTR tracking.",
)
async def list_project_incidents(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_project_view),
) -> list[ProjectIncidentResponse]:
    """Lists incidents recorded for a project under tenant RLS."""
    return await list_project_incidents_service(user.tenant_uuid, project_id)


@router.get(
    "/{project_id}/dora-metrics",
    response_model=DoraMetricsResponse,
    tags=["DORA & Delivery Analytics"],
    summary="Get Project DORA Metrics",
    description=(
        "Retrieve verified rolling 14-day or 30-day DORA metrics (nullable aggregates, "
        "authoritative_deployment_signal, diagnostic notes, and contiguous UTC daily trend series) "
        "for an active project under tenant RLS."
    ),
)
async def get_project_dora_metrics(
    project_id: uuid.UUID,
    request: Request,
    timeframe_days: int = Query(
        default=30,
        description="Rolling evaluation window in days (14 or 30).",
        json_schema_extra={"enum": [14, 30]},
    ),
    window: Optional[DoraWindow] = Query(
        default=None,
        include_in_schema=False,
    ),
    user: TokenClaims = Depends(require_project_member_dora),
) -> DoraMetricsResponse:
    """Retrieve verified rolling DORA metrics for a project under tenant RLS."""
    resolved_days = resolve_dora_timeframe_days(
        timeframe_days=timeframe_days,
        window=window,
        has_explicit_timeframe="timeframe_days" in request.query_params,
    )
    return await get_project_dora_metrics_service(
        user.tenant_uuid,
        project_id,
        timeframe_days=resolved_days,
    )


@router.post(
    "/{project_id}/repositories",
    response_model=RepositoryResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Link a repository to a project",
    description="Links a GitHub repository to the project and creates project_link record. Requires TENANT_ADMIN.",
)
async def link_repository(
    project_id: uuid.UUID,
    payload: RepositoryLinkRequest,
    user: TokenClaims = Depends(require_tenant_admin),
) -> RepositoryResponse:
    """Links repository to project under tenant context. Enforces unique repository linking."""
    return await link_repository_service(user.tenant_uuid, project_id, payload)


@router.delete(
    "/{project_id}/repositories/{repo_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Unlink repository from project",
    description="Unlinks a repository and removes its project_link entry. Requires TENANT_ADMIN.",
)
async def unlink_repository(
    project_id: uuid.UUID,
    repo_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
) -> Response:
    """Unlinks a repository from a project. Returns HTTP 204 No Content on success."""
    await unlink_repository_service(user.tenant_uuid, project_id, repo_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ==============================================================================
# SCRUM-383: DEPLOYMENT SIGNAL CONFIGURATION ENDPOINTS (US-18)
# ==============================================================================


@router.get(
    "/{project_id}/deployment-signal",
    response_model=DeploymentSignalResponse,
    summary="Get project authoritative deployment signal",
    description="Retrieves the active deployment signal configuration for the project under tenant RLS.",
)
async def get_deployment_signal(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_project_view),
) -> DeploymentSignalResponse:
    """Retrieves authoritative production deployment signal. Requires project view permission."""
    return await get_deployment_signal_service(user.tenant_uuid, project_id)


@router.patch(
    "/{project_id}/deployment-signal",
    response_model=DeploymentSignalResponse,
    summary="Update project authoritative deployment signal",
    description="Updates the authoritative production deployment signal. Requires TENANT_ADMIN.",
)
async def update_deployment_signal(
    project_id: uuid.UUID,
    payload: DeploymentSignalUpdateRequest,
    user: TokenClaims = Depends(require_tenant_admin),
) -> DeploymentSignalResponse:
    """Updates authoritative production deployment signal. Requires TENANT_ADMIN."""
    return await update_deployment_signal_service(user.tenant_uuid, project_id, payload)


# ==============================================================================
# SCRUM-452 / SCRUM-453: PRODUCTION HEALTH SIGNAL INGESTION & CONFIG (US-68)
# ==============================================================================


@router.post(
    "/{project_id}/health-signals",
    response_model=HealthSignalIngestResponse,
    status_code=status.HTTP_200_OK,
    summary="Ingest authenticated production health probe signal",
    description=(
        "Ingests FAIL/PASS production health signals verified by HMAC-SHA256 signature, "
        "webhook secret token, or authorized OIDC Bearer JWT, driving the idempotent "
        "production_failures state machine (US-68 / Task 68.3 & Task 68.4)."
    ),
)
async def ingest_project_health_signal(
    project_id: uuid.UUID,
    request: Request,
    x_tenant_id: str | None = Header(None, alias="X-Tenant-ID"),
) -> HealthSignalIngestResponse:
    """Ingest production health probe FAIL/PASS signal with HMAC/token/JWT auth."""
    return await handle_project_health_signal_http(
        project_id=project_id,
        request=request,
        x_tenant_id=x_tenant_id,
    )


ingest_project_health_signal._required_permissions = frozenset(  # type: ignore[attr-defined]
    {
        Permission.INGEST_PROJECT_DEPLOYMENTS.value,
        Permission.MANAGE_WEBHOOK_INTEGRATIONS.value,
    }
)


@router.get(
    "/{project_id}/health-signals",
    response_model=list[ProductionFailureResponse],
    summary="List project production failure sessions",
    description="Retrieves recorded production health failure sessions for a project under tenant RLS.",
)
async def list_project_health_signals(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_project_view),
) -> list[ProductionFailureResponse]:
    """Lists production_failures sessions recorded for the project."""
    return await list_project_health_signals_service(user.tenant_uuid, project_id)


@router.get(
    "/{project_id}/health-config",
    response_model=HealthProbeConfigResponse,
    summary="Get project health probe configuration",
    description="Retrieves health probe webhook configuration, URLs, masked secret, and live health status.",
)
async def get_project_health_config(
    project_id: uuid.UUID,
    request: Request,
    user: TokenClaims = Depends(require_project_view),
) -> HealthProbeConfigResponse:
    """Retrieves health probe webhook configuration for the project."""
    return await get_project_health_config_service(
        user.tenant_uuid,
        project_id,
        str(request.base_url),
    )


@router.patch(
    "/{project_id}/health-config",
    response_model=HealthProbeConfigResponse,
    summary="Update project health probe configuration",
    description="Updates project health probe settings and optional custom webhook secret. Requires TENANT_ADMIN.",
)
async def update_project_health_config(
    project_id: uuid.UUID,
    payload: HealthProbeConfigUpdateRequest,
    request: Request,
    user: TokenClaims = Depends(require_tenant_admin),
) -> HealthProbeConfigResponse:
    """Updates health probe configuration for the project. Requires TENANT_ADMIN."""
    return await update_project_health_config_service(
        user.tenant_uuid,
        project_id,
        payload,
        str(request.base_url),
    )


@router.post(
    "/{project_id}/health-config/rotate-secret",
    response_model=HealthProbeConfigResponse,
    summary="Rotate project health webhook HMAC secret",
    description="Generates a new AES-256-GCM encrypted HMAC secret for the project health probe webhook.",
)
async def rotate_project_health_secret(
    project_id: uuid.UUID,
    request: Request,
    user: TokenClaims = Depends(require_tenant_admin),
) -> HealthProbeConfigResponse:
    """Rotates the HMAC webhook secret for the project's health probe."""
    return await rotate_project_health_secret_service(
        user.tenant_uuid,
        project_id,
        str(request.base_url),
    )


# ==============================================================================
# SPRINT & FLOW ENDPOINTS
# ==============================================================================


@router.get(
    "/{project_id}/sprints",
    summary="List project sprints",
    description="Returns all sprints stored for the specified project.",
)
async def list_project_sprints(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_project_member_flow),
) -> list[dict]:
    """Lists all stored sprints for a project under tenant isolation and project ABAC."""
    return await list_project_sprints_response(
        user.tenant_uuid,
        project_id,
    )


@router.get(
    "/{project_id}/sprints/burndown",
    summary="Sprint burndown",
    description="Daily remaining story points and ideal burndown line for a sprint.",
)
async def get_sprint_burndown(
    project_id: uuid.UUID,
    sprint_id: Optional[uuid.UUID] = Query(default=None),
    user: TokenClaims = Depends(require_project_member_flow),
) -> dict:
    """Daily remaining_sp and linear ideal_sp across the sprint date range."""
    return await get_burndown_response(user.tenant_uuid, project_id, sprint_id)


@router.get(
    "/{project_id}/flow-metrics",
    summary="Sprint flow metrics",
    description="Burndown series plus current WIP counts by status compared with WIP limits.",
)
async def get_flow_metrics(
    project_id: uuid.UUID,
    sprint_id: Optional[uuid.UUID] = Query(default=None),
    user: TokenClaims = Depends(require_project_member_flow),
) -> dict:
    """Burndown series and WIP status counts versus wip_limits."""
    return await get_flow_metrics_response(user.tenant_uuid, project_id, sprint_id)


@router.get(
    "/{project_id}/dashboard-state",
    response_model=DashboardStateResponse,
    tags=["DORA & Delivery Analytics"],
    summary="Dashboard state snapshot",
    description=(
        "Authoritative full-state snapshot: DORA aggregates, active risk alerts and the latest "
        "Redis Stream last_seq. Used on first load and after REPLAY_GAP. Requires project membership."
    ),
)
async def get_dashboard_state(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_project_member_dora),
) -> DashboardStateResponse:
    """DORA aggregates + active risks + stream last_seq under tenant RLS and project ABAC."""
    return await get_dashboard_state_response(user.tenant_uuid, project_id)


@router.post(
    "/{project_id}/risks/{risk_id}/acknowledge",
    response_model=AcknowledgeRiskResponse,
)
async def acknowledge_project_risk(
    project_id: uuid.UUID,
    risk_id: uuid.UUID,
    request: Request,
    payload: AcknowledgeRiskRequest | None = Body(default=None),
    user: TokenClaims = Depends(require_project_member_dora),
):
    return await acknowledge_risk(
        current_user=user,
        project_id=project_id,
        risk_id=risk_id,
        request=request,
        payload=payload,
    )


# ==============================================================================
# TASK-401-6: WIP LIMITS (used by the WIP_CONGESTION detector)
# ==============================================================================


@router.get(
    "/{project_id}/wip-limits",
    response_model=list[WIPLimitResponse],
    summary="List WIP limits",
    description="Per-status WIP limits of a project. Requires project membership.",
)
async def list_project_wip_limits(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_project_member_flow),
) -> list[WIPLimitResponse]:
    return await list_wip_limits(user.tenant_uuid, project_id)


@router.post(
    "/{project_id}/wip-limits",
    response_model=WIPLimitResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create WIP limit",
    description="Creates a WIP limit for one status. HTTP 409 if the status already has one.",
)
async def create_project_wip_limit(
    project_id: uuid.UUID,
    payload: WIPLimitCreateRequest,
    user: TokenClaims = Depends(require_tenant_admin),
) -> WIPLimitResponse:
    return await create_wip_limit(user.tenant_uuid, project_id, payload)


@router.patch(
    "/{project_id}/wip-limits/{wip_limit_id}",
    response_model=WIPLimitResponse,
    summary="Update WIP limit",
)
async def update_project_wip_limit(
    project_id: uuid.UUID,
    wip_limit_id: uuid.UUID,
    payload: WIPLimitUpdateRequest,
    user: TokenClaims = Depends(require_tenant_admin),
) -> WIPLimitResponse:
    return await update_wip_limit(user.tenant_uuid, project_id, wip_limit_id, payload)


@router.delete(
    "/{project_id}/wip-limits/{wip_limit_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete WIP limit",
)
async def delete_project_wip_limit(
    project_id: uuid.UUID,
    wip_limit_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
) -> Response:
    await delete_wip_limit(user.tenant_uuid, project_id, wip_limit_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ==============================================================================
# SCOPE CREEP ALERTS & PROJECT MEMBERS ENDPOINTS
# ==============================================================================


@router.get(
    "/{project_id}/scope-alerts",
    response_model=list[ScopeAlertResponse],
    tags=["Scope Creep"],
    summary="List scope creep alerts",
    description=(
        "Two-stage (lexical + LLM) POSSIBLE_SCOPE_CHANGE alerts of a project. "
        "Open and acknowledged alerts by default."
    ),
)
async def get_scope_creep_alerts(
    project_id: uuid.UUID,
    include_resolved: bool = Query(default=False),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    user: TokenClaims = Depends(require_scope_alert_access),
) -> list[ScopeAlertResponse]:
    return await list_scope_alerts(
        user.tenant_uuid,
        project_id,
        include_resolved=include_resolved,
        limit=limit,
        offset=offset,
    )


@router.get(
    "/{project_id}/scope-alerts/{risk_id}",
    response_model=ScopeAlertDetailResponse,
    tags=["Scope Creep"],
    summary="Scope creep alert detail with Rev A vs Rev B diff",
    description="Both acceptance-criteria revisions plus word-level diff segments (equal/insert/delete).",
)
async def get_scope_creep_alert_detail(
    project_id: uuid.UUID,
    risk_id: uuid.UUID,
    user: TokenClaims = Depends(require_scope_alert_access),
) -> ScopeAlertDetailResponse:
    return await get_scope_alert_detail(user.tenant_uuid, project_id, risk_id)


@router.get(
    "/{project_id}/scope-alerts/{risk_id}/history",
    response_model=ScopeAlertHistoryResponse,
    tags=["Scope Creep"],
    summary="Scope creep alert history",
    description="Chronological history of acceptance criteria changes and review events.",
)
async def get_scope_creep_alert_history(
    project_id: uuid.UUID,
    risk_id: uuid.UUID,
    user: TokenClaims = Depends(require_scope_alert_access),
) -> ScopeAlertHistoryResponse:
    return await get_scope_alert_history(
        user.tenant_uuid,
        project_id,
        risk_id,
    )


@router.post(
    "/{project_id}/scope-alerts/{risk_id}/review",
    response_model=ScopeAlertResponse,
    tags=["Scope Creep"],
    summary="Review a scope creep alert",
    description="decision=CONFIRMED acknowledges the alert, decision=DISMISSED resolves it.",
)
async def review_scope_creep_alert(
    project_id: uuid.UUID,
    risk_id: uuid.UUID,
    payload: ScopeAlertReviewRequest,
    user: TokenClaims = Depends(require_scope_alert_access),
) -> ScopeAlertResponse:
    return await review_scope_alert(
        user.tenant_uuid,
        project_id,
        risk_id,
        reviewer_id=user.user_id,
        reviewer_sub=user.sub,
        reviewer_email=user.email,
        decision=payload.decision,
    )


@router.get(
    "/{project_id}/members",
    response_model=list[ProjectMemberResponse],
)
async def list_project_members(
    project_id: uuid.UUID,
    user: TokenClaims = Depends(require_tenant_admin),
):
    return await list_project_members_service(
        user.tenant_uuid,
        project_id,
    )


@router.post(
    "/{project_id}/members",
    response_model=ProjectMemberResponse,
    status_code=status.HTTP_201_CREATED,
)
async def assign_project_member(
    project_id: uuid.UUID,
    payload: ProjectMemberAssignRequest,
    user: TokenClaims = Depends(require_tenant_admin),
):
    return await assign_project_member_service(
        user.tenant_uuid,
        project_id,
        payload,
    )
