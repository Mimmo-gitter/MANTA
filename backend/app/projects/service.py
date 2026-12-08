"""
SCRUM-377: Project & Repository Service Layer.

Provides business logic for project lifecycle management and repository linking
under PostgreSQL Row-Level Security (RLS) tenant isolation.
"""

from datetime import datetime, timezone
import logging
import re
from typing import Optional
import uuid

from fastapi import HTTPException, status
from sqlalchemy import delete, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import selectinload

from app.auth.schemas import TokenClaims
from app.auth.permissions import resolve_caller_roles
from app.projects.access import has_tenant_wide_access
from app.db.models.models import (
    Incident,
    Integration,
    Project,
    ProjectLink,
    ProjectMember,
    Repository,
    User,
)
from app.db.session import get_tenant_db_context
from app.integrations.crypto import encryption_service
from app.integrations.service import generate_webhook_secret
from app.projects.schemas import (
    DeploymentSignalResponse,
    DeploymentSignalUpdateRequest,
    ProjectCreateRequest,
    ProjectIncidentResponse,
    ProjectResponse,
    ProjectUpdateRequest,
    RepositoryLinkRequest,
    RepositoryResponse,
)
from app.projects.schemas import (
    ProjectMemberAssignRequest,
    ProjectMemberResponse,
)

logger = logging.getLogger("app.projects.service")


def slugify(text: str) -> str:
    """Generate a clean, url-friendly slug from arbitrary string."""
    text = text.strip().lower()
    # Replace non-alphanumeric characters with hyphens
    slug = re.sub(r"[^a-z0-9]+", "-", text)
    # Collapse multiple hyphens
    slug = re.sub(r"-+", "-", slug).strip("-")
    return slug[:64] or "project"


async def create_project(
    tenant_id: uuid.UUID,
    user: TokenClaims,
    data: ProjectCreateRequest,
) -> ProjectResponse:
    """
    Creates a new project scoped to the authenticated tenant.
    Enforces uniqueness of project slug within tenant (uq_projects_tenant_slug).
    """
    slug = (data.slug or slugify(data.name)).strip().lower()[:64]
    if not slug:
        slug = slugify(data.name)

    async with get_tenant_db_context(tenant_id) as session:
        # Determine internal user ID for audit/provenance
        conditions = [User.google_sub == user.sub]
        if user.email:
            conditions.append(User.email == user.email)

        user_stmt = select(User.id).where(
            User.tenant_id == tenant_id,
            or_(*conditions),
        )
        user_res = await session.execute(user_stmt)
        creator_id: Optional[uuid.UUID] = user_res.scalars().first()

        signal_val = (
            data.authoritative_cd_signal.value
            if hasattr(data.authoritative_cd_signal, "value")
            else str(data.authoritative_cd_signal)
        )
        now = datetime.now(timezone.utc)
        clean_desc = data.description.strip() if data.description else None
        raw_health_secret = (
            data.health_webhook_secret.strip()
            if data.health_webhook_secret and data.health_webhook_secret.strip()
            else generate_webhook_secret()
        )
        encrypted_health_secret = encryption_service.encrypt(raw_health_secret)
        clean_probe_source = (data.health_probe_source or "webhook").strip()[:64] or "webhook"
        clean_probe_url = data.health_probe_url.strip() if data.health_probe_url else None
        project = Project(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            created_by=creator_id,
            name=data.name.strip(),
            slug=slug,
            description=clean_desc or None,
            tier_sla_hours=data.tier_sla_hours,
            authoritative_cd_signal=signal_val,
            lead_time_first_commit_strategy=data.lead_time_first_commit_strategy,
            wip_limit_per_dev=data.wip_limit_per_dev,
            pr_stale_threshold_hours=data.pr_stale_threshold_hours,
            health_probe_enabled=data.health_probe_enabled,
            health_probe_source=clean_probe_source,
            health_webhook_secret_hash=encrypted_health_secret,
            health_probe_url=clean_probe_url or None,
            health_probe_interval_seconds=data.health_probe_interval_seconds,
            health_status="HEALTHY",
            is_active=True,
            created_at=now,
            updated_at=now,
        )
        session.add(project)

        try:
            await session.flush()
        except IntegrityError as exc:
            err_msg = str(exc.orig) if exc.orig else str(exc)
            if "uq_projects_tenant_slug" in err_msg or "slug" in err_msg.lower():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Project with slug '{slug}' already exists in this organization.",
                ) from exc
            raise

        # Eagerly refresh to populate empty repositories collection cleanly
        stmt = (
            select(Project)
            .options(selectinload(Project.repositories))
            .where(Project.id == project.id, Project.tenant_id == tenant_id)
        )
        res = await session.execute(stmt)
        refreshed = res.scalars().one()
        return ProjectResponse.model_validate(refreshed)


