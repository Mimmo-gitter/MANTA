"""Project-level ABAC (TASK-304-1 / SCRUM-504, SCRUM-532).

RBAC answers "may this ROLE do this ACTION". ABAC adds "is this USER assigned to THIS project".

Rules:
- TENANT_ADMIN and portfolio roles (roles allowed VIEW_PORTFOLIO_OVERVIEW in the matrix)
  see every project of their tenant. Tenant isolation is still enforced by PostgreSQL RLS.
- Every other role needs a row in `project_members` for (project, user), otherwise HTTP 403.
- A non-member gets 403 even if the project does not exist, so project IDs cannot be probed.

Usage in a router:
    require_project_view = require_project_access(Permission.VIEW_PROJECT_DORA)

    @router.get("/{project_id}/something")
    async def handler(project_id: uuid.UUID, user: TokenClaims = Depends(require_project_view)): ...
"""

import logging
import uuid

from fastapi import Depends, HTTPException, status
from sqlalchemy import or_, select

from app.auth.permissions import (
    FORBIDDEN_DETAIL,
    Permission,
    get_permission_matrix,
    require_permission,
    resolve_caller_roles,
)
from app.auth.schemas import TokenClaims
from app.db.models.models import ProjectMember, User
from app.db.session import get_tenant_db_context

logger = logging.getLogger("app.projects.access")

TENANT_ADMIN_ROLE = "TENANT_ADMIN"


def has_tenant_wide_access(roles: set[str]) -> bool:
    """True for TENANT_ADMIN and for portfolio roles (allowed VIEW_PORTFOLIO_OVERVIEW)."""
    matrix = get_permission_matrix()
    for role in roles:
        if role == TENANT_ADMIN_ROLE:
            return True
        if matrix.is_allowed([role], [Permission.VIEW_PORTFOLIO_OVERVIEW]):
            return True
    return False


async def is_project_member(user: TokenClaims, project_id: uuid.UUID) -> bool:
    """True if an active user matching the token has a project_members row for the project."""
    identity_conditions = [User.google_sub == user.sub]
    if user.email:
        identity_conditions.append(User.email == user.email)

    async with get_tenant_db_context(user.tenant_uuid) as session:
        statement = (
            select(ProjectMember.id)
            .join(User, User.id == ProjectMember.user_id)
            .where(
                ProjectMember.tenant_id == user.tenant_uuid,
                ProjectMember.project_id == project_id,
                User.tenant_id == user.tenant_uuid,
                User.is_active.is_(True),
                or_(*identity_conditions),
            )
            .limit(1)
        )
        result = await session.execute(statement)
        return result.first() is not None


async def assert_project_access(user: TokenClaims, project_id: uuid.UUID) -> None:
    """Raise HTTP 403 unless the caller has tenant-wide access or is a project member."""
    roles = await resolve_caller_roles(user)
    if has_tenant_wide_access(roles):
        return

    if await is_project_member(user, project_id):
        return

    logger.info("ABAC denied: sub '%s' is not a member of project %s", user.sub, project_id)
    try:
        from app.audit.service import persist_denied_access_audit

        await persist_denied_access_audit(
            tenant_id=user.tenant_uuid,
            actor_sub=user.sub,
            actor_email=user.email,
            required_permissions={"PROJECT_MEMBER"},
            caller_roles=roles,
            method="ABAC",
            path=f"/projects/{project_id}",
        )
    except Exception:
        pass
    raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=FORBIDDEN_DETAIL)


def require_project_access(*permissions: Permission | str):
    """Dependency factory: RBAC permission check first, then project membership (ABAC).

    The returned dependency exposes `_required_permissions`, so the "every route declares a
    permission" completeness test keeps working.
    """
    permission_checker = require_permission(*permissions)

    async def dependency(
        project_id: uuid.UUID,
        user: TokenClaims = Depends(permission_checker),
    ) -> TokenClaims:
        await assert_project_access(user, project_id)
        return user

    dependency._required_permissions = permission_checker.required_permissions  # type: ignore[attr-defined]
    return dependency
