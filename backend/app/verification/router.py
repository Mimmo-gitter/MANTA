"""Verification Evidence Router stub (SCRUM-600; full implementation in SCRUM-637)."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from app.auth.permissions import (
    Permission,
    build_stub_response,
    require_permission,
    stub_route_kwargs,
)
from app.auth.schemas import StubEndpointResponse, TokenClaims

router = APIRouter(prefix="/api/v1/verification", tags=["Verification & Sandbox"])

require_verification_view = require_permission(Permission.VIEW_VERIFICATION_EVIDENCE)


@router.get(
    "/runs",
    tags=["Stubs"],
    **stub_route_kwargs(
        Permission.VIEW_VERIFICATION_EVIDENCE,
        summary="List Verification Sandbox Runs",
        description=(
            "List tiered sandbox verification runs and deterministic evidence reports "
            "under VIEW_VERIFICATION_EVIDENCE RBAC."
        ),
    ),
)
async def list_verification_runs(
    user: TokenClaims = Depends(require_verification_view),
) -> StubEndpointResponse:
    """Placeholder endpoint enforcing VIEW_VERIFICATION_EVIDENCE until SCRUM-637 delivery."""
    return build_stub_response(Permission.VIEW_VERIFICATION_EVIDENCE)
