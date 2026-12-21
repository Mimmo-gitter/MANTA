"""SCRUM-582 (TASK-320-1) & SCRUM-585 (TASK-321-1): Refactoring & SCIP Code Intelligence endpoints."""

from __future__ import annotations

import time
from typing import Optional
import uuid

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, status
import httpx
from sqlalchemy import desc, select

from app.ai.client_factory import (
    AIClientConfigurationError,
    CloudPolicyViolationError,
    LocalOnlyPolicyViolationError,
)
from app.auth.permissions import (
    Permission,
    build_stub_response,
    require_permission,
    resolve_caller_roles,
    stub_route_kwargs,
)
from app.auth.schemas import StubEndpointResponse, TokenClaims
from app.db.models.models import CodeAnalysis, Commit, Project, RefactoringSuggestion, Repository
from app.db.session import get_tenant_db_context
from app.projects import access as project_access
from app.refactoring.proposal_service import (
    ContextOverflowError,
    ProposalSchemaError,
    RefactoringProposalError,
)
from app.refactoring.schemas import (
    AnalyzeRefactoringRequest,
    RefactoringAnalysisResponse,
    RefactoringSuggestionItem,
    RefactoringSuggestionListResponse,
    ScipCallerLookupResponse,
    ScipGraphEdge,
    ScipGraphNode,
    ScipGraphResponse,
    ScipIndexStatusListResponse,
    ScipParityConflictResponse,
    ScipRepositoryStatusItem,
    TriggerScipIndexRequest,
    TriggerScipIndexResponse,
)
from app.refactoring.scip_service import (
    ZERO_COMMIT_SHA,
    enqueue_scip_index_job,
    evaluate_project_scip_parity,
    execute_refactoring_analysis,
    get_latest_scip_index,
    list_repository_scip_statuses,
    suggestion_to_schema,
)
from app.refactoring.symbol_graph import SymbolNode, symbol_graph_registry
from workers.worker import QUEUE_HIGH

router = APIRouter(prefix="/api/v1/refactoring", tags=["Code Intelligence & Refactoring"])

require_scip_view = require_permission(Permission.VIEW_TECH_DEBT_AND_SCIP_GRAPH)
require_refactor_trigger = require_permission(Permission.TRIGGER_REFACTOR_ANALYSIS)
require_project_scip_view = project_access.require_project_access(
    Permission.VIEW_TECH_DEBT_AND_SCIP_GRAPH
)
require_project_refactor_trigger = project_access.require_project_access(
    Permission.TRIGGER_REFACTOR_ANALYSIS
)


def _node_to_schema(node: SymbolNode) -> ScipGraphNode:
    return ScipGraphNode(
        id=node.symbol,
        display_name=node.display_name,
        file_path=node.file_path,
        line=node.line,
        kind=node.kind,
        enclosing_symbol=node.enclosing_symbol,
    )


@router.get(
    "/code-quality/me",
    tags=["Stubs"],
    **stub_route_kwargs(
        Permission.VIEW_OWN_CODE_QUALITY,
        summary="View Personal Code Quality",
        description="Track personal contributor code quality metrics, review turnaround statistics, and assigned pull request statuses.",
    ),
)
async def get_own_code_quality(
    user: TokenClaims = Depends(require_permission(Permission.VIEW_OWN_CODE_QUALITY)),
) -> StubEndpointResponse:
    """Track personal contributor code quality metrics and review statistics."""
    return build_stub_response(Permission.VIEW_OWN_CODE_QUALITY)


