"""Verification Evidence & Orchestration REST API router (SCRUM-637 / TASK-412-1 / US-58)."""

from __future__ import annotations

from typing import Optional
import uuid

from fastapi import APIRouter, Body, Depends, Query, Request

from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.verification.schemas import (
    TriggerVerificationRequest,
    VerificationRunDetailResponse,
    VerificationRunListResponse,
)
from app.verification.service import (
    get_verification_run_detail,
    list_verification_runs,
    trigger_suggestion_verification,
)

router = APIRouter(prefix="/api/v1/verification", tags=["Verification & Sandbox"])

require_verification_view = require_permission(Permission.VIEW_VERIFICATION_EVIDENCE)
require_verification_trigger = require_permission(Permission.TRIGGER_REFACTOR_ANALYSIS)


@router.get(
    "/runs",
    response_model=VerificationRunListResponse,
    summary="List Verification Sandbox Runs",
    description=(
        "List verification runs and canonical verdicts under tenant RLS, "
        "VIEW_VERIFICATION_EVIDENCE RBAC, and project-level ABAC."
    ),
)
async def get_verification_runs(
    repository_id: Optional[uuid.UUID] = Query(default=None),
    project_id: Optional[uuid.UUID] = Query(default=None),
    verdict: Optional[str] = Query(
        default=None,
        description="Optional verdict filter (UNVERIFIED, VERIFIED_AGAINST_DEFINED_CHECKS, VERIFICATION_FAILED).",
    ),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    user: TokenClaims = Depends(require_verification_view),
) -> VerificationRunListResponse:
    """List tenant verification runs filtered by optional repository, project, and verdict."""
    return await list_verification_runs(
        user,
        repository_id=repository_id,
        project_id=project_id,
        verdict=verdict,
        limit=limit,
        offset=offset,
    )


@router.get(
    "/runs/{run_id}",
    response_model=VerificationRunDetailResponse,
    summary="Get Verification Evidence Report",
    description=(
        "Return full Architecture §9.5 structured verification evidence report and "
        "per-stage/tier test results under RLS, VIEW_VERIFICATION_EVIDENCE RBAC, and ABAC."
    ),
)
async def get_verification_run(
    run_id: uuid.UUID,
    user: TokenClaims = Depends(require_verification_view),
) -> VerificationRunDetailResponse:
    """Return full Architecture §9.5 evidence breakdown for a single verification run."""
    return await get_verification_run_detail(user, run_id)


@router.post(
    "/suggestions/{suggestion_id}/verify",
    response_model=VerificationRunDetailResponse,
    summary="Trigger Candidate Refactoring Verification",
    description=(
        "Execute end-to-end Stage-0 static gates, Tiers 1-3 sandbox tests, and Tier-4 "
        "mutation verification for a refactoring suggestion."
    ),
)
async def trigger_verification_for_suggestion(
    suggestion_id: uuid.UUID,
    request: Request,
    body: TriggerVerificationRequest = Body(...),
    user: TokenClaims = Depends(require_verification_trigger),
) -> VerificationRunDetailResponse:
    """Trigger end-to-end verification pipeline for a candidate refactoring suggestion."""
    sandbox_runner = getattr(request.app.state, "verification_sandbox_runner", None)
    stage0_runner = getattr(request.app.state, "verification_stage0_runner", None)
    tiered_orchestrator = getattr(request.app.state, "verification_tiered_orchestrator", None)
    mutation_engine = getattr(request.app.state, "verification_mutation_engine", None)
    symbol_graph = getattr(request.app.state, "verification_symbol_graph", None)
    return await trigger_suggestion_verification(
        user,
        suggestion_id,
        body,
        sandbox_runner=sandbox_runner,
        stage0_runner=stage0_runner,
        tiered_orchestrator=tiered_orchestrator,
        mutation_engine=mutation_engine,
        symbol_graph=symbol_graph,
    )