async def list_projects(
    tenant_id: uuid.UUID,
    user: TokenClaims,
) -> list[ProjectResponse]:
    """
    Lists active projects visible to the authenticated user.

    Tenant admins and portfolio roles see all tenant projects.
    Other roles see only projects they are assigned to.
    """
    roles = await resolve_caller_roles(user)
    has_global_access = has_tenant_wide_access(roles)

    async with get_tenant_db_context(tenant_id) as session:
        stmt = (
            select(Project)
            .options(selectinload(Project.repositories))
            .where(
                Project.tenant_id == tenant_id,
                Project.deleted_at.is_(None),
            )
        )

        if not has_global_access:
            identity_conditions = [User.google_sub == user.sub]

            if user.email:
                identity_conditions.append(User.email == user.email)

            stmt = (
                stmt
                .join(
                    ProjectMember,
                    ProjectMember.project_id == Project.id,
                )
                .join(
                    User,
                    User.id == ProjectMember.user_id,
                )
                .where(
                    ProjectMember.tenant_id == tenant_id,
                    User.tenant_id == tenant_id,
                    User.is_active.is_(True),
                    User.deleted_at.is_(None),
                    or_(*identity_conditions),
                )
            )

        stmt = stmt.order_by(Project.created_at.desc())

        result = await session.execute(stmt)
        projects = result.scalars().unique().all()

        return [
            ProjectResponse.model_validate(project)
            for project in projects
        ]


async def get_project(tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectResponse:
    """
    Retrieves a single project by ID under tenant isolation.
    Returns HTTP 404 if project does not exist or belongs to another tenant.
    """
    async with get_tenant_db_context(tenant_id) as session:
        stmt = (
            select(Project)
            .options(selectinload(Project.repositories))
            .where(
                Project.id == project_id,
                Project.tenant_id == tenant_id,
                Project.deleted_at.is_(None),
            )
        )
        res = await session.execute(stmt)
        project = res.scalars().first()
        if not project:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project '{project_id}' not found.",
            )
        return ProjectResponse.model_validate(project)