@router.get(
    "/scip-indexes",
    response_model=ScipIndexStatusListResponse,
    summary="List Repository SCIP Index Statuses",
    description="Return SCIP index commit SHA, symbol count, freshness, and RAM cache state for linked repositories.",
)
async def list_scip_indexes(
    project_id: Optional[uuid.UUID] = Query(default=None),
    user: TokenClaims = Depends(require_scip_view),
) -> ScipIndexStatusListResponse:
    if project_id is not None:
        await project_access.assert_project_access(user, project_id)
    async with get_tenant_db_context(user.tenant_uuid) as db:
        items = await list_repository_scip_statuses(
            db,
            tenant_id=user.tenant_uuid,
            project_id=project_id,
        )
    if project_id is None and items:
        roles = await resolve_caller_roles(user)
        if not project_access.has_tenant_wide_access(roles):
            allowed_projects: dict[uuid.UUID, bool] = {}
            filtered_items = []
            for item in items:
                pid = item["project_id"]
                if pid not in allowed_projects:
                    allowed_projects[pid] = await project_access.is_project_member(user, pid)
                if allowed_projects[pid]:
                    filtered_items.append(item)
            items = filtered_items
    return ScipIndexStatusListResponse(
        repositories=[ScipRepositoryStatusItem(**item) for item in items],
        total=len(items),
    )


@router.post(
    "/repositories/{repository_id}/scip-index",
    response_model=TriggerScipIndexResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Trigger SCIP Repository Indexing",
    description="Enqueue a SCIP protobuf generation and RAM call-graph ingestion job for the repository.",
)
async def trigger_scip_indexing(
    repository_id: uuid.UUID,
    request: Request,
    payload: Optional[TriggerScipIndexRequest] = Body(default=None),
    user: TokenClaims = Depends(require_refactor_trigger),
) -> TriggerScipIndexResponse:
    body = payload or TriggerScipIndexRequest()
    async with get_tenant_db_context(user.tenant_uuid) as db:
        repo = (
            await db.scalars(
                select(Repository).where(
                    Repository.tenant_id == user.tenant_uuid,
                    Repository.id == repository_id,
                )
            )
        ).first()
        if repo is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Repository {repository_id} not found",
            )
        repo_project_id = repo.project_id
    await project_access.assert_project_access(user, repo_project_id)

    async with get_tenant_db_context(user.tenant_uuid) as db:
        commit_sha = body.commit_sha
        if not commit_sha:
            commit_sha = (
                await db.scalars(
                    select(Commit.sha)
                    .where(
                        Commit.tenant_id == user.tenant_uuid,
                        Commit.repository_id == repository_id,
                    )
                    .order_by(desc(Commit.committed_at))
                    .limit(1)
                )
            ).first()
        resolved_sha = (commit_sha or ZERO_COMMIT_SHA)[:40]

    redis_override = getattr(request.app.state, "scip_redis", None)
    enqueued = await enqueue_scip_index_job(
        tenant_id=user.tenant_uuid,
        repository_id=repository_id,
        commit_sha=resolved_sha,
        priority=body.priority,
        repo_path=body.repo_path,
        redis_client=redis_override,
    )
    return TriggerScipIndexResponse(**enqueued)


