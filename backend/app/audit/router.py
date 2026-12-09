"""FastAPI router for Tenant Security Audit Log (SCRUM-659 / TASK-418-1)."""

from __future__ import annotations

from datetime import datetime
from typing import Literal, Optional

from fastapi import APIRouter, Depends, Query

from app.audit.schemas import AuditLogListResponse
from app.audit.service import query_audit_logs
from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.db.session import get_tenant_db_context

router = APIRouter(prefix="/api/v1/audit-log", tags=["Security Audit Log"])

require_audit_viewer = require_permission(Permission.VIEW_AUDIT_LOG)


@router.get(
    "",
    response_model=AuditLogListResponse,
    summary="List Tenant Security Audit Log Entries",
    description=(
        "Retrieve filtered security-relevant audit events (ALLOWED and DENIED attempts) "
        "scoped to the authenticated tenant under PostgreSQL Row-Level Security."
    ),
)
async def list_audit_log_entries(
    actor: Optional[str] = Query(default=None, description="Filter by actor email, name, or UUID."),
    operation: Optional[str] = Query(default=None, description="Filter by operation/action."),
    outcome: Optional[Literal["ALLOWED", "DENIED"]] = Query(
        default=None, description="Filter by authorization/action outcome."
    ),
    from_date: Optional[datetime] = Query(
        default=None, description="Inclusive UTC start timestamp (ISO-8601)."
    ),
    to_date: Optional[datetime] = Query(
        default=None, description="Inclusive UTC end timestamp (ISO-8601)."
    ),
    start_date: Optional[datetime] = Query(default=None, include_in_schema=False),
    end_date: Optional[datetime] = Query(default=None, include_in_schema=False),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    current_user: TokenClaims = Depends(require_audit_viewer),
) -> AuditLogListResponse:
    """Return paginated tenant audit events for authorized administrators."""
    effective_from = from_date or start_date
    effective_to = to_date or end_date
    async with get_tenant_db_context(current_user.tenant_uuid) as db:
        items, total = await query_audit_logs(
            db,
            tenant_id=current_user.tenant_uuid,
            actor=actor,
            operation=operation,
            outcome=outcome,
            from_date=effective_from,
            to_date=effective_to,
            limit=limit,
            offset=offset,
        )
    return AuditLogListResponse(items=items, total=total, limit=limit, offset=offset)