async def link_repository(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    data: RepositoryLinkRequest,
) -> RepositoryResponse:
    """
    Links a GitHub repository to a project.
    Creates rows in 'repositories' and 'project_links' tied to the tenant's GitHub integration.
    Handles duplicate external repo ID conflicts with HTTP 409.
    """
    async with get_tenant_db_context(tenant_id) as session:
        # 1. Verify project exists under this tenant
        proj_stmt = select(Project).where(
            Project.id == project_id,
            Project.tenant_id == tenant_id,
            Project.deleted_at.is_(None),
        )
        proj_res = await session.execute(proj_stmt)
        project = proj_res.scalars().first()
        if not project:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project '{project_id}' not found.",
            )

        # 2. Resolve and verify active GitHub integration for the tenant (SCRUM-378)
        if data.integration_id:
            integ_stmt = select(Integration).where(
                Integration.id == data.integration_id,
                Integration.tenant_id == tenant_id,
                Integration.provider == "github",
            )
            integ_res = await session.execute(integ_stmt)
            integration = integ_res.scalars().first()
            if not integration:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"GitHub integration '{data.integration_id}' not found.",
                )
            if not integration.is_active:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"GitHub integration '{data.integration_id}' is inactive.",
                )
        else:
            integ_stmt = select(Integration).where(
                Integration.tenant_id == tenant_id,
                Integration.provider == "github",
                Integration.is_active.is_(True),
            )
            integ_res = await session.execute(integ_stmt)
            integration = integ_res.scalars().first()
            if not integration:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="No active GitHub integration found for this tenant. Please connect GitHub first.",
                )

        # 3. Create repository and project_link records
        now = datetime.now(timezone.utc)
        repo_id = uuid.uuid4()
        repo = Repository(
            id=repo_id,
            tenant_id=tenant_id,
            project_id=project_id,
            integration_id=integration.id,
            external_repo_id=data.external_repo_id,
            full_name=data.full_name.strip(),
            default_branch=data.default_branch.strip() or "main",
            is_private=data.is_private,
            created_at=now,
        )
        session.add(repo)

        link = ProjectLink(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            project_id=project_id,
            integration_id=integration.id,
            link_type="github_repository",
            external_id=str(data.external_repo_id),
            created_at=now,
        )
        session.add(link)

        try:
            await session.flush()
        except IntegrityError as exc:
            err_msg = str(exc.orig) if exc.orig else str(exc)
            if "uq_repo_external" in err_msg or "external_repo_id" in err_msg.lower():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Repository with external ID '{data.external_repo_id}' is already linked in this organization.",
                ) from exc
            if "uq_project_link" in err_msg:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Repository '{data.full_name}' is already linked to this project.",
                ) from exc
            raise

        return RepositoryResponse.model_validate(repo)


async def unlink_repository(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    repo_id: uuid.UUID,
) -> None:
    """
    Unlinks a repository from a project:
    Deletes the repository record and its corresponding project_link.
    """
    async with get_tenant_db_context(tenant_id) as session:
        # 1. Verify project exists
        proj_stmt = select(Project.id).where(
            Project.id == project_id,
            Project.tenant_id == tenant_id,
            Project.deleted_at.is_(None),
        )
        proj_res = await session.execute(proj_stmt)
        if not proj_res.scalars().first():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project '{project_id}' not found.",
            )

        # 2. Find repository
        repo_stmt = select(Repository).where(
            Repository.id == repo_id,
            Repository.project_id == project_id,
            Repository.tenant_id == tenant_id,
        )
        repo_res = await session.execute(repo_stmt)
        repo = repo_res.scalars().first()
        if not repo:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Repository '{repo_id}' not found in project '{project_id}'.",
            )

        # 3. Delete matching project_links
        del_link_stmt = delete(ProjectLink).where(
            ProjectLink.project_id == project_id,
            ProjectLink.tenant_id == tenant_id,
            ProjectLink.external_id == str(repo.external_repo_id),
        )
        await session.execute(del_link_stmt)

        # 4. Delete repository
        await session.delete(repo)


async def get_deployment_signal(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
) -> DeploymentSignalResponse:
    """
    Retrieves the authoritative production deployment signal for a project under tenant RLS.
    Returns HTTP 404 if project is missing or belongs to another tenant.
    """
    async with get_tenant_db_context(tenant_id) as session:
        stmt = select(Project).where(
            Project.id == project_id,
            Project.tenant_id == tenant_id,
            Project.deleted_at.is_(None),
        )
        res = await session.execute(stmt)
        project = res.scalars().first()
        if not project:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project '{project_id}' not found.",
            )

        return DeploymentSignalResponse(
            project_id=project.id,
            tenant_id=project.tenant_id,
            authoritative_deployment_signal=project.authoritative_cd_signal,
            updated_at=project.updated_at,
        )