@router.get(
    "/projects/{project_id}/scip-graph",
    response_model=ScipGraphResponse,
    summary="View Tech Debt and SCIP Call Graph",
    description="Return the deserialized in-memory SCIP call-graph slice and metadata for a project repository.",
)
async def get_tech_debt_and_scip_graph(
    project_id: uuid.UUID,
    repository_id: Optional[uuid.UUID] = Query(default=None),
    root_symbol: Optional[str] = Query(default=None),
    depth: int = Query(default=1, ge=1, le=4),
    limit: int = Query(default=100, ge=1, le=500),
    user: TokenClaims = Depends(require_project_scip_view),
) -> ScipGraphResponse:
    """Explore SCIP symbol call graph nodes and edges from the tenant's RAM symbol graph."""
    async with get_tenant_db_context(user.tenant_uuid) as db:
        project = (
            await db.scalars(
                select(Project).where(
                    Project.tenant_id == user.tenant_uuid,
                    Project.id == project_id,
                )
            )
        ).first()
        if project is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project {project_id} not found",
            )

        statuses = await list_repository_scip_statuses(
            db,
            tenant_id=user.tenant_uuid,
            project_id=project_id,
        )

    if not statuses:
        return ScipGraphResponse(project_id=project_id, freshness="MISSING")

    chosen = None
    if repository_id is not None:
        chosen = next((s for s in statuses if s["repository_id"] == repository_id), None)
        if chosen is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Repository {repository_id} not found in project {project_id}",
            )
    else:
        chosen = next((s for s in statuses if s["commit_sha"] is not None), statuses[0])

    if not chosen["commit_sha"] or not chosen["scip_protobuf_storage_uri"]:
        return ScipGraphResponse(
            project_id=project_id,
            repository_id=chosen["repository_id"],
            freshness="MISSING",
        )

    try:
        graph = symbol_graph_registry.get_or_load(
            tenant_id=user.tenant_uuid,
            repository_id=chosen["repository_id"],
            commit_sha=chosen["commit_sha"],
            storage_uri=chosen["scip_protobuf_storage_uri"],
        )
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Persisted SCIP index artifact missing on storage",
        ) from exc

    t0 = time.perf_counter_ns()
    nodes_raw, edges_raw = graph.get_graph_slice(root_symbol=root_symbol, depth=depth, limit=limit)
    lookup_ms = (time.perf_counter_ns() - t0) / 1_000_000.0

    return ScipGraphResponse(
        project_id=project_id,
        repository_id=chosen["repository_id"],
        commit_sha=chosen["commit_sha"],
        freshness=chosen["freshness"],
        symbols_count=chosen["symbols_count"],
        nodes=[ScipGraphNode(**n) for n in nodes_raw],
        edges=[ScipGraphEdge(**e) for e in edges_raw],
        lookup_ms=round(lookup_ms, 4),
    )


@router.get(
    "/repositories/{repository_id}/scip-index/callers",
    response_model=ScipCallerLookupResponse,
    summary="Query Callers and Callees in RAM SCIP Symbol Graph",
    description="Query callers and callees of a symbol from the pre-deserialized RAM symbol graph (<1.5ms).",
)
async def query_scip_symbol_callers(
    repository_id: uuid.UUID,
    symbol: str = Query(..., min_length=1),
    depth: int = Query(default=1, ge=1, le=4),
    limit: int = Query(default=100, ge=1, le=500),
    user: TokenClaims = Depends(require_scip_view),
) -> ScipCallerLookupResponse:
    async with get_tenant_db_context(user.tenant_uuid) as db:
        repo = (
            await db.scalars(
                select(Repository).where(
                    Repository.tenant_id == user.tenant_uuid,
                    Repository.id == repository_id,
                )
            )
        ).first()
        if repo is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Repository {repository_id} not found",
            )
        repo_project_id = repo.project_id
    await project_access.assert_project_access(user, repo_project_id)

    async with get_tenant_db_context(user.tenant_uuid) as db:
        scip_row = await get_latest_scip_index(
            db,
            tenant_id=user.tenant_uuid,
            repository_id=repository_id,
        )
        if scip_row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"No SCIP index found for repository {repository_id}",
            )

    try:
        graph = symbol_graph_registry.get_or_load(
            tenant_id=user.tenant_uuid,
            repository_id=repository_id,
            commit_sha=scip_row.commit_sha,
            storage_uri=scip_row.scip_protobuf_storage_uri,
        )
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Persisted SCIP index artifact missing on storage",
        ) from exc

    t0 = time.perf_counter_ns()
    target_node = graph.get_node(symbol)
    callers = graph.get_callers(symbol, max_depth=depth, limit=limit)
    callees = graph.get_callees(symbol, max_depth=depth, limit=limit)
    lookup_ms = (time.perf_counter_ns() - t0) / 1_000_000.0

    return ScipCallerLookupResponse(
        repository_id=repository_id,
        commit_sha=scip_row.commit_sha,
        target_symbol=symbol,
        node=_node_to_schema(target_node) if target_node else None,
        callers=[_node_to_schema(n) for n in callers],
        callees=[_node_to_schema(n) for n in callees],
        lookup_ms=round(lookup_ms, 4),
    )


