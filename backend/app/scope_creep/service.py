"""
TASK-416-1: persistence of Stage-2 scope verdicts, POSSIBLE_SCOPE_CHANGE risks and the
`/scope-alerts` read / review operations.

`assess_requirement_change` runs inside the Jira webhook transaction: the RequirementChange,
the Risk and the OutboxEvent are written together or not at all.
"""

from datetime import datetime, timezone
import difflib
import logging
import re
from typing import Any, Optional
from urllib.parse import quote, urlsplit
import uuid

from fastapi import HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, or_, select

from app.blockers.service import (
    RiskSeverity,
    RiskStatus,
    RiskSubjectType,
    RiskType,
    upsert_blocker_risk_with_outbox,
)
from app.db.models.models import (
    AcceptanceCriteriaVersion,
    Integration,
    Issue,
    Project,
    ProjectLink,
    RequirementChange,
    Risk,
    Sprint,
    Tenant,
    User,
)
from app.db.session import get_tenant_db_context
from app.scope_creep.lexical_diff import LexicalDiffResult
from app.scope_creep.verifier import (
    DEFAULT_TIMEOUT_SECONDS,
    ScopeVerdict,
    sanitize_reason,
    verify_scope_change,
)

logger = logging.getLogger("app.scope_creep.service")

REVIEW_CONFIRMED = "CONFIRMED"
REVIEW_DISMISSED = "DISMISSED"