async def update_deployment_signal(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    data: DeploymentSignalUpdateRequest,
) -> DeploymentSignalResponse:
    """
    Updates the authoritative production deployment signal on a project under tenant RLS.
    Enforces valid enum values and persists change with updated_at timestamp.
    """
    signal_val = (
        data.authoritative_deployment_signal.value
        if hasattr(data.authoritative_deployment_signal, "value")
        else str(data.authoritative_deployment_signal)
    )

    async with get_tenant_db_context(tenant_id) as session:
        stmt = select(Project).where(
            Project.id == project_id,
            Project.tenant_id == tenant_id,
            Project.deleted_at.is_(None),
        )
        res = await session.execute(stmt)
        project = res.scalars().first()
        if not project:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project '{project_id}' not found.",
            )

        now = datetime.now(timezone.utc)
        project.authoritative_cd_signal = signal_val
        project.updated_at = now

        await session.flush()

        return DeploymentSignalResponse(
            project_id=project.id,
            tenant_id=project.tenant_id,
            authoritative_deployment_signal=project.authoritative_cd_signal,
            updated_at=project.updated_at,
        )


async def update_project(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    data: ProjectUpdateRequest,
) -> ProjectResponse:
    """Updates project metadata and engineering thresholds under tenant RLS."""
    async with get_tenant_db_context(tenant_id) as session:
        stmt = (
            select(Project)
            .options(selectinload(Project.repositories))
            .where(
                Project.id == project_id,
                Project.tenant_id == tenant_id,
                Project.deleted_at.is_(None),
            )
        )
        res = await session.execute(stmt)
        project = res.scalars().first()
        if not project:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project '{project_id}' not found.",
            )

        fields = data.model_fields_set
        if "name" in fields and data.name is not None:
            project.name = data.name.strip()
        if "slug" in fields and data.slug is not None:
            cleaned_slug = slugify(data.slug)
            project.slug = cleaned_slug
        if "description" in fields:
            project.description = data.description.strip() if data.description else None
        if "tier_sla_hours" in fields and data.tier_sla_hours is not None:
            project.tier_sla_hours = data.tier_sla_hours
        if "wip_limit_per_dev" in fields and data.wip_limit_per_dev is not None:
            project.wip_limit_per_dev = data.wip_limit_per_dev
        if "pr_stale_threshold_hours" in fields and data.pr_stale_threshold_hours is not None:
            project.pr_stale_threshold_hours = data.pr_stale_threshold_hours
        if (
            "lead_time_first_commit_strategy" in fields
            and data.lead_time_first_commit_strategy is not None
        ):
            project.lead_time_first_commit_strategy = data.lead_time_first_commit_strategy
        if "health_probe_enabled" in fields and data.health_probe_enabled is not None:
            project.health_probe_enabled = data.health_probe_enabled
        if "health_probe_source" in fields and data.health_probe_source is not None:
            project.health_probe_source = data.health_probe_source.strip()[:64] or "webhook"
        if "health_probe_url" in fields:
            project.health_probe_url = (
                data.health_probe_url.strip() if data.health_probe_url else None
            )
        if (
            "health_probe_interval_seconds" in fields
            and data.health_probe_interval_seconds is not None
        ):
            project.health_probe_interval_seconds = data.health_probe_interval_seconds
        if "health_webhook_secret" in fields and data.health_webhook_secret is not None:
            project.health_webhook_secret_hash = encryption_service.encrypt(
                data.health_webhook_secret.strip()
            )
        if "is_active" in fields and data.is_active is not None:
            project.is_active = data.is_active

        project.updated_at = datetime.now(timezone.utc)

        try:
            await session.flush()
        except IntegrityError as exc:
            err_msg = str(exc.orig) if exc.orig else str(exc)
            if "uq_projects_tenant_slug" in err_msg or "slug" in err_msg.lower():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Project with slug '{project.slug}' already exists in this organization.",
                ) from exc
            raise

        return ProjectResponse.model_validate(project)


async def archive_project(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
) -> None:
    """Soft-archives a project by marking it inactive and setting deleted_at."""
    async with get_tenant_db_context(tenant_id) as session:
        stmt = select(Project).where(
            Project.id == project_id,
            Project.tenant_id == tenant_id,
            Project.deleted_at.is_(None),
        )
        res = await session.execute(stmt)
        project = res.scalars().first()
        if not project:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project '{project_id}' not found.",
            )

        now = datetime.now(timezone.utc)
        project.is_active = False
        project.deleted_at = now
        project.updated_at = now
        await session.flush()