@router.post(
    "/projects/{project_id}/analyze",
    response_model=RefactoringAnalysisResponse,
    status_code=status.HTTP_200_OK,
    summary="Trigger Refactoring Analysis",
    description=(
        "Enforce repository_head_sha == scip_index_metadata_sha parity before running "
        "refactoring analysis. Stale or missing SCIP indexes abort with HTTP 409 and "
        "automatically enqueue re-indexing on arq:queue:high."
    ),
    responses={
        status.HTTP_401_UNAUTHORIZED: {"description": "Not authenticated"},
        status.HTTP_403_FORBIDDEN: {"description": "Forbidden: insufficient permissions"},
        status.HTTP_404_NOT_FOUND: {
            "description": "Project, repository, or pull request not found"
        },
        status.HTTP_409_CONFLICT: {
            "model": ScipParityConflictResponse,
            "description": (
                "SCIP index is stale or missing relative to repository HEAD SHA; "
                "analysis aborted and high-priority re-indexing enqueued on arq:queue:high."
            ),
        },
    },
)
async def trigger_refactor_analysis(
    project_id: uuid.UUID,
    request: Request,
    repository_id: Optional[uuid.UUID] = Query(default=None),
    payload: Optional[AnalyzeRefactoringRequest] = Body(default=None),
    user: TokenClaims = Depends(require_project_refactor_trigger),
) -> RefactoringAnalysisResponse:
    """
    Trigger refactoring analysis after enforcing `repository_head_sha == scip_index_metadata_sha`.

    If any target repository's SCIP index is missing or stale, aborts analysis with HTTP 409
    without executing analysis and automatically enqueues high-priority re-indexing onto
    `arq:queue:high`.
    """
    body = payload or AnalyzeRefactoringRequest()
    if (
        repository_id is not None
        and body.repository_id is not None
        and repository_id != body.repository_id
    ):
        raise HTTPException(
            status_code=getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422),
            detail="Conflicting repository_id values in query parameter and request body",
        )
    target_repository_id = body.repository_id or repository_id

    async with get_tenant_db_context(user.tenant_uuid) as db:
        project = (
            await db.scalars(
                select(Project).where(
                    Project.tenant_id == user.tenant_uuid,
                    Project.id == project_id,
                )
            )
        ).first()
        if project is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Project {project_id} not found",
            )

        try:
            parity_entries = await evaluate_project_scip_parity(
                db,
                tenant_id=user.tenant_uuid,
                project_id=project_id,
                repository_id=target_repository_id,
                requested_head_sha=body.head_sha,
                pull_request_id=body.pull_request_id,
            )
        except LookupError as exc:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=str(exc),
            ) from exc

    # TASK-321-1 / US-47 parity guard: ASSERT repository_head_sha == scip_index_metadata_sha
    stale_entries = [
        entry
        for entry in parity_entries
        if entry.scip_index_metadata_sha is None
        or entry.repository_head_sha != entry.scip_index_metadata_sha
    ]
    if stale_entries:
        redis_override = getattr(request.app.state, "scip_redis", None)
        reindex_jobs: list[dict[str, object]] = []
        stale_repos_detail: list[dict[str, object]] = []
        for entry in stale_entries:
            enqueued = await enqueue_scip_index_job(
                tenant_id=user.tenant_uuid,
                repository_id=entry.repository_id,
                commit_sha=entry.repository_head_sha,
                priority="high",
                repo_path=body.repo_path,
                reason="stale_scip_parity_guard",
                redis_client=redis_override,
            )
            reindex_jobs.append(
                {
                    "job_id": enqueued["job_id"],
                    "repository_id": str(entry.repository_id),
                    "commit_sha": enqueued["commit_sha"],
                    "priority": enqueued["priority"],
                    "queue": enqueued["queue"],
                }
            )
            stale_repos_detail.append(
                {
                    "repository_id": str(entry.repository_id),
                    "full_name": entry.full_name,
                    "repository_head_sha": entry.repository_head_sha,
                    "scip_index_metadata_sha": entry.scip_index_metadata_sha,
                    "freshness": entry.freshness,
                    "reindex_job_id": enqueued["job_id"],
                    "queue": enqueued["queue"],
                }
            )

        primary = stale_repos_detail[0]
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "SCIP_INDEX_STALE",
                "message": (
                    "SCIP index commit SHA does not match repository HEAD SHA; "
                    "analysis aborted and high-priority re-indexing enqueued on arq:queue:high."
                ),
                "project_id": str(project_id),
                "repository_id": primary["repository_id"],
                "repository_head_sha": primary["repository_head_sha"],
                "scip_index_metadata_sha": primary["scip_index_metadata_sha"],
                "queue": QUEUE_HIGH,
                "reindex_job_id": primary["reindex_job_id"],
                "reindex_jobs": reindex_jobs,
                "stale_repositories": stale_repos_detail,
            },
        )

    ai_client_override = getattr(request.app.state, "refactoring_ai_client", None)
    try:
        return await execute_refactoring_analysis(
            tenant_id=user.tenant_uuid,
            project_id=project_id,
            parity_entries=parity_entries,
            target_symbol=body.target_symbol,
            repo_path=body.repo_path,
            pull_request_id=body.pull_request_id,
            requested_ai_mode=body.ai_mode,
            max_context_tokens=body.max_context_tokens,
            ai_client=ai_client_override,
        )
    except (CloudPolicyViolationError, LocalOnlyPolicyViolationError) as exc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "AI_POLICY_VIOLATION", "message": str(exc)},
        ) from exc
    except AIClientConfigurationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "AI_CLIENT_MISCONFIGURED", "message": str(exc)},
        ) from exc
    except ContextOverflowError as exc:
        raise HTTPException(
            status_code=getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422),
            detail={
                "code": exc.code,
                "message": str(exc),
                "file_path": exc.file_path,
                "estimated_tokens": exc.estimated_tokens,
                "token_budget": exc.token_budget,
                "reason": exc.reason,
            },
        ) from exc
    except ProposalSchemaError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail={"code": "REFACTORING_SYNTHESIS_INVALID", "message": str(exc)},
        ) from exc
    except httpx.TimeoutException as exc:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail={
                "code": "AI_UPSTREAM_TIMEOUT",
                "message": f"Refactoring analysis timed out waiting for the AI provider: {exc}",
            },
        ) from exc
    except httpx.HTTPStatusError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail={
                "code": "AI_UPSTREAM_ERROR",
                "message": (
                    f"AI provider returned HTTP {exc.response.status_code} "
                    "during refactoring analysis."
                ),
            },
        ) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail={
                "code": "AI_UPSTREAM_UNAVAILABLE",
                "message": f"AI provider request failed during refactoring analysis: {exc}",
            },
        ) from exc
    except (RefactoringProposalError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail={"code": "REFACTORING_SYNTHESIS_INVALID", "message": str(exc)},
        ) from exc