def _timeout_seconds() -> float:
    try:
        from app.config import settings

        configured = float(
            getattr(settings, "SCOPE_VERIFIER_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS)
        )
    except Exception:  # pragma: no cover - settings must never break webhook ingestion
        return DEFAULT_TIMEOUT_SECONDS
    return configured if configured > 0 else DEFAULT_TIMEOUT_SECONDS


async def assess_requirement_change(
    db: Any,
    *,
    tenant_id: uuid.UUID,
    issue: Issue,
    change: RequirementChange,
    lexical: LexicalDiffResult,
    old_text: Any,
    new_text: Any,
    ai_client: Any = None,
    now: Optional[datetime] = None,
) -> ScopeVerdict:
    """Runs Stage 2, updates the RequirementChange row and raises a deduplicated risk + outbox."""
    tenant = await db.get(Tenant, tenant_id)
    mode = tenant.ai_processing_mode if tenant is not None else None
    verdict = await verify_scope_change(
        old_text=old_text,
        new_text=new_text,
        lexical=lexical,
        ai_processing_mode=mode,
        ai_client=ai_client,
        timeout_seconds=_timeout_seconds(),
    )
    if verdict.source in {"aborted", "not_triggered"}:
        change.scope_expansion = False
        change.ai_summary = verdict.reason
        await db.flush()
        return verdict

    change.scope_expansion = verdict.scope_expanded
    change.ai_summary = verdict.reason
    await db.flush()
    if not verdict.scope_expanded:
        return verdict

    risk_id, _event, created = await upsert_blocker_risk_with_outbox(
        db,
        tenant_id=tenant_id,
        project_id=issue.project_id,
        risk_type=RiskType.POSSIBLE_SCOPE_CHANGE,
        severity=RiskSeverity(verdict.severity),
        subject_type=RiskSubjectType.REQUIREMENT_CHANGE,
        subject_id=change.id,
        outbox_payload={
            "issue_key": sanitize_reason(str(issue.external_key or "")),
            "reason": verdict.reason,
            "requirement_change_id": str(change.id),
            "change_types": list(change.change_types or []),
            "verified_by": verdict.source,
        },
        detected_at=now,
    )
    if created and risk_id is not None:
        change.risk_id = risk_id
        await db.flush()
    return verdict


# ---------------------------------------------------------------------------
# /scope-alerts API
# ---------------------------------------------------------------------------


class ScopeAlertResponse(BaseModel):
    requirement_change_id: uuid.UUID
    risk_id: uuid.UUID
    issue_id: uuid.UUID
    issue_key: str
    issue_title: str = ""
    project_id: uuid.UUID
    project_name: str = ""
    sprint_id: Optional[uuid.UUID] = None
    sprint_name: Optional[str] = None
    sprint_state: Optional[str] = None
    changed_at: datetime
    severity: str
    status: str
    reason: Optional[str]
    change_types: list[str]
    verified_by: str
    detected_at: datetime
    reviewed_by: Optional[uuid.UUID] = None
    reviewed_at: Optional[datetime] = None
    from_version: Optional[int] = None
    to_version: int = 1
    constraint_changes: list[dict[str, Any]] = Field(default_factory=list)
    volume_change_ratio: Optional[float] = None
    diff_elapsed_ms: Optional[float] = None
    content_hash: Optional[str] = None
    ai_mode: Optional[str] = None
    has_risk: bool = True
    scope_expansion: bool = True
    jira_url: Optional[str] = None
    reviewer_name: Optional[str] = None
    reviewer_handle: Optional[str] = None


class ScopeAlertReviewRequest(BaseModel):
    decision: str  # CONFIRMED | DISMISSED


def _verified_by(reason: Optional[str]) -> str:
    text = reason or ""
    if not text:
        return "not_triggered"
    if text.startswith("Stage-1 lexical"):
        return "lexical_fallback"
    if text.startswith("Stage-2 not triggered"):
        return "not_triggered"
    if "acceptance criteria text" in text.lower():
        return "aborted"
    return "llm"


async def _version_info(
    session: Any, changes: list[RequirementChange]
) -> tuple[dict[uuid.UUID, tuple[Optional[int], int]], dict[uuid.UUID, Optional[str]]]:
    version_ids = {
        version_id
        for change in changes
        for version_id in (change.from_version_id, change.to_version_id)
        if version_id is not None
    }
    if not version_ids:
        return {}, {}
    versions = (
        (
            await session.execute(
                select(AcceptanceCriteriaVersion).where(
                    AcceptanceCriteriaVersion.tenant_id == changes[0].tenant_id,
                    AcceptanceCriteriaVersion.id.in_(version_ids),
                )
            )
        )
        .scalars()
        .all()
    )
    by_id = {version.id: version for version in versions}
    version_numbers = {
        change.id: (
            by_id[change.from_version_id].version if change.from_version_id in by_id else None,
            by_id[change.to_version_id].version if change.to_version_id in by_id else 1,
        )
        for change in changes
    }
    content_hashes = {
        change.id: (
            by_id[change.to_version_id].content_hash if change.to_version_id in by_id else None
        )
        for change in changes
    }
    return version_numbers, content_hashes


async def _version_numbers(
    session: Any, changes: list[RequirementChange]
) -> dict[uuid.UUID, tuple[Optional[int], int]]:
    version_numbers, _ = await _version_info(session, changes)
    return version_numbers


def _extract_safe_jira_base_url(integration: Integration) -> Optional[str]:
    from app.integrations.credentials import decrypt_integration_credentials

    jira_base = decrypt_integration_credentials(integration).get("base_url")
    if not isinstance(jira_base, str):
        return None
    normalized_base = jira_base.strip().rstrip("/")
    parsed = urlsplit(normalized_base)
    if (
        parsed.scheme in {"http", "https"}
        and parsed.netloc
        and parsed.username is None
        and parsed.password is None
    ):
        return normalized_base
    return None


async def _jira_base_urls_by_key(
    session: Any,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    jira_project_keys: set[str],
) -> dict[str, str]:
    if not jira_project_keys:
        return {}
    mappings = (
        await session.execute(
            select(ProjectLink, Integration)
            .join(Integration, Integration.id == ProjectLink.integration_id)
            .where(
                ProjectLink.tenant_id == tenant_id,
                ProjectLink.project_id == project_id,
                ProjectLink.link_type == "jira_project",
                ProjectLink.external_id.in_(jira_project_keys),
                Integration.tenant_id == tenant_id,
                Integration.provider == "jira",
                Integration.is_active.is_(True),
            )
        )
    ).all()
    base_urls: dict[str, str] = {}
    for link, integration in mappings:
        base_url = _extract_safe_jira_base_url(integration)
        if base_url and link.external_id not in base_urls:
            base_urls[link.external_id] = base_url
    return base_urls


def _to_response(
    change: RequirementChange,
    risk: Optional[Risk],
    issue_key: str,
    issue_title: str = "",
    project_name: str = "",
    sprint: Optional[Sprint] = None,
    from_version: Optional[int] = None,
    to_version: Optional[int] = None,
    content_hash: Optional[str] = None,
    ai_mode: Optional[str] = None,
    project_id: Optional[uuid.UUID] = None,
    jira_url: Optional[str] = None,
    reviewer_name: Optional[str] = None,
    reviewer_handle: Optional[str] = None,
) -> ScopeAlertResponse:
    return ScopeAlertResponse(
        requirement_change_id=change.id,
        risk_id=risk.id if risk else change.id,
        issue_id=change.issue_id,
        issue_key=issue_key,
        issue_title=issue_title or issue_key,
        project_id=risk.project_id if risk else project_id,
        project_name=project_name,
        sprint_id=sprint.id if sprint else None,
        sprint_name=sprint.name if sprint else None,
        sprint_state=sprint.state if sprint else None,
        changed_at=change.changed_at,
        severity=risk.severity if risk else "NONE",
        status=risk.status if risk else "NO_RISK",
        reason=change.ai_summary,
        change_types=list(change.change_types or []),
        verified_by=_verified_by(change.ai_summary),
        detected_at=risk.created_at if risk else change.changed_at,
        reviewed_by=change.reviewed_by,
        reviewed_at=change.reviewed_at,
        from_version=from_version,
        to_version=to_version or 1,
        constraint_changes=list(change.constraint_changes or []),
        volume_change_ratio=float(change.volume_change_ratio)
        if change.volume_change_ratio is not None
        else None,
        diff_elapsed_ms=float(change.diff_elapsed_ms)
        if change.diff_elapsed_ms is not None
        else None,
        content_hash=content_hash,
        ai_mode=ai_mode,
        has_risk=risk is not None,
        scope_expansion=bool(change.scope_expansion),
        jira_url=jira_url,
        reviewer_name=reviewer_name,
        reviewer_handle=reviewer_handle,
    )


async def list_scope_alerts(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    *,
    include_resolved: bool = False,
    limit: int = 100,
    offset: int = 0,
) -> list[ScopeAlertResponse]:
    async with get_tenant_db_context(tenant_id) as session:
        stmt = (
            select(
                RequirementChange,
                Risk,
                Issue.external_key,
                Issue.title,
                Project.name,
                Sprint,
                Issue.project_id,
            )
            .outerjoin(
                Risk,
                and_(Risk.id == RequirementChange.risk_id, Risk.tenant_id == tenant_id),
            )
            .join(Issue, Issue.id == RequirementChange.issue_id)
            .join(Project, Project.id == Issue.project_id)
            .outerjoin(Sprint, Sprint.id == Issue.sprint_id)
            .where(
                RequirementChange.tenant_id == tenant_id,
                Issue.tenant_id == tenant_id,
                Issue.project_id == project_id,
                or_(Risk.id.is_(None), Risk.type == RiskType.POSSIBLE_SCOPE_CHANGE.value),
            )
            .order_by(RequirementChange.changed_at.desc(), RequirementChange.id)
            .limit(max(1, min(limit, 500)))
            .offset(max(0, offset))
        )
        if not include_resolved:
            stmt = stmt.where(
                or_(
                    Risk.id.is_(None),
                    Risk.status.in_([RiskStatus.OPEN.value, RiskStatus.ACKNOWLEDGED.value]),
                )
            )
        rows = (await session.execute(stmt)).all()
        if not rows:
            return []
        changes = [change for change, *_ in rows]
        versions, content_hashes = await _version_info(session, changes)
        reviewer_ids = {change.reviewed_by for change in changes if change.reviewed_by is not None}
        reviewers_by_id: dict[uuid.UUID, User] = {}
        if reviewer_ids:
            reviewers = (
                (
                    await session.execute(
                        select(User).where(
                            User.tenant_id == tenant_id,
                            User.id.in_(reviewer_ids),
                        )
                    )
                )
                .scalars()
                .all()
            )
            reviewers_by_id = {u.id: u for u in reviewers}
        tenant = await session.get(Tenant, tenant_id)
        ai_mode = tenant.ai_processing_mode if tenant is not None else None
        jira_project_keys = {key.split("-", 1)[0] for _, _, key, *_ in rows if key and "-" in key}
        jira_bases = await _jira_base_urls_by_key(session, tenant_id, project_id, jira_project_keys)
        results: list[ScopeAlertResponse] = []
        for change, risk, key, title, project_name, sprint, actual_project_id in rows:
            reviewer = reviewers_by_id.get(change.reviewed_by) if change.reviewed_by else None
            if reviewer is not None and reviewer.tenant_id != tenant_id:
                reviewer = None
            jira_key = key.split("-", 1)[0] if key and "-" in key else None
            jira_base = jira_bases.get(jira_key) if jira_key else None
            jira_url = f"{jira_base}/browse/{quote(key, safe='')}" if jira_base and key else None
            results.append(
                _to_response(
                    change,
                    risk,
                    key,
                    title,
                    project_name,
                    sprint,
                    *versions.get(change.id, (None, 1)),
                    content_hash=content_hashes.get(change.id),
                    ai_mode=ai_mode,
                    project_id=actual_project_id,
                    jira_url=jira_url,
                    reviewer_name=reviewer.full_name if reviewer else None,
                    reviewer_handle=reviewer.github_handle if reviewer else None,
                )
            )
        return results


async def _resolve_reviewer_user(
    session: Any,
    tenant_id: uuid.UUID,
    *,
    reviewer_id: Optional[uuid.UUID] = None,
    reviewer_sub: Optional[str] = None,
    reviewer_email: Optional[str] = None,
) -> Optional[User]:
    """Map an authenticated reviewer claim to a same-tenant `users` row."""
    predicates = []
    if reviewer_id is not None:
        predicates.append(User.id == reviewer_id)
    if reviewer_sub and reviewer_sub.strip():
        predicates.append(User.google_sub == reviewer_sub.strip())
    if reviewer_email and reviewer_email.strip():
        predicates.append(func.lower(User.email) == reviewer_email.strip().lower())
    if not predicates:
        return None
    return (
        await session.execute(
            select(User).where(User.tenant_id == tenant_id, or_(*predicates)).limit(1)
        )
    ).scalar_one_or_none()


async def review_scope_alert(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    risk_id: uuid.UUID,
    *,
    reviewer_id: Optional[uuid.UUID],
    reviewer_sub: Optional[str] = None,
    reviewer_email: Optional[str] = None,
    decision: str,
) -> ScopeAlertResponse:
    """CONFIRMED -> risk ACKNOWLEDGED (real scope change); DISMISSED -> risk RESOLVED."""
    normalized = (decision or "").strip().upper()
    if normalized not in (REVIEW_CONFIRMED, REVIEW_DISMISSED):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="decision must be CONFIRMED or DISMISSED.",
        )
    async with get_tenant_db_context(tenant_id) as session:
        row = (
            await session.execute(
                select(
                    RequirementChange,
                    Risk,
                    Issue.external_key,
                    Issue.title,
                    Project.name,
                    Sprint,
                    Issue.project_id,
                )
                .outerjoin(
                    Risk,
                    and_(Risk.id == RequirementChange.risk_id, Risk.tenant_id == tenant_id),
                )
                .join(Issue, Issue.id == RequirementChange.issue_id)
                .join(Project, Project.id == Issue.project_id)
                .outerjoin(Sprint, Sprint.id == Issue.sprint_id)
                .where(
                    RequirementChange.tenant_id == tenant_id,
                    Issue.tenant_id == tenant_id,
                    Issue.project_id == project_id,
                    or_(Risk.id == risk_id, RequirementChange.id == risk_id),
                    or_(Risk.id.is_(None), Risk.type == RiskType.POSSIBLE_SCOPE_CHANGE.value),
                )
            )
        ).first()
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail=f"Scope alert '{risk_id}' not found."
            )
        change, risk, issue_key, issue_title, project_name, sprint, actual_project_id = row
        if (risk and risk.status == RiskStatus.RESOLVED.value) or (
            risk is None and change.reviewed_at is not None
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail="Scope alert is already resolved."
            )
        reviewer = await _resolve_reviewer_user(
            session,
            tenant_id,
            reviewer_id=reviewer_id,
            reviewer_sub=reviewer_sub,
            reviewer_email=reviewer_email,
        )
        resolved_reviewer_id = reviewer.id if reviewer is not None else None
        change.reviewed_by = resolved_reviewer_id
        change.reviewed_at = datetime.now(timezone.utc)
        if risk and normalized == REVIEW_CONFIRMED:
            change.scope_expansion = True
            risk.status = RiskStatus.ACKNOWLEDGED.value
            risk.acknowledged_by = resolved_reviewer_id
        elif risk:
            change.scope_expansion = False
            risk.status = RiskStatus.RESOLVED.value
        await session.flush()
        logger.info(
            "scope alert reviewed tenant=%s risk=%s decision=%s at=%s",
            tenant_id,
            risk_id,
            normalized,
            datetime.now(timezone.utc).isoformat(),
        )
        version_numbers = await _version_numbers(session, [change])
        from_version, to_version = version_numbers.get(change.id, (None, 1))
        return _to_response(
            change,
            risk,
            issue_key,
            issue_title,
            project_name,
            sprint,
            from_version,
            to_version,
            project_id=actual_project_id,
            reviewer_name=reviewer.full_name if reviewer else None,
            reviewer_handle=reviewer.github_handle if reviewer else None,
        )


