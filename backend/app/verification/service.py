"""PostgreSQL RLS persistence and ARQ worker dispatch for sandbox verification (TASK-322-1)."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from datetime import datetime, timezone
import logging
from pathlib import Path
from typing import Any, Optional
import uuid

from fastapi import HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.permissions import resolve_caller_roles
from app.auth.schemas import TokenClaims
from app.config import settings
from app.db.models.models import (
    CodeAnalysis,
    FlakyTest,
    ProjectMember,
    PullRequest,
    RefactoringSuggestion,
    Repository,
    ScipIndex,
    TestResult,
    TestRun,
    User,
)
from app.db.session import get_tenant_db_context
from app.observability.tracing import inject_trace_carrier
from app.outbox.service import record_outbox_event
from app.projects import access as project_access
from app.refactoring.scip_service import (
    ScipCloneError,
    _load_github_access_token,
    shallow_clone_github_repository,
)
from app.refactoring.symbol_graph import InMemorySymbolGraph
from app.verification.github_status import (
    publish_final_status_and_pr,
    publish_pending_status,
)
from app.verification.mutation_engine import (
    DEFAULT_BASELINE_MUTATION_SCORE,
    DiffTargetedMutationEngine,
    MutationScope,
    MutationVerificationRequest,
    MutationVerificationResult,
    parse_unified_diff,
)
from app.verification.policy import (
    SandboxPolicyError,
    load_and_validate_seccomp_profile,
    parse_and_validate_pinned_image,
    resolve_seccomp_profile_path,
    validate_command,
    validate_sandbox_env,
    validate_timeout_seconds,
    validate_workspace_path,
)
from app.verification.runner import EphemeralSandboxRunner
from app.verification.schemas import (
    DEFAULT_SANDBOX_TIMEOUT_SECONDS,
    MAX_SANDBOX_TIMEOUT_SECONDS,
    MutationEvidenceSummary,
    SandboxExecutionRequest,
    SandboxExecutionResult,
    SandboxFailureCode,
    SandboxRuntimeMode,
    Stage0EvidenceMatrix,
    SurvivingMutantEvidence,
    TestResultItem,
    TestRunStatus,
    TierEvidenceSummary,
    TriggerVerificationRequest,
    VerificationEvidenceReport,
    VerificationRunDetailResponse,
    VerificationRunListResponse,
    VerificationRunSummary,
    VerificationVerdict,
    canonical_verdict_from_status,
)
from app.verification.static_gates import (
    GateStatus,
    Stage0StaticGateRunner,
    Stage0VerificationRequest,
    Stage0VerificationResult,
    StaticGateStageResult,
    TierStatus,
)
from app.verification.tiered_selector import (
    TieredExecutionReport,
    TieredSelectionRequest,
    TieredTestOrchestrator,
)
from app.webhooks.enqueue import get_redis
from workers.worker import QUEUE_DEFAULT, QUEUE_HIGH, enqueue_job, serialize_job_payload

logger = logging.getLogger("app.verification.service")

SANDBOX_VERIFICATION_JOB_TYPE = "verification.sandbox"


def _resolve_sandbox_runtime(
    runner: Any,
    *,
    stage0_res: Any = None,
    mut_res: Any = None,
) -> str:
    """Resolve sandbox runtime label safely without assuming runner exposes `.policy`."""
    for candidate in (stage0_res, mut_res):
        if candidate is None:
            continue
        rt = getattr(candidate, "runtime", None)
        if rt is not None:
            return str(rt.value if hasattr(rt, "value") else rt)

    policy = getattr(runner, "policy", None)
    policy_rt = getattr(policy, "runtime", None)
    if policy_rt is not None:
        return str(policy_rt.value if hasattr(policy_rt, "value") else policy_rt)

    preferred = getattr(runner, "preferred_runtime", None)
    if isinstance(preferred, str) and preferred.strip():
        return preferred.strip()
    return settings.SANDBOX_RUNTIME or SandboxRuntimeMode.RUNSC.value


async def _finalize_aborted_test_run(
    *,
    tenant_session_factory: Callable[[uuid.UUID], Any],
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    run_id: uuid.UUID,
    image_digest: str,
    started_at: datetime,
    exc: BaseException,
    failed_stage: str,
    sandbox_runtime: str | None = None,
    project_id: uuid.UUID | None = None,
    pull_request_id: uuid.UUID | None = None,
    suggestion_id: uuid.UUID | None = None,
    commit_sha: str | None = None,
    include_evidence: bool = False,
) -> None:
    """Mark an in-flight TestRun as VERIFICATION_FAILED so it is never orphaned as UNVERIFIED/RUNNING."""
    completed_at = datetime.now(timezone.utc)
    duration_ms = max(0, int((completed_at - started_at).total_seconds() * 1000))
    err_code = (
        exc.failure_code.value
        if isinstance(exc, SandboxPolicyError)
        else SandboxFailureCode.SANDBOX_RUNTIME_ERROR.value
    )
    failure_details: dict[str, Any] = {
        "error": str(exc)[:2000],
        "exception_type": type(exc).__name__,
        "stage": failed_stage,
    }
    update_values: dict[str, Any] = {
        "status": TestRunStatus.VERIFICATION_FAILED.value,
        "verdict": VerificationVerdict.VERIFICATION_FAILED.value,
        "duration_ms": duration_ms,
        "sandbox_runtime": sandbox_runtime,
        "sandbox_image_digest": image_digest,
        "exit_code": 1,
        "failure_code": err_code,
        "failure_details": failure_details,
        "completed_at": completed_at,
    }
    if include_evidence:
        evidence = VerificationEvidenceReport(
            run_id=run_id,
            tenant_id=tenant_id,
            repository_id=repository_id,
            project_id=project_id,
            pull_request_id=pull_request_id,
            suggestion_id=suggestion_id,
            commit_sha=commit_sha,
            verdict=VerificationVerdict.VERIFICATION_FAILED,
            failed_stage=failed_stage,
            failure_code=err_code,
            summary=f"Verification aborted ({type(exc).__name__}): {exc}"[:1000],
            total_duration_ms=duration_ms,
            generated_at=completed_at,
        )
        update_values["evidence_report"] = evidence.model_dump(mode="json")

    try:
        async with tenant_session_factory(tenant_id) as db:
            await db.execute(
                update(TestRun)
                .where(TestRun.tenant_id == tenant_id, TestRun.id == run_id)
                .values(**update_values)
            )
            db.add(
                TestResult(
                    id=uuid.uuid4(),
                    tenant_id=tenant_id,
                    test_run_id=run_id,
                    test_name="__pipeline_error__",
                    status="ERROR",
                    duration_ms=duration_ms,
                    failure_message=f"{type(exc).__name__}: {exc}"[:4096],
                    created_at=completed_at,
                )
            )
            if suggestion_id is not None:
                await db.execute(
                    update(RefactoringSuggestion)
                    .where(
                        RefactoringSuggestion.tenant_id == tenant_id,
                        RefactoringSuggestion.id == suggestion_id,
                    )
                    .values(status=VerificationVerdict.VERIFICATION_FAILED.value)
                )
            await db.flush()
    except Exception:
        logger.exception("Failed to finalize aborted verification run %s", run_id)


async def execute_sandbox_test_run(
    request: SandboxExecutionRequest,
    *,
    runner: EphemeralSandboxRunner | None = None,
    tenant_session_factory: Callable[[uuid.UUID], Any] = get_tenant_db_context,
    test_run_id: uuid.UUID | None = None,
) -> SandboxExecutionResult:
    """
    Validate sandbox policy, execute inside ephemeral gVisor/Docker sandbox, and persist
    `TestRun` (plus diagnostic `TestResult` & `RefactoringSuggestion.status`) under tenant RLS.

    Uses two short tenant-scoped DB transactions so no PostgreSQL/PgBouncer transaction is
    held open while waiting up to 120s for container execution.
    """
    active_runner = runner or EphemeralSandboxRunner()

    # Fail closed BEFORE creating any TestRun row or launching a container
    raw_image = request.image if request.image is not None else settings.SANDBOX_IMAGE_DIGEST
    pinned = parse_and_validate_pinned_image(raw_image)
    validate_timeout_seconds(request.timeout_seconds)
    validate_command(request.command)
    validate_workspace_path(request.resolved_workspace())
    validate_sandbox_env(request.env)
    load_and_validate_seccomp_profile(active_runner.seccomp_profile_path)

    run_id = test_run_id or uuid.uuid4()
    started_at = datetime.now(timezone.utc)

    # Phase 1: persist initial RUNNING record under tenant RLS
    async with tenant_session_factory(request.tenant_id) as db:
        await _create_running_test_run(
            db,
            run_id=run_id,
            request=request,
            image_digest=pinned.canonical,
            started_at=started_at,
        )

    # Phase 2: execute ephemeral sandbox outside DB transaction
    phase3_committed = False
    try:
        result = await active_runner.execute(request, test_run_id=run_id)
        completed_at = datetime.now(timezone.utc)

        # Phase 3: persist terminal outcome (`PASSED` or `VERIFICATION_FAILED`) under tenant RLS
        async with tenant_session_factory(request.tenant_id) as db:
            await _finalize_test_run(
                db,
                run_id=run_id,
                request=request,
                result=result,
                completed_at=completed_at,
            )
        phase3_committed = True
    except BaseException as exc:
        if not phase3_committed:
            logger.exception("Sandbox verification run %s aborted unexpectedly", run_id)
            await _finalize_aborted_test_run(
                tenant_session_factory=tenant_session_factory,
                tenant_id=request.tenant_id,
                repository_id=request.repository_id,
                run_id=run_id,
                image_digest=pinned.canonical,
                started_at=started_at,
                exc=exc,
                failed_stage="sandbox_execution",
                sandbox_runtime=_resolve_sandbox_runtime(active_runner),
                suggestion_id=request.suggestion_id,
            )
        raise

    return result.model_copy(update={"test_run_id": run_id})


async def _create_running_test_run(
    db: AsyncSession,
    *,
    run_id: uuid.UUID,
    request: SandboxExecutionRequest,
    image_digest: str,
    started_at: datetime,
) -> TestRun:
    row = TestRun(
        id=run_id,
        tenant_id=request.tenant_id,
        repository_id=request.repository_id,
        suggestion_id=request.suggestion_id,
        kind=request.kind,
        run_index=request.run_index,
        status=TestRunStatus.RUNNING.value,
        verdict=VerificationVerdict.UNVERIFIED.value,
        sandbox_image_digest=image_digest,
        created_at=started_at,
    )
    db.add(row)
    await db.flush()
    return row


async def _finalize_test_run(
    db: AsyncSession,
    *,
    run_id: uuid.UUID,
    request: SandboxExecutionRequest,
    result: SandboxExecutionResult,
    completed_at: datetime,
) -> None:
    failure_details = (
        result.failure_report.model_dump(mode="json") if result.failure_report is not None else None
    )
    failure_code = result.failure_code.value if result.failure_code is not None else None

    await db.execute(
        update(TestRun)
        .where(
            TestRun.tenant_id == request.tenant_id,
            TestRun.id == run_id,
        )
        .values(
            status=result.status.value,
            verdict=canonical_verdict_from_status(result.status).value,
            duration_ms=result.duration_ms,
            sandbox_runtime=result.runtime.value,
            sandbox_image_digest=result.image_digest,
            exit_code=result.exit_code,
            failure_code=failure_code,
            failure_details=failure_details,
            completed_at=completed_at,
        )
    )

    if result.status == TestRunStatus.VERIFICATION_FAILED:
        test_name = (
            "__sandbox_timeout__"
            if result.failure_code == SandboxFailureCode.SANDBOX_TIMEOUT
            else "__sandbox_execution__"
        )
        failure_msg = (
            result.failure_report.message
            if result.failure_report is not None
            else f"Sandbox verification failed ({failure_code})"
        )
        if result.stderr:
            failure_msg = f"{failure_msg}\n{result.stderr[-2048:]}"
        db.add(
            TestResult(
                id=uuid.uuid4(),
                tenant_id=request.tenant_id,
                test_run_id=run_id,
                test_name=test_name,
                status="ERROR",
                duration_ms=result.duration_ms,
                failure_message=failure_msg[:4096],
                created_at=completed_at,
            )
        )

    if request.suggestion_id is not None:
        next_suggestion_status = (
            "VERIFIED" if result.status == TestRunStatus.PASSED else "VERIFICATION_FAILED"
        )
        await db.execute(
            update(RefactoringSuggestion)
            .where(
                RefactoringSuggestion.tenant_id == request.tenant_id,
                RefactoringSuggestion.id == request.suggestion_id,
            )
            .values(status=next_suggestion_status)
        )

    await db.flush()


async def enqueue_sandbox_verification_job(
    *,
    request: SandboxExecutionRequest,
    priority: str = "default",
    redis_client: Optional[Any] = None,
) -> dict[str, Any]:
    """Enqueue a `verification.sandbox` job onto `arq:queue:default` or `arq:queue:high`."""
    norm_priority = priority.strip().lower() if isinstance(priority, str) else "default"
    if norm_priority not in ("default", "high"):
        raise ValueError(f"Unsupported verification queue priority: {priority!r}")

    # Fail closed at enqueue time as well if image/seccomp/timeout are invalid
    raw_image = request.image if request.image is not None else settings.SANDBOX_IMAGE_DIGEST
    pinned = parse_and_validate_pinned_image(raw_image)
    validate_timeout_seconds(request.timeout_seconds)
    validate_command(request.command)
    validate_sandbox_env(request.env)
    load_and_validate_seccomp_profile(resolve_seccomp_profile_path())

    job_id = str(uuid.uuid4())
    payload = request.model_dump(mode="json")
    payload["image"] = pinned.canonical

    carrier = inject_trace_carrier()
    envelope = serialize_job_payload(
        job_id=job_id,
        tenant_id=str(request.tenant_id),
        priority=norm_priority,
        job_type=SANDBOX_VERIFICATION_JOB_TYPE,
        payload=payload,
        provider="sandbox",
        traceparent=carrier.get("traceparent"),
        tracestate=carrier.get("tracestate"),
    )
    client = redis_client or get_redis()
    await enqueue_job(client, envelope, priority=norm_priority)
    return {
        "job_id": job_id,
        "repository_id": request.repository_id,
        "image_digest": pinned.canonical,
        "priority": norm_priority,
        "queue": QUEUE_HIGH if norm_priority == "high" else QUEUE_DEFAULT,
        "status": "queued",
    }


async def process_sandbox_verification_job(
    parsed_payload: dict[str, Any],
    *,
    runner: EphemeralSandboxRunner | None = None,
    tenant_session_factory: Callable[[uuid.UUID], Any] = get_tenant_db_context,
) -> dict[str, Any]:
    """ARQ worker handler for `job_type == 'verification.sandbox'`."""
    inner = (
        parsed_payload.get("payload")
        if isinstance(parsed_payload.get("payload"), dict)
        else parsed_payload
    )
    request = SandboxExecutionRequest.model_validate(inner)
    result = await execute_sandbox_test_run(
        request,
        runner=runner,
        tenant_session_factory=tenant_session_factory,
    )
    return result.model_dump(mode="json")


async def execute_stage0_verification_run(
    request: Stage0VerificationRequest,
    *,
    runner: EphemeralSandboxRunner | None = None,
    tenant_session_factory: Callable[[uuid.UUID], Any] = get_tenant_db_context,
    test_run_id: uuid.UUID | None = None,
) -> Stage0VerificationResult:
    """
    Validate Stage-0 policy fail-closed, run Ruff SAST + Mypy + Offline CVE gates
    inside `EphemeralSandboxRunner` (`--network none`), and persist `TestRun` + per-gate
    `TestResult` rows under tenant RLS.
    """
    active_runner = runner or EphemeralSandboxRunner()
    raw_image = request.image if request.image is not None else settings.SANDBOX_IMAGE_DIGEST
    pinned = parse_and_validate_pinned_image(raw_image)
    validate_timeout_seconds(request.timeout_seconds)
    validate_workspace_path(request.workspace_path)
    validate_sandbox_env(request.env)
    load_and_validate_seccomp_profile(active_runner.seccomp_profile_path)

    run_id = test_run_id or uuid.uuid4()
    started_at = datetime.now(timezone.utc)

    # Phase 1: persist initial RUNNING record under tenant RLS
    async with tenant_session_factory(request.tenant_id) as db:
        row = TestRun(
            id=run_id,
            tenant_id=request.tenant_id,
            repository_id=request.repository_id,
            suggestion_id=request.suggestion_id,
            kind="stage0_static",
            run_index=1,
            status=TestRunStatus.RUNNING.value,
            verdict=VerificationVerdict.UNVERIFIED.value,
            sandbox_image_digest=pinned.canonical,
            created_at=started_at,
        )
        db.add(row)
        await db.flush()

    # Phase 2: execute Stage-0 static gates outside DB transaction
    phase3_committed = False
    try:
        gate_runner = Stage0StaticGateRunner(runner=active_runner)
        result = await gate_runner.run(request, test_run_id=run_id)
        completed_at = datetime.now(timezone.utc)

        # Phase 3: persist outcome, per-gate TestResult rows, and suggestion status on failure
        failure_code = result.failure_code.value if result.failure_code is not None else None
        failure_details = None if result.passed else result.model_dump(mode="json")

        async with tenant_session_factory(request.tenant_id) as db:
            await db.execute(
                update(TestRun)
                .where(
                    TestRun.tenant_id == request.tenant_id,
                    TestRun.id == run_id,
                )
                .values(
                    status=result.status.value,
                    verdict=canonical_verdict_from_status(result.status).value,
                    duration_ms=result.total_duration_ms,
                    sandbox_runtime=result.runtime.value,
                    sandbox_image_digest=result.image_digest,
                    exit_code=0 if result.passed else 1,
                    failure_code=failure_code,
                    failure_details=failure_details,
                    completed_at=completed_at,
                )
            )

            for gate_res in result.gates:
                if gate_res.status == GateStatus.PASSED:
                    tr_status = "PASSED"
                elif gate_res.status == GateStatus.SKIPPED:
                    tr_status = "SKIPPED"
                elif gate_res.status == GateStatus.ERROR:
                    tr_status = "ERROR"
                else:
                    tr_status = "FAILED"
                msg = _format_stage0_gate_failure_message(gate_res)

                db.add(
                    TestResult(
                        id=uuid.uuid4(),
                        tenant_id=request.tenant_id,
                        test_run_id=run_id,
                        test_name=f"__stage0_{gate_res.gate.value}__",
                        status=tr_status,
                        duration_ms=gate_res.duration_ms,
                        failure_message=msg,
                        created_at=completed_at,
                    )
                )

            if not result.passed and request.suggestion_id is not None:
                await db.execute(
                    update(RefactoringSuggestion)
                    .where(
                        RefactoringSuggestion.tenant_id == request.tenant_id,
                        RefactoringSuggestion.id == request.suggestion_id,
                    )
                    .values(status="VERIFICATION_FAILED")
                )

            await db.flush()
        phase3_committed = True
    except BaseException as exc:
        if not phase3_committed:
            logger.exception("Stage-0 verification run %s aborted unexpectedly", run_id)
            await _finalize_aborted_test_run(
                tenant_session_factory=tenant_session_factory,
                tenant_id=request.tenant_id,
                repository_id=request.repository_id,
                run_id=run_id,
                image_digest=pinned.canonical,
                started_at=started_at,
                exc=exc,
                failed_stage="stage0_static",
                sandbox_runtime=_resolve_sandbox_runtime(active_runner),
                suggestion_id=request.suggestion_id,
            )
        raise

    return result.model_copy(update={"test_run_id": run_id})


class FullVerificationRequest(BaseModel):
    """Input payload for the end-to-end SCRUM-637 verification orchestrator."""

    tenant_id: uuid.UUID
    repository_id: uuid.UUID
    workspace_path: str = Field(..., min_length=1)
    suggestion_id: uuid.UUID | None = None
    project_id: uuid.UUID | None = None
    pull_request_id: uuid.UUID | None = None
    commit_sha: str | None = Field(default=None, max_length=40)
    unified_diff: str = ""
    changed_files: list[str] = Field(default_factory=list)
    changed_symbols: list[str] = Field(default_factory=list)
    coverage_map: dict[str, list[str]] = Field(default_factory=dict)
    image: str | None = None
    baseline_mutation_score: float = Field(default=DEFAULT_BASELINE_MUTATION_SCORE, ge=0.0, le=1.0)
    timeout_seconds: float = Field(
        default=DEFAULT_SANDBOX_TIMEOUT_SECONDS,
        gt=0.0,
        le=MAX_SANDBOX_TIMEOUT_SECONDS,
    )
    target_paths: list[str] = Field(default_factory=lambda: ["."])
    skip_mutation: bool = False


async def _load_repo_flaky_rates(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
) -> dict[str, float]:
    rows = (
        await db.execute(
            select(FlakyTest.test_name, FlakyTest.flake_rate).where(
                FlakyTest.tenant_id == tenant_id,
                FlakyTest.repository_id == repository_id,
            )
        )
    ).all()
    return {str(name): float(rate) for name, rate in rows}


async def execute_tiered_verification_run(
    request: TieredSelectionRequest,
    *,
    orchestrator: TieredTestOrchestrator | None = None,
    runner: EphemeralSandboxRunner | None = None,
    symbol_graph: InMemorySymbolGraph | None = None,
    tenant_session_factory: Callable[[uuid.UUID], Any] = get_tenant_db_context,
    test_run_id: uuid.UUID | None = None,
) -> TieredExecutionReport:
    """Execute 3-tier verification in sandbox and persist `TestRun` + per-tier `TestResult` rows."""
    active_runner = runner or EphemeralSandboxRunner()
    active_orchestrator = orchestrator or TieredTestOrchestrator(
        runner=active_runner,
        symbol_graph=symbol_graph,
    )
    raw_image = request.image if request.image is not None else settings.SANDBOX_IMAGE_DIGEST
    pinned = parse_and_validate_pinned_image(raw_image)
    validate_timeout_seconds(request.timeout_seconds)
    validate_workspace_path(request.workspace_path)
    load_and_validate_seccomp_profile(active_runner.seccomp_profile_path)

    run_id = test_run_id or uuid.uuid4()
    started_at = datetime.now(timezone.utc)

    async with tenant_session_factory(request.tenant_id) as db:
        flaky_rates = await _load_repo_flaky_rates(
            db, tenant_id=request.tenant_id, repository_id=request.repository_id
        )
        db.add(
            TestRun(
                id=run_id,
                tenant_id=request.tenant_id,
                repository_id=request.repository_id,
                suggestion_id=request.suggestion_id,
                kind="tiered",
                run_index=1,
                status=TestRunStatus.RUNNING.value,
                verdict=VerificationVerdict.UNVERIFIED.value,
                sandbox_image_digest=pinned.canonical,
                created_at=started_at,
            )
        )
        await db.flush()

    phase3_committed = False
    try:
        report = await active_orchestrator.execute(
            request,
            flaky_rates=flaky_rates,
            test_run_id=run_id,
        )
        completed_at = datetime.now(timezone.utc)
        verdict = canonical_verdict_from_status(report.status)
        failure_code = report.failure_code.value if report.failure_code is not None else None
        failure_details = None if report.passed else report.model_dump(mode="json")
        resolved_runtime = _resolve_sandbox_runtime(active_runner)

        async with tenant_session_factory(request.tenant_id) as db:
            await db.execute(
                update(TestRun)
                .where(TestRun.tenant_id == request.tenant_id, TestRun.id == run_id)
                .values(
                    status=report.status.value,
                    verdict=verdict.value,
                    duration_ms=report.total_duration_ms,
                    sandbox_runtime=resolved_runtime,
                    sandbox_image_digest=pinned.canonical,
                    exit_code=0 if report.passed else 1,
                    failure_code=failure_code,
                    failure_details=failure_details,
                    completed_at=completed_at,
                )
            )
            for tier_res in report.tiers:
                summary_msg = tier_res.failure_message
                if not summary_msg and tier_res.flaky_quarantined:
                    summary_msg = f"Quarantined flaky tests after retry: {', '.join(tier_res.flaky_quarantined)}"
                db.add(
                    TestResult(
                        id=uuid.uuid4(),
                        tenant_id=request.tenant_id,
                        test_run_id=run_id,
                        test_name=f"__{tier_res.tier.value}__",
                        status=tier_res.status.value,
                        duration_ms=tier_res.duration_ms,
                        failure_message=summary_msg[:4096] if summary_msg else None,
                        created_at=completed_at,
                    )
                )
            if not report.passed and request.suggestion_id is not None:
                await db.execute(
                    update(RefactoringSuggestion)
                    .where(
                        RefactoringSuggestion.tenant_id == request.tenant_id,
                        RefactoringSuggestion.id == request.suggestion_id,
                    )
                    .values(status=VerificationVerdict.VERIFICATION_FAILED.value)
                )
            await db.flush()
        phase3_committed = True
    except BaseException as exc:
        if not phase3_committed:
            logger.exception("Tiered verification run %s aborted unexpectedly", run_id)
            await _finalize_aborted_test_run(
                tenant_session_factory=tenant_session_factory,
                tenant_id=request.tenant_id,
                repository_id=request.repository_id,
                run_id=run_id,
                image_digest=pinned.canonical,
                started_at=started_at,
                exc=exc,
                failed_stage="tiered_tests",
                sandbox_runtime=_resolve_sandbox_runtime(active_runner),
                suggestion_id=request.suggestion_id,
            )
        raise

    return report


def _stage0_evidence_from_result(res: Stage0VerificationResult) -> Stage0EvidenceMatrix:
    gate_statuses: dict[str, str] = {}
    finding_counts: dict[str, int] = {}
    for g in res.gates:
        gate_statuses[g.gate.value] = g.status.value
        finding_counts[g.gate.value] = len(g.findings)
    return Stage0EvidenceMatrix(
        status=res.status.value,
        passed=res.passed,
        duration_ms=res.total_duration_ms,
        failure_code=res.failure_code.value if res.failure_code else None,
        gates=gate_statuses,
        finding_counts=finding_counts,
    )


def _format_stage0_gate_failure_message(gate_res: StaticGateStageResult) -> str | None:
    """Format diagnostic message for a Stage-0 gate result, capped to 4096 chars."""
    if gate_res.status == GateStatus.PASSED:
        return None
    if gate_res.status == GateStatus.SKIPPED:
        msg = "Skipped after earlier Stage-0 failure"
    elif gate_res.status == GateStatus.ERROR:
        msg = gate_res.error_message or "Stage-0 gate execution error"
    else:
        details = [
            f"{f.file_path or f.package_name or '?'}:{f.line or 0} [{f.rule_id}] {f.message}"
            for f in gate_res.findings[:10]
        ]
        msg = "\n".join(details) if details else (gate_res.error_message or "Gate failed")
    return msg[:4096] if msg else None


def _mutation_evidence_from_result(res: MutationVerificationResult) -> MutationEvidenceSummary:
    surviving = [
        SurvivingMutantEvidence(
            mutant_id=m.mutant_id,
            file_path=m.file_path,
            line=m.line,
            end_line=m.end_line,
            operator=str(m.operator.value if hasattr(m.operator, "value") else m.operator),
            original_code=m.original_code,
            mutated_code=m.mutated_code,
            covering_tests=list(m.covering_tests),
            uncovered=m.uncovered,
        )
        for m in res.surviving_mutants
    ]
    return MutationEvidenceSummary(
        status=res.status.value,
        passed=res.passed,
        mutation_score=res.mutation_score,
        baseline_mutation_score=res.baseline_mutation_score,
        total_mutants=res.total_mutants,
        killed_mutants=res.killed_mutants,
        survived_mutants=res.survived_mutants,
        timed_out_mutants=res.timeout_mutants,
        duration_ms=res.total_duration_ms,
        surviving_mutants=surviving,
    )


def _resolve_stage0_target_paths(
    workspace_path: str,
    requested_target_paths: Sequence[str],
    changed_files: Sequence[str],
    unified_diff: str,
) -> list[str]:
    """Scope Stage-0 targets to existing changed `.py` files inside the workspace."""
    requested = list(requested_target_paths)
    if requested != ["."]:
        return requested

    candidates: list[str] = list(changed_files)
    if unified_diff:
        candidates.extend(parse_unified_diff(unified_diff).keys())
    if not candidates:
        return requested

    ws_root = Path(workspace_path).resolve()
    scoped: set[str] = set()
    for raw in candidates:
        cleaned = raw.strip().replace("\\", "/")
        if not cleaned or not cleaned.endswith(".py"):
            continue
        cand = (ws_root / cleaned).resolve()
        if ws_root in cand.parents and cand.is_file():
            scoped.add(cand.relative_to(ws_root).as_posix())

    return sorted(scoped) if scoped else requested


async def execute_full_verification_pipeline(
    request: FullVerificationRequest,
    *,
    sandbox_runner: EphemeralSandboxRunner | None = None,
    stage0_runner: Stage0StaticGateRunner | None = None,
    tiered_orchestrator: TieredTestOrchestrator | None = None,
    mutation_engine: DiffTargetedMutationEngine | None = None,
    symbol_graph: InMemorySymbolGraph | None = None,
    tenant_session_factory: Callable[[uuid.UUID], Any] = get_tenant_db_context,
    test_run_id: uuid.UUID | None = None,
) -> VerificationEvidenceReport:
    """
    Execute end-to-end SCRUM-637 pipeline (`Stage 0 -> Tiers 1-3 -> Tier 4 Mutation -> Evidence`),
    persist `VerificationEvidenceReport` + canonical `VerificationVerdict`, and stage an atomic
    `verification.failed` OutboxEvent when the candidate fails verification.
    """
    active_runner = sandbox_runner or EphemeralSandboxRunner()
    active_stage0 = stage0_runner or Stage0StaticGateRunner(runner=active_runner)
    active_tiered = tiered_orchestrator or TieredTestOrchestrator(
        runner=active_runner, symbol_graph=symbol_graph
    )
    active_mutation = mutation_engine or DiffTargetedMutationEngine(runner=active_runner)

    raw_image = request.image if request.image is not None else settings.SANDBOX_IMAGE_DIGEST
    pinned = parse_and_validate_pinned_image(raw_image)
    validate_timeout_seconds(request.timeout_seconds)
    validate_workspace_path(request.workspace_path)
    load_and_validate_seccomp_profile(active_runner.seccomp_profile_path)

    run_id = test_run_id or uuid.uuid4()
    started_at = datetime.now(timezone.utc)

    # Phase 1: persist UNVERIFIED run & resolve project/suggestion/PR/flaky metadata under tenant RLS
    resolved_project_id = request.project_id
    resolved_pr_id = request.pull_request_id
    resolved_commit_sha = (
        request.commit_sha.strip() if request.commit_sha and request.commit_sha.strip() else None
    )
    effective_diff = request.unified_diff

    async with tenant_session_factory(request.tenant_id) as db:
        flaky_rates = await _load_repo_flaky_rates(
            db, tenant_id=request.tenant_id, repository_id=request.repository_id
        )
        if resolved_project_id is None:
            resolved_project_id = await db.scalar(
                select(Repository.project_id).where(
                    Repository.tenant_id == request.tenant_id,
                    Repository.id == request.repository_id,
                )
            )
        if request.suggestion_id is not None:
            sug_row = await db.scalar(
                select(RefactoringSuggestion).where(
                    RefactoringSuggestion.tenant_id == request.tenant_id,
                    RefactoringSuggestion.id == request.suggestion_id,
                )
            )
            if sug_row is not None:
                if resolved_project_id is None:
                    resolved_project_id = sug_row.project_id
                if resolved_pr_id is None:
                    resolved_pr_id = sug_row.pull_request_id
                if not effective_diff and sug_row.proposed_diff:
                    effective_diff = sug_row.proposed_diff
        if resolved_commit_sha is None and resolved_pr_id is not None:
            pr_head_sha = await db.scalar(
                select(PullRequest.head_sha).where(
                    PullRequest.tenant_id == request.tenant_id,
                    PullRequest.id == resolved_pr_id,
                )
            )
            if pr_head_sha and pr_head_sha.strip():
                resolved_commit_sha = pr_head_sha.strip()

        db.add(
            TestRun(
                id=run_id,
                tenant_id=request.tenant_id,
                repository_id=request.repository_id,
                suggestion_id=request.suggestion_id,
                kind="full_pipeline",
                run_index=1,
                status=TestRunStatus.UNVERIFIED.value,
                verdict=VerificationVerdict.UNVERIFIED.value,
                commit_sha=resolved_commit_sha,
                sandbox_image_digest=pinned.canonical,
                created_at=started_at,
            )
        )
        await db.flush()

    phase3_committed = False
    current_stage = "stage0_static"
    stage0_res: Stage0VerificationResult | None = None
    mut_res: MutationVerificationResult | None = None

    try:
        await publish_pending_status(
            tenant_id=request.tenant_id,
            repository_id=request.repository_id,
            project_id=resolved_project_id,
            commit_sha=resolved_commit_sha,
            run_id=run_id,
            tenant_session_factory=tenant_session_factory,
        )

        # Phase 2: execute Stage 0 -> Tiers 1-3 -> Tier 4 outside DB transaction
        failed_stage: str | None = None
        failure_code_val: str | None = None
        failure_summary = ""
        total_duration_ms = 0

        stage0_target_paths = _resolve_stage0_target_paths(
            request.workspace_path,
            request.target_paths,
            request.changed_files,
            effective_diff,
        )
        stage0_req = Stage0VerificationRequest(
            tenant_id=request.tenant_id,
            repository_id=request.repository_id,
            workspace_path=request.workspace_path,
            suggestion_id=request.suggestion_id,
            image=pinned.canonical,
            target_paths=stage0_target_paths,
            timeout_seconds=request.timeout_seconds,
        )
        stage0_res = await active_stage0.run(stage0_req, test_run_id=run_id)
        stage0_matrix = _stage0_evidence_from_result(stage0_res)
        total_duration_ms += stage0_res.total_duration_ms

        tiers_matrix: dict[str, TierEvidenceSummary] = {}
        mutation_matrix: MutationEvidenceSummary | None = None
        tiered_res: TieredExecutionReport | None = None

        if not stage0_res.passed:
            failed_stage = (
                stage0_res.failure_code.value.lower()
                if stage0_res.failure_code is not None
                else "stage0_static"
            )
            failure_code_val = stage0_res.failure_code.value if stage0_res.failure_code else None
            failure_summary = f"Stage-0 static gate failed ({failed_stage})."
            for skipped_tier in ("tier_1", "tier_2", "tier_3"):
                tiers_matrix[skipped_tier] = TierEvidenceSummary(
                    tier=skipped_tier, status=TierStatus.SKIPPED.value
                )
            mutation_matrix = MutationEvidenceSummary(
                status=TierStatus.SKIPPED.value,
                passed=False,
                mutation_score=0.0,
                baseline_mutation_score=request.baseline_mutation_score,
            )
        else:
            current_stage = "tiered_tests"
            tiered_req = TieredSelectionRequest(
                tenant_id=request.tenant_id,
                repository_id=request.repository_id,
                workspace_path=request.workspace_path,
                suggestion_id=request.suggestion_id,
                unified_diff=effective_diff,
                changed_files=request.changed_files,
                changed_symbols=request.changed_symbols,
                coverage_map=request.coverage_map,
                image=pinned.canonical,
                timeout_seconds=request.timeout_seconds,
            )
            tiered_res = await active_tiered.execute(
                tiered_req, flaky_rates=flaky_rates, test_run_id=run_id
            )
            total_duration_ms += tiered_res.total_duration_ms
            for t in tiered_res.tiers:
                tiers_matrix[t.tier.value] = TierEvidenceSummary(
                    tier=t.tier.value,
                    status=t.status.value,
                    selected_tests=t.selected_targets,
                    executed=t.executed,
                    passed=t.passed,
                    failed=t.failed,
                    skipped=t.skipped,
                    flaky_quarantined=t.flaky_quarantined,
                    duration_ms=t.duration_ms,
                )

            if not tiered_res.passed:
                failed_stage = tiered_res.failed_stage or "tiered_tests"
                failure_code_val = (
                    tiered_res.failure_code.value if tiered_res.failure_code else None
                )
                failure_summary = f"Tiered sandbox test suite failed at {failed_stage}."
                mutation_matrix = MutationEvidenceSummary(
                    status=TierStatus.SKIPPED.value,
                    passed=False,
                    mutation_score=0.0,
                    baseline_mutation_score=request.baseline_mutation_score,
                )
            elif request.skip_mutation:
                mutation_matrix = MutationEvidenceSummary(
                    status=TierStatus.SKIPPED.value,
                    passed=True,
                    mutation_score=1.0,
                    baseline_mutation_score=request.baseline_mutation_score,
                )
            else:
                current_stage = "tier_4_mutation"
                mut_req = MutationVerificationRequest(
                    tenant_id=request.tenant_id,
                    repository_id=request.repository_id,
                    workspace_path=request.workspace_path,
                    suggestion_id=request.suggestion_id,
                    unified_diff=effective_diff,
                    scope=MutationScope.DIFF_TARGETED,
                    image=pinned.canonical,
                    baseline_mutation_score=request.baseline_mutation_score,
                    timeout_seconds=request.timeout_seconds,
                )
                mut_res = await active_mutation.run(mut_req, test_run_id=run_id)
                total_duration_ms += mut_res.total_duration_ms
                mutation_matrix = _mutation_evidence_from_result(mut_res)
                if not mut_res.passed:
                    failed_stage = "tier_4_mutation"
                    failure_code_val = mut_res.failure_code.value if mut_res.failure_code else None
                    failure_summary = (
                        mut_res.failure_message
                        or f"Mutation score {mut_res.mutation_score:.4f} below baseline {request.baseline_mutation_score:.4f}."
                    )

        overall_passed = failed_stage is None
        verdict = (
            VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS
            if overall_passed
            else VerificationVerdict.VERIFICATION_FAILED
        )
        if overall_passed:
            failure_summary = (
                "All Stage-0 static gates, Tiers 1-3 tests, and mutation checks passed."
            )

        completed_at = datetime.now(timezone.utc)
        evidence_report = VerificationEvidenceReport(
            run_id=run_id,
            tenant_id=request.tenant_id,
            repository_id=request.repository_id,
            project_id=resolved_project_id,
            pull_request_id=resolved_pr_id,
            suggestion_id=request.suggestion_id,
            commit_sha=resolved_commit_sha,
            verdict=verdict,
            failed_stage=failed_stage,
            failure_code=failure_code_val,
            summary=failure_summary,
            stage0=stage0_matrix,
            tiers=tiers_matrix,
            tier_4_mutation=mutation_matrix,
            total_duration_ms=total_duration_ms,
            generated_at=completed_at,
        )
        evidence_payload = evidence_report.model_dump(mode="json")
        resolved_runtime = _resolve_sandbox_runtime(
            active_runner,
            stage0_res=stage0_res,
            mut_res=mut_res,
        )

        # Phase 3: persist evidence_report, TestResult rows, suggestion status, and atomic OutboxEvent
        current_stage = "persist_evidence"
        async with tenant_session_factory(request.tenant_id) as db:
            await db.execute(
                update(TestRun)
                .where(TestRun.tenant_id == request.tenant_id, TestRun.id == run_id)
                .values(
                    status=verdict.value,
                    verdict=verdict.value,
                    evidence_report=evidence_payload,
                    commit_sha=resolved_commit_sha,
                    duration_ms=total_duration_ms,
                    sandbox_runtime=resolved_runtime,
                    sandbox_image_digest=pinned.canonical,
                    exit_code=0 if overall_passed else 1,
                    failure_code=failure_code_val,
                    failure_details=None if overall_passed else evidence_payload,
                    completed_at=completed_at,
                )
            )

            for g in stage0_res.gates:
                db.add(
                    TestResult(
                        id=uuid.uuid4(),
                        tenant_id=request.tenant_id,
                        test_run_id=run_id,
                        test_name=f"__stage0_{g.gate.value}__",
                        status=g.status.value,
                        duration_ms=g.duration_ms,
                        failure_message=_format_stage0_gate_failure_message(g),
                        created_at=completed_at,
                    )
                )
            if tiered_res is not None:
                for tier_res in tiered_res.tiers:
                    db.add(
                        TestResult(
                            id=uuid.uuid4(),
                            tenant_id=request.tenant_id,
                            test_run_id=run_id,
                            test_name=f"__{tier_res.tier.value}__",
                            status=tier_res.status.value,
                            duration_ms=tier_res.duration_ms,
                            failure_message=(
                                tier_res.failure_message[:4096]
                                if tier_res.failure_message
                                else None
                            ),
                            created_at=completed_at,
                        )
                    )
            if mut_res is not None:
                db.add(
                    TestResult(
                        id=uuid.uuid4(),
                        tenant_id=request.tenant_id,
                        test_run_id=run_id,
                        test_name="__tier_4_mutation__",
                        status=mut_res.status.value,
                        duration_ms=mut_res.total_duration_ms,
                        failure_message=(
                            mut_res.failure_message[:4096] if mut_res.failure_message else None
                        ),
                        created_at=completed_at,
                    )
                )

            if request.suggestion_id is not None:
                next_sug_status = (
                    "VERIFIED" if overall_passed else VerificationVerdict.VERIFICATION_FAILED.value
                )
                await db.execute(
                    update(RefactoringSuggestion)
                    .where(
                        RefactoringSuggestion.tenant_id == request.tenant_id,
                        RefactoringSuggestion.id == request.suggestion_id,
                    )
                    .values(status=next_sug_status)
                )

            if verdict == VerificationVerdict.VERIFICATION_FAILED:
                outbox_data: dict[str, Any] = {
                    "project_id": str(resolved_project_id) if resolved_project_id else None,
                    "run_id": str(run_id),
                    "pull_request_id": str(resolved_pr_id) if resolved_pr_id else None,
                    "commit_sha": resolved_commit_sha,
                    "mutation_score": (mutation_matrix.mutation_score if mutation_matrix else None),
                    "failed_stage": failed_stage,
                    "verdict": verdict.value,
                    "failure_code": failure_code_val,
                    "summary": failure_summary,
                }
                record_outbox_event(
                    db,
                    tenant_id=request.tenant_id,
                    event_type="verification.failed",
                    aggregate_type="test_run",
                    aggregate_id=run_id,
                    project_id=resolved_project_id,
                    payload=outbox_data,
                )

            await db.flush()
        phase3_committed = True
    except BaseException as exc:
        if not phase3_committed:
            logger.exception(
                "Full verification pipeline run %s aborted unexpectedly at stage %s",
                run_id,
                current_stage,
            )
            await _finalize_aborted_test_run(
                tenant_session_factory=tenant_session_factory,
                tenant_id=request.tenant_id,
                repository_id=request.repository_id,
                run_id=run_id,
                image_digest=pinned.canonical,
                started_at=started_at,
                exc=exc,
                failed_stage=current_stage,
                sandbox_runtime=_resolve_sandbox_runtime(
                    active_runner,
                    stage0_res=stage0_res,
                    mut_res=mut_res,
                ),
                project_id=resolved_project_id,
                pull_request_id=resolved_pr_id,
                suggestion_id=request.suggestion_id,
                commit_sha=resolved_commit_sha,
                include_evidence=True,
            )
        raise

    await publish_final_status_and_pr(
        tenant_id=request.tenant_id,
        repository_id=request.repository_id,
        project_id=resolved_project_id,
        commit_sha=resolved_commit_sha,
        run_id=run_id,
        verdict=verdict,
        summary=failure_summary,
        suggestion_id=request.suggestion_id,
        unified_diff=effective_diff or "",
        tenant_session_factory=tenant_session_factory,
    )

    return evidence_report


def _serialize_run_summary(row: TestRun, project_id: uuid.UUID | None) -> VerificationRunSummary:
    return VerificationRunSummary(
        id=row.id,
        tenant_id=row.tenant_id,
        repository_id=row.repository_id,
        project_id=project_id,
        suggestion_id=row.suggestion_id,
        kind=row.kind,
        run_index=row.run_index,
        status=row.status,
        verdict=VerificationVerdict(
            row.verdict
            if row.verdict in VerificationVerdict.__members__
            else canonical_verdict_from_status(row.status).value
        ),
        commit_sha=row.commit_sha,
        duration_ms=row.duration_ms,
        sandbox_runtime=row.sandbox_runtime,
        sandbox_image_digest=row.sandbox_image_digest,
        exit_code=row.exit_code,
        failure_code=row.failure_code,
        completed_at=row.completed_at,
        created_at=row.created_at,
    )


async def list_verification_runs(
    user: TokenClaims,
    *,
    repository_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    verdict: str | None = None,
    limit: int = 50,
    offset: int = 0,
    tenant_session_factory: Callable[[uuid.UUID], Any] = get_tenant_db_context,
) -> VerificationRunListResponse:
    """List verification runs scoped by tenant RLS and caller project ABAC."""
    if project_id is not None:
        await project_access.assert_project_access(user, project_id)

    roles = await resolve_caller_roles(user)
    tenant_wide = project_access.has_tenant_wide_access(roles)

    async with tenant_session_factory(user.tenant_uuid) as db:
        filters = [TestRun.tenant_id == user.tenant_uuid]
        if repository_id is not None:
            filters.append(TestRun.repository_id == repository_id)
        if project_id is not None:
            filters.append(Repository.project_id == project_id)
        if verdict and verdict.strip():
            filters.append(TestRun.verdict == verdict.strip().upper())

        if not tenant_wide and project_id is None:
            identity_conditions = [User.google_sub == user.sub]
            if user.email:
                identity_conditions.append(User.email == user.email)
            member_projects_subq = (
                select(ProjectMember.project_id)
                .join(User, User.id == ProjectMember.user_id)
                .where(
                    ProjectMember.tenant_id == user.tenant_uuid,
                    User.tenant_id == user.tenant_uuid,
                    User.is_active.is_(True),
                    or_(*identity_conditions),
                )
            )
            filters.append(Repository.project_id.in_(member_projects_subq))

        count_stmt = (
            select(func.count())
            .select_from(TestRun)
            .join(
                Repository,
                (Repository.id == TestRun.repository_id)
                & (Repository.tenant_id == TestRun.tenant_id),
            )
            .where(*filters)
        )
        total = int((await db.scalar(count_stmt)) or 0)

        rows = (
            await db.execute(
                select(TestRun, Repository.project_id)
                .join(
                    Repository,
                    (Repository.id == TestRun.repository_id)
                    & (Repository.tenant_id == TestRun.tenant_id),
                )
                .where(*filters)
                .order_by(TestRun.created_at.desc(), TestRun.id.desc())
                .limit(limit)
                .offset(offset)
            )
        ).all()

    items = [_serialize_run_summary(run_row, proj_id) for run_row, proj_id in rows]
    return VerificationRunListResponse(items=items, total=total)


async def get_verification_run_detail(
    user: TokenClaims,
    run_id: uuid.UUID,
    *,
    tenant_session_factory: Callable[[uuid.UUID], Any] = get_tenant_db_context,
) -> VerificationRunDetailResponse:
    """Retrieve a single verification run with Architecture §9.5 evidence and results."""
    async with tenant_session_factory(user.tenant_uuid) as db:
        row = (
            await db.execute(
                select(TestRun, Repository.project_id)
                .outerjoin(
                    Repository,
                    (Repository.id == TestRun.repository_id)
                    & (Repository.tenant_id == TestRun.tenant_id),
                )
                .where(TestRun.tenant_id == user.tenant_uuid, TestRun.id == run_id)
            )
        ).first()
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Verification run '{run_id}' not found.",
            )
        run_obj, proj_id = row

        result_rows = (
            await db.scalars(
                select(TestResult)
                .where(
                    TestResult.tenant_id == user.tenant_uuid,
                    TestResult.test_run_id == run_id,
                )
                .order_by(TestResult.created_at.asc(), TestResult.id.asc())
            )
        ).all()

    if proj_id is not None:
        await project_access.assert_project_access(user, proj_id)

    summary = _serialize_run_summary(run_obj, proj_id)
    parsed_evidence = (
        VerificationEvidenceReport.model_validate(run_obj.evidence_report)
        if isinstance(run_obj.evidence_report, dict)
        else None
    )
    results = [
        TestResultItem(
            id=r.id,
            test_name=r.test_name,
            status=r.status,
            duration_ms=r.duration_ms,
            failure_message=r.failure_message,
            created_at=r.created_at,
        )
        for r in result_rows
    ]
    return VerificationRunDetailResponse(
        **summary.model_dump(),
        failure_details=run_obj.failure_details,
        evidence_report=parsed_evidence,
        results=results,
    )


async def trigger_suggestion_verification(
    user: TokenClaims,
    suggestion_id: uuid.UUID,
    body: TriggerVerificationRequest,
    *,
    sandbox_runner: EphemeralSandboxRunner | None = None,
    stage0_runner: Stage0StaticGateRunner | None = None,
    tiered_orchestrator: TieredTestOrchestrator | None = None,
    mutation_engine: DiffTargetedMutationEngine | None = None,
    symbol_graph: InMemorySymbolGraph | None = None,
    tenant_session_factory: Callable[[uuid.UUID], Any] = get_tenant_db_context,
) -> VerificationRunDetailResponse:
    """Trigger end-to-end verification for a `RefactoringSuggestion` under RBAC/ABAC/RLS."""
    async with tenant_session_factory(user.tenant_uuid) as db:
        sug = await db.scalar(
            select(RefactoringSuggestion).where(
                RefactoringSuggestion.tenant_id == user.tenant_uuid,
                RefactoringSuggestion.id == suggestion_id,
            )
        )
        if sug is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Refactoring suggestion '{suggestion_id}' not found.",
            )
        project_id = sug.project_id
        repository_id = sug.repository_id
        pull_request_id = sug.pull_request_id
        analysis_id = sug.analysis_id
        proposed_diff = sug.proposed_diff

    await project_access.assert_project_access(user, project_id)

    async def _run_pipeline(resolved_workspace_path: str, resolved_commit_sha: str | None):
        try:
            evidence = await execute_full_verification_pipeline(
                FullVerificationRequest(
                    tenant_id=user.tenant_uuid,
                    repository_id=repository_id,
                    suggestion_id=suggestion_id,
                    project_id=project_id,
                    pull_request_id=pull_request_id,
                    commit_sha=resolved_commit_sha,
                    unified_diff=proposed_diff or "",
                    workspace_path=resolved_workspace_path,
                    image=body.image,
                    baseline_mutation_score=body.baseline_mutation_score,
                    timeout_seconds=body.timeout_seconds,
                    skip_mutation=body.skip_mutation,
                ),
                sandbox_runner=sandbox_runner,
                stage0_runner=stage0_runner,
                tiered_orchestrator=tiered_orchestrator,
                mutation_engine=mutation_engine,
                symbol_graph=symbol_graph,
                tenant_session_factory=tenant_session_factory,
            )
        except (SandboxPolicyError, ValueError) as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=str(exc),
            ) from exc
        except Exception:
            logger.exception(
                "Unexpected failure triggering verification for suggestion %s",
                suggestion_id,
            )
            raise
        return await get_verification_run_detail(
            user,
            evidence.run_id,
            tenant_session_factory=tenant_session_factory,
        )

    if body.workspace_path is not None:
        explicit_workspace = body.workspace_path.strip()
        if not explicit_workspace:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="workspace_path must not be empty when explicitly provided.",
            )
        return await _run_pipeline(explicit_workspace, body.commit_sha)

    async with tenant_session_factory(user.tenant_uuid) as db:
        repo = await db.scalar(
            select(Repository).where(
                Repository.tenant_id == user.tenant_uuid,
                Repository.id == repository_id,
            )
        )
        if repo is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Repository '{repository_id}' not found for suggestion '{suggestion_id}'.",
            )
        repo_full_name = repo.full_name
        default_branch = repo.default_branch or "main"

        target_sha: str | None = (
            body.commit_sha.strip() if body.commit_sha and body.commit_sha.strip() else None
        )
        if target_sha is None and pull_request_id is not None:
            target_sha = await db.scalar(
                select(PullRequest.head_sha).where(
                    PullRequest.tenant_id == user.tenant_uuid,
                    PullRequest.id == pull_request_id,
                )
            )
        if target_sha is None and analysis_id is not None:
            target_sha = await db.scalar(
                select(CodeAnalysis.commit_sha).where(
                    CodeAnalysis.tenant_id == user.tenant_uuid,
                    CodeAnalysis.id == analysis_id,
                )
            )
        if target_sha is None:
            target_sha = await db.scalar(
                select(ScipIndex.commit_sha)
                .where(
                    ScipIndex.tenant_id == user.tenant_uuid,
                    ScipIndex.repository_id == repository_id,
                )
                .order_by(ScipIndex.created_at.desc())
                .limit(1)
            )

        access_token = await _load_github_access_token(
            db,
            tenant_id=user.tenant_uuid,
            project_id=project_id,
            integration_id=getattr(repo, "integration_id", None),
        )

    try:
        async with shallow_clone_github_repository(
            repo_full_name=repo_full_name,
            commit_sha=target_sha,
            default_branch=default_branch,
            access_token=access_token,
            parent_dir=settings.SANDBOX_WORKSPACE_ROOT,
            world_readable=True,
        ) as (cloned_dir, cloned_sha):
            return await _run_pipeline(str(cloned_dir), body.commit_sha or cloned_sha)
    except ScipCloneError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Failed to check out repository '{repo_full_name}' for verification: {exc}",
        ) from exc


__all__ = [
    "FullVerificationRequest",
    "SANDBOX_VERIFICATION_JOB_TYPE",
    "enqueue_sandbox_verification_job",
    "execute_full_verification_pipeline",
    "execute_sandbox_test_run",
    "execute_stage0_verification_run",
    "execute_tiered_verification_run",
    "get_verification_run_detail",
    "list_verification_runs",
    "process_sandbox_verification_job",
    "trigger_suggestion_verification",
]