@router.get(
    "/suggestions",
    response_model=RefactoringSuggestionListResponse,
    summary="List Refactoring Suggestions",
    description="Return persisted SCIP-grounded refactoring suggestions scoped by tenant RLS and project ABAC.",
)
async def list_refactoring_suggestions(
    project_id: Optional[uuid.UUID] = Query(default=None),
    repository_id: Optional[uuid.UUID] = Query(default=None),
    analysis_id: Optional[uuid.UUID] = Query(default=None),
    status_filter: Optional[str] = Query(default=None, alias="status"),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    user: TokenClaims = Depends(require_scip_view),
) -> RefactoringSuggestionListResponse:
    if project_id is not None:
        await project_access.assert_project_access(user, project_id)

    async with get_tenant_db_context(user.tenant_uuid) as db:
        stmt = select(RefactoringSuggestion).where(
            RefactoringSuggestion.tenant_id == user.tenant_uuid
        )
        if project_id is not None:
            stmt = stmt.where(RefactoringSuggestion.project_id == project_id)
        if repository_id is not None:
            stmt = stmt.where(RefactoringSuggestion.repository_id == repository_id)
        if analysis_id is not None:
            stmt = stmt.where(RefactoringSuggestion.analysis_id == analysis_id)
        if status_filter:
            stmt = stmt.where(RefactoringSuggestion.status == status_filter.strip().upper())

        stmt = stmt.order_by(desc(RefactoringSuggestion.created_at))
        rows = list((await db.scalars(stmt)).all())

        analysis_ids = [r.analysis_id for r in rows if r.analysis_id is not None]
        analyses_by_id: dict[uuid.UUID, CodeAnalysis] = {}
        if analysis_ids:
            analysis_rows = (
                await db.scalars(
                    select(CodeAnalysis).where(
                        CodeAnalysis.tenant_id == user.tenant_uuid,
                        CodeAnalysis.id.in_(analysis_ids),
                    )
                )
            ).all()
            analyses_by_id = {a.id: a for a in analysis_rows}

    if project_id is None and rows:
        roles = await resolve_caller_roles(user)
        if not project_access.has_tenant_wide_access(roles):
            allowed_projects: dict[uuid.UUID, bool] = {}
            filtered: list[RefactoringSuggestion] = []
            for row in rows:
                if row.project_id not in allowed_projects:
                    allowed_projects[row.project_id] = await project_access.is_project_member(
                        user, row.project_id
                    )
                if allowed_projects[row.project_id]:
                    filtered.append(row)
            rows = filtered

    total = len(rows)
    page_rows = rows[offset : offset + limit]
    items: list[RefactoringSuggestionItem] = []
    for row in page_rows:
        analysis = analyses_by_id.get(row.analysis_id) if row.analysis_id is not None else None
        items.append(
            suggestion_to_schema(
                row,
                tech_debt_score=float(analysis.tech_debt_score) if analysis is not None else None,
                commit_sha=analysis.commit_sha if analysis is not None else None,
            )
        )
    return RefactoringSuggestionListResponse(suggestions=items, total=total)


