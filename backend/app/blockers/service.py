"""
TASK-307-1 / SCRUM-543 (STORY-307 — US-71):
Tenant-Scoped Operational Blocker Detection & Atomic Risk + Outbox Service.

Implements the canonical detection, deduplication, and state-reset rules specified in
`docs/blocker-detection-stale-pr-and-incident-spike-bdd-specs.md`:
1. Stale PR detection (`STALE_PR`):
   - Flags open PRs idle strictly longer than `Project.pr_stale_threshold_hours`
     (default 48h), evaluating max activity across PR timestamps, linked commits,
     and PR reviews.
   - Preserves `PullRequest.updated_at` when setting `is_stale = True` so ORM
     `onupdate` defaults never mask staleness on subsequent sweeps.
   - Atomically upserts 1 `Risk` + 1 `OutboxEvent(event_type="risk.detected")`
     using PostgreSQL `INSERT ... ON CONFLICT ... WHERE status IN ('OPEN', 'ACKNOWLEDGED')
     DO NOTHING RETURNING id`, suppressing duplicates across repeated runs and
     concurrent worker sweeps.
   - Cleanly resets `is_stale = False` and transitions active `STALE_PR` risks to
     `RESOLVED` on new commit/review activity or PR closure/merge.
2. Incident Spike detection (`INCIDENT_SPIKE`):
   - Flags active projects with `>= 3` incidents in the rolling 60-minute window
     `[now - 60m, now]` with atomic `Risk` + `OutboxEvent` commit.
   - Applies anti-flapping hysteresis when resetting active `INCIDENT_SPIKE` risks:
     resolves iff `incident_count == 0` OR (`incident_count < 3` AND
     `now - risk.created_at >= 60 minutes`).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from enum import Enum
import logging
from typing import Any, Optional
import uuid

from sqlalchemy import func, or_, select, text, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import (
    CommunicationEvent,
    Commit,
    Incident,
    Issue,
    OutboxEvent,
    Project,
    PullRequest,
    PullRequestReview,
    Risk,
    WIPLimit,
)
from app.outbox.service import record_outbox_event

logger = logging.getLogger("app.blockers.service")

DEFAULT_PR_STALE_THRESHOLD_HOURS = 48
INCIDENT_SPIKE_WINDOW_MINUTES = 60
INCIDENT_SPIKE_THRESHOLD = 3
RISK_DETECTED_EVENT_TYPE = "risk.detected"


class RiskType(str, Enum):
    STALE_PR = "STALE_PR"
    INCIDENT_SPIKE = "INCIDENT_SPIKE"
    POSSIBLE_SCOPE_CHANGE = "POSSIBLE_SCOPE_CHANGE"
    REPEATED_REVIEW_CYCLES = "REPEATED_REVIEW_CYCLES"
    WIP_CONGESTION = "WIP_CONGESTION"
    COMMUNICATION_BOTTLENECK = "COMMUNICATION_BOTTLENECK"


class RiskSeverity(str, Enum):
    HIGH = "HIGH"
    CRITICAL = "CRITICAL"


class RiskStatus(str, Enum):
    OPEN = "OPEN"
    ACKNOWLEDGED = "ACKNOWLEDGED"
    RESOLVED = "RESOLVED"


class RiskSubjectType(str, Enum):
    PULL_REQUEST = "pull_request"
    PROJECT = "project"
    REQUIREMENT_CHANGE = "requirement_change"
    STATUS = "status"
    DEVELOPER = "developer"
    COMMUNICATION_THREAD = "communication_thread"


ACTIVE_RISK_STATUSES: tuple[str, str] = (
    RiskStatus.OPEN.value,
    RiskStatus.ACKNOWLEDGED.value,
)
_ACTIVE_RISK_INDEX_WHERE = text("status IN ('OPEN', 'ACKNOWLEDGED')")


@dataclass
class StalePrDetectionStats:
    """Per-tenant telemetry for a single stale PR detection pass."""

    projects_evaluated: int = 0
    prs_evaluated: int = 0
    prs_flagged_stale: int = 0
    risks_created: int = 0
    outbox_events_staged: int = 0
    duplicates_suppressed: int = 0
    prs_reset: int = 0
    risks_resolved: int = 0


@dataclass
class IncidentSpikeDetectionStats:
    """Per-tenant telemetry for a single 3-incident / 60m spike detection pass."""

    projects_evaluated: int = 0
    spikes_detected: int = 0
    risks_created: int = 0
    outbox_events_staged: int = 0
    duplicates_suppressed: int = 0
    cooldown_held: int = 0
    risks_resolved: int = 0


@dataclass
class TenantBlockerSweepResult:
    """Combined per-tenant blocker detection summary."""

    tenant_id: uuid.UUID
    stale_pr: StalePrDetectionStats = field(default_factory=StalePrDetectionStats)
    incident_spike: IncidentSpikeDetectionStats = field(default_factory=IncidentSpikeDetectionStats)
    review_cycles: EarlyRiskDetectionStats = field(
        default_factory=lambda: EarlyRiskDetectionStats()
    )
    wip_congestion: EarlyRiskDetectionStats = field(
        default_factory=lambda: EarlyRiskDetectionStats()
    )
    communication: EarlyRiskDetectionStats = field(
        default_factory=lambda: EarlyRiskDetectionStats()
    )

    def _early(self) -> list[EarlyRiskDetectionStats]:
        return [self.review_cycles, self.wip_congestion, self.communication]

    @property
    def total_risks_created(self) -> int:
        return (
            self.stale_pr.risks_created
            + self.incident_spike.risks_created
            + sum(s.risks_created for s in self._early())
        )

    @property
    def total_outbox_events_staged(self) -> int:
        return (
            self.stale_pr.outbox_events_staged
            + self.incident_spike.outbox_events_staged
            + sum(s.outbox_events_staged for s in self._early())
        )

    @property
    def total_duplicates_suppressed(self) -> int:
        return (
            self.stale_pr.duplicates_suppressed
            + self.incident_spike.duplicates_suppressed
            + sum(s.duplicates_suppressed for s in self._early())
        )

    @property
    def total_risks_resolved(self) -> int:
        return (
            self.stale_pr.risks_resolved
            + self.incident_spike.risks_resolved
            + sum(s.risks_resolved for s in self._early())
        )


def _ensure_utc(dt: datetime) -> datetime:
    """Normalize naive or offset-aware datetime to timezone-aware UTC."""
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def is_pr_open(pr: PullRequest) -> bool:
    """Return True iff the PR is actively open (case-insensitive) and not closed/merged."""
    return (
        (pr.state or "").strip().lower() == "open" and pr.merged_at is None and pr.closed_at is None
    )


def compute_pr_last_activity_at(
    pr: PullRequest,
    *,
    latest_commit_at: Optional[datetime] = None,
    latest_review_at: Optional[datetime] = None,
) -> datetime:
    """Compute the latest engineering activity timestamp for a pull request in UTC."""
    candidates: list[datetime] = []
    for ts in (
        pr.created_in_git_at,
        pr.updated_at,
        pr.first_review_at,
        latest_commit_at,
        latest_review_at,
    ):
        if ts is not None:
            candidates.append(_ensure_utc(ts))
    if not candidates:
        return datetime.now(timezone.utc)
    return max(candidates)


def is_pr_stale_at(
    last_activity_at: datetime,
    *,
    threshold_hours: int,
    now: datetime,
) -> bool:
    """Return True strictly when idle duration exceeds `threshold_hours` (> boundary)."""
    safe_threshold = max(1, int(threshold_hours))
    idle_delta = _ensure_utc(now) - _ensure_utc(last_activity_at)
    return idle_delta > timedelta(hours=safe_threshold)


def should_reset_incident_spike_risk(
    *,
    incident_count: int,
    risk_created_at: datetime,
    now: datetime,
    window_minutes: int = INCIDENT_SPIKE_WINDOW_MINUTES,
    threshold_count: int = INCIDENT_SPIKE_THRESHOLD,
) -> bool:
    """
    Anti-flapping reset predicate for an active INCIDENT_SPIKE Risk:
    Resolve iff:
      - incident_count == 0 (full rolling window quiet), OR
      - incident_count < threshold_count AND (now - risk.created_at) >= window_minutes.
    """
    if incident_count >= threshold_count:
        return False
    if incident_count <= 0:
        return True
    age = _ensure_utc(now) - _ensure_utc(risk_created_at)
    return age >= timedelta(minutes=max(1, int(window_minutes)))


async def upsert_blocker_risk_with_outbox(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    risk_type: RiskType | str,
    severity: RiskSeverity | str,
    subject_type: RiskSubjectType | str,
    subject_id: str | uuid.UUID,
    outbox_payload: dict[str, Any],
    detected_at: Optional[datetime] = None,
    risk_id: Optional[uuid.UUID] = None,
) -> tuple[Optional[uuid.UUID], Optional[OutboxEvent], bool]:
    """
    Atomically inserts a new active `Risk` row guarded by `uq_risks_active_condition`
    (`ON CONFLICT ... WHERE status IN ('OPEN', 'ACKNOWLEDGED') DO NOTHING RETURNING id`)
    and stages a canonical `OutboxEvent(event_type="risk.detected")` in the SAME
    database transaction ONLY when a new `Risk` row was actually inserted.

    CRITICAL INVARIANT: Does NOT commit the transaction. The caller owns the
    `get_tenant_db_context(tenant_id)` transaction boundary so any exception rolls
    back both the `Risk` row and the `OutboxEvent` atomically.
    """
    now = _ensure_utc(detected_at or datetime.now(timezone.utc))
    candidate_id = risk_id or uuid.uuid4()
    r_type = risk_type.value if isinstance(risk_type, RiskType) else str(risk_type)
    r_severity = severity.value if isinstance(severity, RiskSeverity) else str(severity)
    r_subject_type = (
        subject_type.value if isinstance(subject_type, RiskSubjectType) else str(subject_type)
    )
    r_subject_id = str(subject_id)

    stmt = (
        pg_insert(Risk)
        .values(
            id=candidate_id,
            tenant_id=tenant_id,
            project_id=project_id,
            type=r_type,
            severity=r_severity,
            status=RiskStatus.OPEN.value,
            subject_type=r_subject_type,
            subject_id=r_subject_id,
            created_at=now,
        )
        .on_conflict_do_nothing(
            index_elements=[
                "tenant_id",
                "project_id",
                "type",
                "subject_type",
                "subject_id",
            ],
            index_where=_ACTIVE_RISK_INDEX_WHERE,
        )
        .returning(Risk.id)
    )
    inserted_id = (await db.execute(stmt)).scalar_one_or_none()
    if inserted_id is None:
        return None, None, False

    canonical_data: dict[str, Any] = {
        "risk_id": str(inserted_id),
        "risk_type": r_type,
        "severity": r_severity,
        "status": RiskStatus.OPEN.value,
        "subject_type": r_subject_type,
        "subject_id": r_subject_id,
        "project_id": str(project_id),
        "detected_at": now.isoformat(),
        **outbox_payload,
    }
    outbox_event = record_outbox_event(
        db,
        tenant_id=tenant_id,
        project_id=project_id,
        event_type=RISK_DETECTED_EVENT_TYPE,
        aggregate_type="risk",
        aggregate_id=inserted_id,
        payload=canonical_data,
        occurred_at=now,
    )
    await db.flush()
    return inserted_id, outbox_event, True


async def resolve_active_blocker_risks(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    risk_type: RiskType | str,
    subject_type: RiskSubjectType | str,
    subject_id: str | uuid.UUID,
) -> int:
    """Transitions any active (`OPEN` / `ACKNOWLEDGED`) matching Risks to `RESOLVED`."""
    r_type = risk_type.value if isinstance(risk_type, RiskType) else str(risk_type)
    r_subject_type = (
        subject_type.value if isinstance(subject_type, RiskSubjectType) else str(subject_type)
    )
    stmt = (
        update(Risk)
        .where(
            Risk.tenant_id == tenant_id,
            Risk.project_id == project_id,
            Risk.type == r_type,
            Risk.subject_type == r_subject_type,
            Risk.subject_id == str(subject_id),
            Risk.status.in_(ACTIVE_RISK_STATUSES),
        )
        .values(status=RiskStatus.RESOLVED.value)
    )
    res = await db.execute(stmt)
    return int(res.rowcount or 0)


async def reset_pr_staleness_on_activity(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    pr: PullRequest,
    activity_at: Optional[datetime] = None,
    advance_updated_at: bool = True,
) -> tuple[bool, int]:
    """
    Cleanly resets `PullRequest.is_stale = False` on new commit/review/lifecycle
    activity and transitions any active `STALE_PR` Risk for the PR to `RESOLVED`.

    Returns `(was_stale, resolved_risks_count)`.
    """
    was_stale = bool(pr.is_stale)
    update_values: dict[str, Any] = {"is_stale": False}
    should_update_pr = was_stale

    if advance_updated_at and activity_at is not None:
        act_utc = _ensure_utc(activity_at)
        existing_updated = _ensure_utc(pr.updated_at) if pr.updated_at is not None else None
        if existing_updated is None or act_utc > existing_updated:
            update_values["updated_at"] = act_utc
            pr.updated_at = act_utc
            should_update_pr = True
        else:
            update_values["updated_at"] = PullRequest.updated_at
    else:
        update_values["updated_at"] = PullRequest.updated_at

    if should_update_pr:
        await db.execute(
            update(PullRequest)
            .where(
                PullRequest.id == pr.id,
                PullRequest.tenant_id == tenant_id,
            )
            .values(**update_values)
        )
        pr.is_stale = False

    resolved_count = await resolve_active_blocker_risks(
        db,
        tenant_id=tenant_id,
        project_id=pr.project_id,
        risk_type=RiskType.STALE_PR,
        subject_type=RiskSubjectType.PULL_REQUEST,
        subject_id=pr.id,
    )
    return was_stale, resolved_count


async def _load_active_projects(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
) -> dict[uuid.UUID, Project]:
    stmt = select(Project).where(
        Project.tenant_id == tenant_id,
        Project.is_active.is_(True),
        Project.deleted_at.is_(None),
    )
    projects = (await db.execute(stmt)).scalars().all()
    return {project.id: project for project in projects}


async def detect_stale_prs_in_session(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    now: Optional[datetime] = None,
    active_projects: Optional[dict[uuid.UUID, Project]] = None,
) -> StalePrDetectionStats:
    """
    Evaluates all open PRs in active tenant projects against `Project.pr_stale_threshold_hours`.

    - Flags PRs idle `> threshold_hours` (`is_stale = True`, preserving `updated_at`) and
      atomically upserts `Risk(STALE_PR, HIGH, OPEN)` + `OutboxEvent(risk.detected)`.
    - Self-heals/resets any PR whose latest activity is now within threshold or whose state
      is no longer open (`is_stale = False`, active `STALE_PR` Risk -> `RESOLVED`).
    """
    ref_now = _ensure_utc(now or datetime.now(timezone.utc))
    stats = StalePrDetectionStats()

    projects_by_id = (
        active_projects
        if active_projects is not None
        else await _load_active_projects(db, tenant_id=tenant_id)
    )
    if not projects_by_id:
        return stats

    project_ids = list(projects_by_id.keys())
    stats.projects_evaluated = len(project_ids)

    # 1. Load open PRs across active projects (case-insensitive state check)
    open_prs_stmt = select(PullRequest).where(
        PullRequest.tenant_id == tenant_id,
        PullRequest.project_id.in_(project_ids),
        func.lower(PullRequest.state) == "open",
        PullRequest.merged_at.is_(None),
        PullRequest.closed_at.is_(None),
    )
    open_prs = list((await db.execute(open_prs_stmt)).scalars().all())
    stats.prs_evaluated = len(open_prs)

    latest_commits_by_pr: dict[uuid.UUID, datetime] = {}
    latest_reviews_by_pr: dict[uuid.UUID, datetime] = {}

    if open_prs:
        pr_ids = [pr.id for pr in open_prs]

        commit_rows = (
            await db.execute(
                select(
                    Commit.pull_request_id,
                    func.max(func.greatest(Commit.committed_at, Commit.authored_at)),
                )
                .where(
                    Commit.tenant_id == tenant_id,
                    Commit.pull_request_id.in_(pr_ids),
                )
                .group_by(Commit.pull_request_id)
            )
        ).all()
        for pr_id, max_ts in commit_rows:
            if pr_id is not None and max_ts is not None:
                latest_commits_by_pr[pr_id] = _ensure_utc(max_ts)

        review_rows = (
            await db.execute(
                select(
                    PullRequestReview.pull_request_id,
                    func.max(PullRequestReview.submitted_at),
                )
                .where(
                    PullRequestReview.tenant_id == tenant_id,
                    PullRequestReview.pull_request_id.in_(pr_ids),
                )
                .group_by(PullRequestReview.pull_request_id)
            )
        ).all()
        for pr_id, max_ts in review_rows:
            if pr_id is not None and max_ts is not None:
                latest_reviews_by_pr[pr_id] = _ensure_utc(max_ts)

    currently_stale_pr_ids: set[str] = set()

    for pr in open_prs:
        project = projects_by_id[pr.project_id]
        threshold_hours = max(
            1, int(project.pr_stale_threshold_hours or DEFAULT_PR_STALE_THRESHOLD_HOURS)
        )
        last_activity_at = compute_pr_last_activity_at(
            pr,
            latest_commit_at=latest_commits_by_pr.get(pr.id),
            latest_review_at=latest_reviews_by_pr.get(pr.id),
        )

        if is_pr_stale_at(last_activity_at, threshold_hours=threshold_hours, now=ref_now):
            currently_stale_pr_ids.add(str(pr.id))
            if not pr.is_stale:
                # Explicitly preserve updated_at so ORM onupdate does not bump activity time.
                await db.execute(
                    update(PullRequest)
                    .where(
                        PullRequest.id == pr.id,
                        PullRequest.tenant_id == tenant_id,
                    )
                    .values(is_stale=True, updated_at=PullRequest.updated_at)
                )
                stats.prs_flagged_stale += 1

            idle_hours = round((ref_now - last_activity_at).total_seconds() / 3600.0, 2)
            _, _, created = await upsert_blocker_risk_with_outbox(
                db,
                tenant_id=tenant_id,
                project_id=pr.project_id,
                risk_type=RiskType.STALE_PR,
                severity=RiskSeverity.HIGH,
                subject_type=RiskSubjectType.PULL_REQUEST,
                subject_id=pr.id,
                detected_at=ref_now,
                outbox_payload={
                    "pull_request_id": str(pr.id),
                    "repository_id": str(pr.repository_id),
                    "external_pr_number": pr.external_pr_number,
                    "pr_title": pr.title,
                    "author_pseudonym_id": pr.author_pseudonym_id,
                    "threshold_hours": threshold_hours,
                    "idle_hours": idle_hours,
                    "last_activity_at": last_activity_at.isoformat(),
                },
            )
            if created:
                stats.risks_created += 1
                stats.outbox_events_staged += 1
            else:
                stats.duplicates_suppressed += 1
        elif pr.is_stale:
            # Self-healing reset: PR gained recent commit/review activity since being flagged.
            await db.execute(
                update(PullRequest)
                .where(
                    PullRequest.id == pr.id,
                    PullRequest.tenant_id == tenant_id,
                )
                .values(is_stale=False, updated_at=PullRequest.updated_at)
            )
            stats.prs_reset += 1
            stats.risks_resolved += await resolve_active_blocker_risks(
                db,
                tenant_id=tenant_id,
                project_id=pr.project_id,
                risk_type=RiskType.STALE_PR,
                subject_type=RiskSubjectType.PULL_REQUEST,
                subject_id=pr.id,
            )

    # 2. Terminal PR cleanup: ensure closed/merged PRs never remain marked is_stale=True
    terminal_reset_res = await db.execute(
        update(PullRequest)
        .where(
            PullRequest.tenant_id == tenant_id,
            PullRequest.project_id.in_(project_ids),
            PullRequest.is_stale.is_(True),
            or_(
                func.lower(PullRequest.state) != "open",
                PullRequest.merged_at.is_not(None),
                PullRequest.closed_at.is_not(None),
            ),
        )
        .values(is_stale=False, updated_at=PullRequest.updated_at)
    )
    stats.prs_reset += int(terminal_reset_res.rowcount or 0)

    # 3. Resolve any active STALE_PR risks whose PR is no longer open+stale
    active_stale_risks_stmt = select(Risk).where(
        Risk.tenant_id == tenant_id,
        Risk.project_id.in_(project_ids),
        Risk.type == RiskType.STALE_PR.value,
        Risk.subject_type == RiskSubjectType.PULL_REQUEST.value,
        Risk.status.in_(ACTIVE_RISK_STATUSES),
    )
    active_stale_risks = list((await db.execute(active_stale_risks_stmt)).scalars().all())
    orphaned_risk_ids = [
        risk.id for risk in active_stale_risks if risk.subject_id not in currently_stale_pr_ids
    ]
    if orphaned_risk_ids:
        resolve_res = await db.execute(
            update(Risk)
            .where(
                Risk.tenant_id == tenant_id,
                Risk.id.in_(orphaned_risk_ids),
            )
            .values(status=RiskStatus.RESOLVED.value)
        )
        stats.risks_resolved += int(resolve_res.rowcount or 0)

    return stats


async def detect_incident_spikes_in_session(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    now: Optional[datetime] = None,
    window_minutes: int = INCIDENT_SPIKE_WINDOW_MINUTES,
    threshold_count: int = INCIDENT_SPIKE_THRESHOLD,
    active_projects: Optional[dict[uuid.UUID, Project]] = None,
) -> IncidentSpikeDetectionStats:
    """
    Detects active projects with `>= threshold_count` incidents in `[now - window_minutes, now]`.

    - Atomically upserts `Risk(INCIDENT_SPIKE, CRITICAL, OPEN)` + `OutboxEvent(risk.detected)`
      with duplicate suppression across repeated runs.
    - Auto-resolves active `INCIDENT_SPIKE` risks using anti-flapping hysteresis:
      `count == 0` OR (`count < threshold_count` AND `now - risk.created_at >= window_minutes`).
    """
    ref_now = _ensure_utc(now or datetime.now(timezone.utc))
    safe_window = max(1, int(window_minutes))
    safe_threshold = max(1, int(threshold_count))
    window_start = ref_now - timedelta(minutes=safe_window)

    stats = IncidentSpikeDetectionStats()

    projects_by_id = (
        active_projects
        if active_projects is not None
        else await _load_active_projects(db, tenant_id=tenant_id)
    )
    if not projects_by_id:
        return stats

    project_ids = list(projects_by_id.keys())
    stats.projects_evaluated = len(project_ids)

    # 1. Fetch all incidents starting inside the rolling [window_start, ref_now] window
    inc_stmt = (
        select(Incident.id, Incident.project_id, Incident.started_at)
        .where(
            Incident.tenant_id == tenant_id,
            Incident.project_id.in_(project_ids),
            Incident.started_at >= window_start,
            Incident.started_at <= ref_now,
        )
        .order_by(Incident.started_at.asc(), Incident.id.asc())
    )
    inc_rows = (await db.execute(inc_stmt)).all()

    incidents_by_project: dict[uuid.UUID, list[uuid.UUID]] = {}
    for inc_id, proj_id, _started_at in inc_rows:
        incidents_by_project.setdefault(proj_id, []).append(inc_id)

    # 2. Fetch existing active INCIDENT_SPIKE risks for active projects
    active_risks_stmt = select(Risk).where(
        Risk.tenant_id == tenant_id,
        Risk.project_id.in_(project_ids),
        Risk.type == RiskType.INCIDENT_SPIKE.value,
        Risk.subject_type == RiskSubjectType.PROJECT.value,
        Risk.status.in_(ACTIVE_RISK_STATUSES),
    )
    active_risks = list((await db.execute(active_risks_stmt)).scalars().all())
    active_risks_by_project: dict[uuid.UUID, list[Risk]] = {}
    for risk in active_risks:
        active_risks_by_project.setdefault(risk.project_id, []).append(risk)

    # 3. Evaluate each active project
    risk_ids_to_resolve: list[uuid.UUID] = []
    for project_id in project_ids:
        inc_ids = incidents_by_project.get(project_id, [])
        inc_count = len(inc_ids)

        if inc_count >= safe_threshold:
            stats.spikes_detected += 1
            _, _, created = await upsert_blocker_risk_with_outbox(
                db,
                tenant_id=tenant_id,
                project_id=project_id,
                risk_type=RiskType.INCIDENT_SPIKE,
                severity=RiskSeverity.CRITICAL,
                subject_type=RiskSubjectType.PROJECT,
                subject_id=project_id,
                detected_at=ref_now,
                outbox_payload={
                    "incident_count": inc_count,
                    "threshold_count": safe_threshold,
                    "window_minutes": safe_window,
                    "window_start": window_start.isoformat(),
                    "window_end": ref_now.isoformat(),
                    "incident_ids": [str(i) for i in inc_ids],
                },
            )
            if created:
                stats.risks_created += 1
                stats.outbox_events_staged += 1
            else:
                stats.duplicates_suppressed += 1
        else:
            for existing_risk in active_risks_by_project.get(project_id, ()):
                if should_reset_incident_spike_risk(
                    incident_count=inc_count,
                    risk_created_at=existing_risk.created_at,
                    now=ref_now,
                    window_minutes=safe_window,
                    threshold_count=safe_threshold,
                ):
                    risk_ids_to_resolve.append(existing_risk.id)
                else:
                    stats.cooldown_held += 1

    if risk_ids_to_resolve:
        resolve_res = await db.execute(
            update(Risk)
            .where(
                Risk.tenant_id == tenant_id,
                Risk.id.in_(risk_ids_to_resolve),
            )
            .values(status=RiskStatus.RESOLVED.value)
        )
        stats.risks_resolved += int(resolve_res.rowcount or 0)

    return stats


async def detect_tenant_blockers_in_session(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    now: Optional[datetime] = None,
    window_minutes: int = INCIDENT_SPIKE_WINDOW_MINUTES,
    threshold_count: int = INCIDENT_SPIKE_THRESHOLD,
) -> TenantBlockerSweepResult:
    """
    Runs both Stale PR and Incident Spike detectors inside a single tenant-RLS
    database session/transaction boundary.
    """
    ref_now = _ensure_utc(now or datetime.now(timezone.utc))
    active_projects = await _load_active_projects(db, tenant_id=tenant_id)

    stale_stats = await detect_stale_prs_in_session(
        db,
        tenant_id=tenant_id,
        now=ref_now,
        active_projects=active_projects,
    )
    spike_stats = await detect_incident_spikes_in_session(
        db,
        tenant_id=tenant_id,
        now=ref_now,
        window_minutes=window_minutes,
        threshold_count=threshold_count,
        active_projects=active_projects,
    )
    review_stats = await detect_repeated_review_cycles_in_session(
        db, tenant_id=tenant_id, now=ref_now, active_projects=active_projects
    )
    wip_stats = await detect_wip_congestion_in_session(
        db, tenant_id=tenant_id, now=ref_now, active_projects=active_projects
    )
    comm_stats = await detect_communication_bottlenecks_in_session(
        db, tenant_id=tenant_id, now=ref_now, active_projects=active_projects
    )
    return TenantBlockerSweepResult(
        tenant_id=tenant_id,
        stale_pr=stale_stats,
        incident_spike=spike_stats,
        review_cycles=review_stats,
        wip_congestion=wip_stats,
        communication=comm_stats,
    )


# ==============================================================================
# TASK-401-6 / SRS §3.2.4: Early-risk detectors
# (Repeated Review Cycles, WIP Congestion, Communication Bottlenecks)
# ==============================================================================

DEFAULT_REVIEW_CYCLES_THRESHOLD = 3
DEFAULT_COMMUNICATION_SLA_MINUTES = 120
# Issue statuses that do not count as "work in progress" for the per-developer limit.
WIP_INACTIVE_STATUSES: frozenset[str] = frozenset(
    {"backlog", "to do", "todo", "open", "new", "done", "closed", "resolved", "cancelled"}
)


@dataclass
class EarlyRiskDetectionStats:
    """Per-tenant telemetry for one early-risk detector pass."""

    projects_evaluated: int = 0
    items_evaluated: int = 0
    conditions_detected: int = 0
    risks_created: int = 0
    outbox_events_staged: int = 0
    duplicates_suppressed: int = 0
    risks_resolved: int = 0


@dataclass
class DesiredRisk:
    """One risk condition that currently holds true."""

    project_id: uuid.UUID
    subject_id: str
    severity: RiskSeverity
    payload: dict[str, Any]


def _setting_int(name: str, default: int) -> int:
    try:
        from app.config import settings

        return max(1, int(getattr(settings, name, default)))
    except Exception:  # pragma: no cover - settings must never break the sweep
        return default


async def _reconcile_risks(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    risk_type: RiskType,
    subject_type: RiskSubjectType,
    project_ids: list[uuid.UUID],
    desired: list[DesiredRisk],
    now: datetime,
    stats: EarlyRiskDetectionStats,
) -> None:
    """
    Makes the active Risk rows of (risk_type, subject_type) match `desired`:
    missing ones are created (Risk + OutboxEvent in the caller's transaction, deduplicated
    by uq_risks_active_condition) and active ones whose condition no longer holds
    are moved to RESOLVED. Does not commit.
    """
    if not project_ids:
        return

    wanted_keys: set[tuple[uuid.UUID, str]] = set()
    for item in desired:
        wanted_keys.add((item.project_id, item.subject_id))
        risk_id, _event, created = await upsert_blocker_risk_with_outbox(
            db,
            tenant_id=tenant_id,
            project_id=item.project_id,
            risk_type=risk_type,
            severity=item.severity,
            subject_type=subject_type,
            subject_id=item.subject_id,
            outbox_payload=item.payload,
            detected_at=now,
        )
        if created:
            stats.risks_created += 1
            stats.outbox_events_staged += 1
        else:
            stats.duplicates_suppressed += 1
    stats.conditions_detected += len(desired)

    active_stmt = select(Risk).where(
        Risk.tenant_id == tenant_id,
        Risk.project_id.in_(project_ids),
        Risk.type == risk_type.value,
        Risk.subject_type == subject_type.value,
        Risk.status.in_(ACTIVE_RISK_STATUSES),
    )
    active_risks = (await db.execute(active_stmt)).scalars().all()
    orphan_ids = [
        risk.id for risk in active_risks if (risk.project_id, risk.subject_id) not in wanted_keys
    ]
    if orphan_ids:
        res = await db.execute(
            update(Risk)
            .where(
                Risk.tenant_id == tenant_id,
                Risk.id.in_(orphan_ids),
                Risk.status.in_(ACTIVE_RISK_STATUSES),
            )
            .values(status=RiskStatus.RESOLVED.value)
        )
        stats.risks_resolved += int(res.rowcount or 0)


def evaluate_review_cycles(
    prs: list[PullRequest],
    *,
    threshold: int,
) -> list[PullRequest]:
    """Open PRs whose review round-trips reached the threshold."""
    flagged: list[PullRequest] = []
    for pr in prs:
        if is_pr_open(pr) and int(pr.review_cycles_count or 0) >= threshold:
            flagged.append(pr)
    return flagged


def evaluate_status_wip(
    counts_by_status: dict[tuple[uuid.UUID, str], int],
    limits: list[tuple[uuid.UUID, str, int]],
) -> list[tuple[uuid.UUID, str, int, int]]:
    """Returns (project_id, status_key, current, limit) for every status above its WIP limit."""
    over: list[tuple[uuid.UUID, str, int, int]] = []
    for project_id, status_name, max_items in limits:
        key = status_name.strip().lower()
        current = counts_by_status.get((project_id, key), 0)
        if current > int(max_items):
            over.append((project_id, key, current, int(max_items)))
    return over


def evaluate_developer_wip(
    counts_by_developer: dict[tuple[uuid.UUID, str], int],
    limits_by_project: dict[uuid.UUID, int],
) -> list[tuple[uuid.UUID, str, int, int]]:
    """Returns (project_id, developer, current, limit) for every developer above the project limit."""
    over: list[tuple[uuid.UUID, str, int, int]] = []
    for (project_id, developer), current in counts_by_developer.items():
        limit = limits_by_project.get(project_id)
        if limit is not None and current > limit:
            over.append((project_id, developer, current, limit))
    return over


def communication_wait_minutes(asked_at: datetime, now: datetime) -> int:
    return int((_ensure_utc(now) - _ensure_utc(asked_at)).total_seconds() // 60)


async def detect_repeated_review_cycles_in_session(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    now: Optional[datetime] = None,
    threshold: Optional[int] = None,
    active_projects: Optional[dict[uuid.UUID, Project]] = None,
) -> EarlyRiskDetectionStats:
    """REPEATED_REVIEW_CYCLES: open PR with review_cycles_count >= threshold (default 3)."""
    ref_now = _ensure_utc(now or datetime.now(timezone.utc))
    limit = threshold or _setting_int(
        "BLOCKER_REVIEW_CYCLES_THRESHOLD", DEFAULT_REVIEW_CYCLES_THRESHOLD
    )
    projects = (
        active_projects
        if active_projects is not None
        else await _load_active_projects(db, tenant_id=tenant_id)
    )
    stats = EarlyRiskDetectionStats(projects_evaluated=len(projects))
    project_ids = list(projects.keys())
    if not project_ids:
        return stats

    prs = (
        (
            await db.execute(
                select(PullRequest).where(
                    PullRequest.tenant_id == tenant_id,
                    PullRequest.project_id.in_(project_ids),
                    PullRequest.review_cycles_count >= limit,
                )
            )
        )
        .scalars()
        .all()
    )
    stats.items_evaluated = len(prs)
    desired = [
        DesiredRisk(
            project_id=pr.project_id,
            subject_id=str(pr.id),
            severity=RiskSeverity.HIGH,
            payload={
                "pull_request_id": str(pr.id),
                "external_pr_number": pr.external_pr_number,
                "review_cycles_count": int(pr.review_cycles_count or 0),
                "threshold": limit,
            },
        )
        for pr in evaluate_review_cycles(list(prs), threshold=limit)
    ]
    await _reconcile_risks(
        db,
        tenant_id=tenant_id,
        risk_type=RiskType.REPEATED_REVIEW_CYCLES,
        subject_type=RiskSubjectType.PULL_REQUEST,
        project_ids=project_ids,
        desired=desired,
        now=ref_now,
        stats=stats,
    )
    return stats


async def detect_wip_congestion_in_session(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    now: Optional[datetime] = None,
    active_projects: Optional[dict[uuid.UUID, Project]] = None,
) -> EarlyRiskDetectionStats:
    """
    WIP_CONGESTION: (a) unresolved issues in a status exceed WIPLimit.max_items for that status,
    (b) one developer has more active issues than Project.wip_limit_per_dev.
    """
    ref_now = _ensure_utc(now or datetime.now(timezone.utc))
    projects = (
        active_projects
        if active_projects is not None
        else await _load_active_projects(db, tenant_id=tenant_id)
    )
    stats = EarlyRiskDetectionStats(projects_evaluated=len(projects))
    project_ids = list(projects.keys())
    if not project_ids:
        return stats

    # (a) per-status limits
    limit_rows = (
        (
            await db.execute(
                select(WIPLimit).where(
                    WIPLimit.tenant_id == tenant_id,
                    WIPLimit.project_id.in_(project_ids),
                )
            )
        )
        .scalars()
        .all()
    )
    status_counts: dict[tuple[uuid.UUID, str], int] = {}
    count_rows = (
        await db.execute(
            select(Issue.project_id, func.lower(Issue.status), func.count(Issue.id))
            .where(
                Issue.tenant_id == tenant_id,
                Issue.project_id.in_(project_ids),
                Issue.resolved_at.is_(None),
            )
            .group_by(Issue.project_id, func.lower(Issue.status))
        )
    ).all()
    for project_id, status_key, cnt in count_rows:
        status_counts[(project_id, (status_key or "").strip())] = int(cnt)

    status_over = evaluate_status_wip(
        status_counts,
        [(row.project_id, row.status, row.max_items) for row in limit_rows],
    )
    status_desired = [
        DesiredRisk(
            project_id=project_id,
            subject_id=status_key[:64],
            severity=RiskSeverity.HIGH,
            payload={"scope": "status", "status": status_key, "current": current, "limit": limit},
        )
        for project_id, status_key, current, limit in status_over
    ]
    stats.items_evaluated += len(limit_rows)
    await _reconcile_risks(
        db,
        tenant_id=tenant_id,
        risk_type=RiskType.WIP_CONGESTION,
        subject_type=RiskSubjectType.STATUS,
        project_ids=project_ids,
        desired=status_desired,
        now=ref_now,
        stats=stats,
    )

    # (b) per-developer limits
    dev_counts: dict[tuple[uuid.UUID, str], int] = {}
    dev_rows = (
        await db.execute(
            select(Issue.project_id, Issue.assignee_pseudonym_id, func.count(Issue.id))
            .where(
                Issue.tenant_id == tenant_id,
                Issue.project_id.in_(project_ids),
                Issue.resolved_at.is_(None),
                Issue.assignee_pseudonym_id.is_not(None),
                func.lower(Issue.status).not_in(sorted(WIP_INACTIVE_STATUSES)),
                func.lower(Issue.issue_type) != "epic",
            )
            .group_by(Issue.project_id, Issue.assignee_pseudonym_id)
        )
    ).all()
    for project_id, developer, cnt in dev_rows:
        dev_counts[(project_id, developer)] = int(cnt)

    per_dev_limits = {
        pid: int(project.wip_limit_per_dev)
        for pid, project in projects.items()
        if project.wip_limit_per_dev is not None
    }
    dev_over = evaluate_developer_wip(dev_counts, per_dev_limits)
    dev_desired = [
        DesiredRisk(
            project_id=project_id,
            subject_id=developer,
            severity=RiskSeverity.HIGH,
            payload={
                "scope": "developer",
                "developer_pseudonym_id": developer,
                "current": current,
                "limit": limit,
            },
        )
        for project_id, developer, current, limit in dev_over
    ]
    stats.items_evaluated += len(dev_counts)
    await _reconcile_risks(
        db,
        tenant_id=tenant_id,
        risk_type=RiskType.WIP_CONGESTION,
        subject_type=RiskSubjectType.DEVELOPER,
        project_ids=project_ids,
        desired=dev_desired,
        now=ref_now,
        stats=stats,
    )
    return stats


async def detect_communication_bottlenecks_in_session(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    now: Optional[datetime] = None,
    sla_minutes: Optional[int] = None,
    active_projects: Optional[dict[uuid.UUID, Project]] = None,
) -> EarlyRiskDetectionStats:
    """COMMUNICATION_BOTTLENECK: blocker thread without response for longer than the SLA."""
    ref_now = _ensure_utc(now or datetime.now(timezone.utc))
    sla = sla_minutes or _setting_int(
        "BLOCKER_COMMUNICATION_SLA_MINUTES", DEFAULT_COMMUNICATION_SLA_MINUTES
    )
    projects = (
        active_projects
        if active_projects is not None
        else await _load_active_projects(db, tenant_id=tenant_id)
    )
    stats = EarlyRiskDetectionStats(projects_evaluated=len(projects))
    project_ids = list(projects.keys())
    if not project_ids:
        return stats

    events = (
        (
            await db.execute(
                select(CommunicationEvent).where(
                    CommunicationEvent.tenant_id == tenant_id,
                    CommunicationEvent.project_id.in_(project_ids),
                    CommunicationEvent.is_resolved.is_(False),
                    CommunicationEvent.first_response_at.is_(None),
                    CommunicationEvent.asked_at <= ref_now - timedelta(minutes=sla),
                )
            )
        )
        .scalars()
        .all()
    )
    stats.items_evaluated = len(events)
    desired: list[DesiredRisk] = []
    for event in events:
        waited = communication_wait_minutes(event.asked_at, ref_now)
        desired.append(
            DesiredRisk(
                project_id=event.project_id,
                subject_id=str(event.id),
                severity=RiskSeverity.CRITICAL if waited >= sla * 3 else RiskSeverity.HIGH,
                payload={
                    "communication_event_id": str(event.id),
                    "channel_id": event.channel_id,
                    "thread_ts": event.thread_ts,
                    "waiting_minutes": waited,
                    "sla_minutes": sla,
                },
            )
        )
    await _reconcile_risks(
        db,
        tenant_id=tenant_id,
        risk_type=RiskType.COMMUNICATION_BOTTLENECK,
        subject_type=RiskSubjectType.COMMUNICATION_THREAD,
        project_ids=project_ids,
        desired=desired,
        now=ref_now,
        stats=stats,
    )
    return stats