# ---------------------------------------------------------------------------
# TASK-416-2: alert detail with Rev A vs Rev B text and lexical diff segments
# ---------------------------------------------------------------------------


class DiffSegment(BaseModel):
    op: str  # equal | insert | delete
    text: str


class ScopeAlertDetailResponse(ScopeAlertResponse):
    rev_a_version: int
    rev_b_version: int
    rev_a_text: str
    rev_b_text: str
    segments: list[DiffSegment]
    constraint_changes: Any = None
    volume_change_ratio: Optional[float] = None


class ScopeReviewResponse(BaseModel):
    already_reviewed: bool
    alert: ScopeAlertDetailResponse


class ScopeHistoryEvent(BaseModel):
    kind: str
    title: str
    occurred_at: Optional[datetime]
    actor: Optional[str] = None
    description: Optional[str] = None
    status: Optional[str] = None
    tags: list[str] = Field(default_factory=list)
    text: Optional[str] = None
    segments: list[dict[str, str]] = Field(default_factory=list)


class ScopeAlertHistoryResponse(BaseModel):
    requirement_change_id: uuid.UUID
    issue_key: str
    issue_title: str
    from_version: Optional[int]
    to_version: int
    events: list[ScopeHistoryEvent]


def build_diff_segments(old_text: str, new_text: str) -> list[DiffSegment]:
    """Word-level diff, adjacent segments of the same kind merged. Whitespace is preserved."""
    old_tokens = re.findall(r"\s+|\S+", old_text)
    new_tokens = re.findall(r"\s+|\S+", new_text)
    matcher = difflib.SequenceMatcher(a=old_tokens, b=new_tokens, autojunk=False)
    segments: list[DiffSegment] = []
    for opcode, a_start, a_end, b_start, b_end in matcher.get_opcodes():
        if opcode == "equal":
            segments.append(DiffSegment(op="equal", text="".join(old_tokens[a_start:a_end])))
            continue
        if a_end > a_start:
            segments.append(DiffSegment(op="delete", text="".join(old_tokens[a_start:a_end])))
        if b_end > b_start:
            segments.append(DiffSegment(op="insert", text="".join(new_tokens[b_start:b_end])))
    return segments