@router.get(
    "/suggestions/{suggestion_id}",
    response_model=RefactoringSuggestionItem,
    summary="Get Refactoring Suggestion Detail",
    description="Return a single persisted RefactoringSuggestion enforcing tenant RLS and project ABAC.",
)
async def get_refactoring_suggestion(
    suggestion_id: uuid.UUID,
    user: TokenClaims = Depends(require_scip_view),
) -> RefactoringSuggestionItem:
    async with get_tenant_db_context(user.tenant_uuid) as db:
        row = (
            await db.scalars(
                select(RefactoringSuggestion).where(
                    RefactoringSuggestion.tenant_id == user.tenant_uuid,
                    RefactoringSuggestion.id == suggestion_id,
                )
            )
        ).first()
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"RefactoringSuggestion {suggestion_id} not found",
            )
        analysis: Optional[CodeAnalysis] = None
        if row.analysis_id is not None:
            analysis = (
                await db.scalars(
                    select(CodeAnalysis).where(
                        CodeAnalysis.tenant_id == user.tenant_uuid,
                        CodeAnalysis.id == row.analysis_id,
                    )
                )
            ).first()

    await project_access.assert_project_access(user, row.project_id)
    return suggestion_to_schema(
        row,
        tech_debt_score=float(analysis.tech_debt_score) if analysis is not None else None,
        commit_sha=analysis.commit_sha if analysis is not None else None,
    )