async def list_project_incidents(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
) -> list[ProjectIncidentResponse]:
    """Lists production failure incidents linked to a project."""
    async with get_tenant_db_context(tenant_id) as session:
        proj_res = await session.execute(
            select(Project.id).where(
                Project.id == project_id,
                Project.tenant_id == tenant_id,
                Project.deleted_at.is_(None),
            )
        )
        if proj_res.first() is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project '{project_id}' not found.",
            )

        inc_res = await session.execute(
            select(Incident)
            .where(
                Incident.tenant_id == tenant_id,
                Incident.project_id == project_id,
            )
            .order_by(Incident.started_at.desc())
            .limit(100)
        )
        return [ProjectIncidentResponse.model_validate(i) for i in inc_res.scalars().all()]


async def assign_project_member(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    data: ProjectMemberAssignRequest,
) -> ProjectMemberResponse:
    async with get_tenant_db_context(tenant_id) as session:
        project_result = await session.execute(
            select(Project).where(
                Project.id == project_id,
                Project.tenant_id == tenant_id,
                Project.deleted_at.is_(None),
            )
        )
        project = project_result.scalars().first()

        if not project:
            raise HTTPException(
                status_code=404,
                detail="Project not found",
            )

        user_result = await session.execute(
            select(User).where(
                User.id == data.user_id,
                User.tenant_id == tenant_id,
                User.is_active.is_(True),
                User.deleted_at.is_(None),
            )
        )
        target_user = user_result.scalars().first()

        if not target_user:
            raise HTTPException(
                status_code=404,
                detail="Active user not found",
            )

        if target_user.role != "DEVELOPER":
            raise HTTPException(
                status_code=400,
                detail="Only Developers can be assigned through this endpoint",
            )

        existing_result = await session.execute(
            select(ProjectMember).where(
                ProjectMember.project_id == project_id,
                ProjectMember.user_id == data.user_id,
            )
        )
        existing = existing_result.scalars().first()

        if existing:
            raise HTTPException(
                status_code=409,
                detail="Developer is already assigned to this project",
            )

        member = ProjectMember(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            project_id=project_id,
            user_id=data.user_id,
            project_role="DEVELOPER",
            allocated_fte=data.allocated_fte,
            assigned_at=datetime.now(timezone.utc),
        )

        session.add(member)
        await session.flush()

        return ProjectMemberResponse(
            id=member.id,
            tenant_id=member.tenant_id,
            project_id=member.project_id,
            user_id=member.user_id,
            project_role=member.project_role,
            allocated_fte=float(member.allocated_fte),
            assigned_at=member.assigned_at,
            email=target_user.email,
            full_name=target_user.full_name,
        )


async def list_project_members(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
) -> list[ProjectMemberResponse]:
    async with get_tenant_db_context(tenant_id) as session:
        project_result = await session.execute(
            select(Project.id).where(
                Project.id == project_id,
                Project.tenant_id == tenant_id,
                Project.deleted_at.is_(None),
            )
        )

        if not project_result.first():
            raise HTTPException(status_code=404, detail="Project not found")

        result = await session.execute(
            select(ProjectMember, User.email, User.full_name)
            .join(User, User.id == ProjectMember.user_id)
            .where(
                ProjectMember.tenant_id == tenant_id,
                ProjectMember.project_id == project_id,
                User.is_active.is_(True),
                User.deleted_at.is_(None),
            )
            .order_by(User.email)
        )

        return [
            ProjectMemberResponse(
                id=member.id,
                tenant_id=member.tenant_id,
                project_id=member.project_id,
                user_id=member.user_id,
                project_role=member.project_role,
                allocated_fte=float(member.allocated_fte),
                assigned_at=member.assigned_at,
                email=email,
                full_name=full_name,
            )
            for member, email, full_name in result.all()
        ]