async def get_scope_alert_detail(
    tenant_id: uuid.UUID, project_id: uuid.UUID, risk_id: uuid.UUID
) -> ScopeAlertDetailResponse:
    async with get_tenant_db_context(tenant_id) as session:
        row = (
            await session.execute(
                select(
                    RequirementChange,
                    Risk,
                    Issue.external_key,
                    Issue.title,
                    Project.name,
                    Sprint,
                    Issue.project_id,
                )
                .outerjoin(
                    Risk,
                    and_(Risk.id == RequirementChange.risk_id, Risk.tenant_id == tenant_id),
                )
                .join(Issue, Issue.id == RequirementChange.issue_id)
                .join(Project, Project.id == Issue.project_id)
                .outerjoin(Sprint, Sprint.id == Issue.sprint_id)
                .where(
                    RequirementChange.tenant_id == tenant_id,
                    Issue.tenant_id == tenant_id,
                    Issue.project_id == project_id,
                    or_(Risk.id == risk_id, RequirementChange.id == risk_id),
                    or_(Risk.id.is_(None), Risk.type == RiskType.POSSIBLE_SCOPE_CHANGE.value),
                )
            )
        ).first()
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail=f"Scope alert '{risk_id}' not found."
            )
        change, risk, issue_key, issue_title, project_name, sprint, actual_project_id = row
        versions = {
            v.id: v
            for v in (
                await session.execute(
                    select(AcceptanceCriteriaVersion).where(
                        AcceptanceCriteriaVersion.tenant_id == tenant_id,
                        AcceptanceCriteriaVersion.id.in_(
                            [change.from_version_id, change.to_version_id]
                        ),
                    )
                )
            )
            .scalars()
            .all()
        }
        rev_a = versions.get(change.from_version_id)
        rev_b = versions.get(change.to_version_id)
        if rev_a is None or rev_b is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Acceptance criteria revisions of this alert are no longer available.",
            )
        version_numbers = await _version_numbers(session, [change])
        from_version, to_version = version_numbers.get(change.id, (None, 1))
        tenant = await session.get(Tenant, tenant_id)
        reviewer = await session.get(User, change.reviewed_by) if change.reviewed_by else None
        reviewer_name = reviewer.full_name if reviewer and reviewer.tenant_id == tenant_id else None
        reviewer_handle = (
            reviewer.github_handle if reviewer and reviewer.tenant_id == tenant_id else None
        )
        jira_project_key = issue_key.split("-", 1)[0] if "-" in issue_key else None
        jira_bases = await _jira_base_urls_by_key(
            session,
            tenant_id,
            actual_project_id,
            {jira_project_key} if jira_project_key else set(),
        )
        jira_base = jira_bases.get(jira_project_key) if jira_project_key else None
        jira_url = f"{jira_base}/browse/{quote(issue_key, safe='')}" if jira_base else None
        base = _to_response(
            change,
            risk,
            issue_key,
            issue_title,
            project_name,
            sprint,
            from_version,
            to_version,
            rev_b.content_hash,
            tenant.ai_processing_mode if tenant else None,
            actual_project_id,
            jira_url,
            reviewer_name,
            reviewer_handle,
        )
        text_a = rev_a.raw_criteria_text or ""
        text_b = rev_b.raw_criteria_text or ""
        return ScopeAlertDetailResponse(
            **base.model_dump(),
            rev_a_version=rev_a.version,
            rev_b_version=rev_b.version,
            rev_a_text=text_a,
            rev_b_text=text_b,
            segments=build_diff_segments(text_a, text_b),
        )


async def get_scope_alert_history(
    tenant_id: uuid.UUID, project_id: uuid.UUID, risk_id: uuid.UUID
) -> ScopeAlertHistoryResponse:
    detail = await get_scope_alert_detail(tenant_id, project_id, risk_id)
    async with get_tenant_db_context(tenant_id) as session:
        change = (
            await session.execute(
                select(RequirementChange).where(
                    RequirementChange.tenant_id == tenant_id,
                    or_(RequirementChange.risk_id == risk_id, RequirementChange.id == risk_id),
                )
            )
        ).scalar_one_or_none()
        if change is None:
            raise HTTPException(status_code=404, detail=f"Scope alert '{risk_id}' not found.")
        versions = (
            (
                await session.execute(
                    select(AcceptanceCriteriaVersion).where(
                        AcceptanceCriteriaVersion.tenant_id == tenant_id,
                        AcceptanceCriteriaVersion.id.in_(
                            [
                                value
                                for value in (change.from_version_id, change.to_version_id)
                                if value
                            ]
                        ),
                    )
                )
            )
            .scalars()
            .all()
        )
        by_id = {version.id: version for version in versions}

    original = by_id.get(change.from_version_id)
    modified = by_id.get(change.to_version_id)
    events = [
        ScopeHistoryEvent(
            kind="original",
            title=f"Original Acceptance Criteria (v{detail.rev_a_version})",
            occurred_at=original.created_at if original else None,
            description="Baseline Jira snapshot captured",
            text=detail.rev_a_text,
        ),
        ScopeHistoryEvent(
            kind="modified",
            title=f"Modified Acceptance Criteria (v{detail.rev_b_version})",
            occurred_at=modified.created_at if modified else detail.changed_at,
            description=detail.change_types[0] if detail.change_types else None,
            text=detail.rev_b_text,
            segments=[
                {
                    "op": "added"
                    if item.op == "insert"
                    else "removed"
                    if item.op == "delete"
                    else "equal",
                    "text": item.text,
                }
                for item in detail.segments
            ],
        ),
        ScopeHistoryEvent(
            kind="stage1",
            title="Stage 1 — Deterministic Lexical Analysis",
            occurred_at=detail.changed_at,
            status="COMPLETED",
            tags=list(detail.change_types),
            description=detail.reason,
        ),
        ScopeHistoryEvent(
            kind="stage2",
            title="Stage 2 — Semantic Evaluation",
            occurred_at=detail.detected_at,
            status=(
                "COMPLETED"
                if detail.verified_by == "llm"
                else "NOT_TRIGGERED"
                if detail.verified_by == "not_triggered"
                else "EMPTY"
                if detail.verified_by == "aborted" and "empty" in (detail.reason or "").lower()
                else "MALFORMED_AC"
                if detail.verified_by == "aborted"
                else "TIMED_OUT"
                if "timeout" in (detail.reason or "").lower()
                else "FAILED"
            ),
            tags=[detail.severity],
            description=detail.reason,
        ),
    ]
    if detail.reviewed_at:
        events.append(
            ScopeHistoryEvent(
                kind="review",
                title="Human Review Event",
                occurred_at=detail.reviewed_at,
                actor=detail.reviewer_handle
                or detail.reviewer_name
                or (str(detail.reviewed_by) if detail.reviewed_by else None),
                status="REVIEWED"
                if detail.status in {RiskStatus.ACKNOWLEDGED.value, "NO_RISK"}
                else "DISMISSED",
                description="Reviewer examined the acceptance criteria diff and verification findings.",
            )
        )

    def sort_key(event: ScopeHistoryEvent) -> datetime:
        value = event.occurred_at or datetime.min.replace(tzinfo=timezone.utc)
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value

    events.sort(key=sort_key)
    return ScopeAlertHistoryResponse(
        requirement_change_id=detail.requirement_change_id,
        issue_key=detail.issue_key,
        issue_title=detail.issue_title,
        from_version=detail.from_version,
        to_version=detail.to_version,
        events=events,
    )
