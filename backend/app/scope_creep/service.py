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
import uuid

from fastapi import HTTPException, status
from pydantic import BaseModel
from sqlalchemy import select

from app.blockers.service import (
    RiskSeverity,
    RiskStatus,
    RiskSubjectType,
    RiskType,
    upsert_blocker_risk_with_outbox,
)
from app.db.models.models import (
    AcceptanceCriteriaVersion,
    Issue,
    RequirementChange,
    Risk,
    Tenant,
)
from app.db.session import get_tenant_db_context
from app.requirements.lexical_diff import LexicalDiffResult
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
    if verdict.source == "aborted":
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
    issue_key: str
    severity: str
    status: str
    reason: Optional[str]
    change_types: list[str]
    verified_by: str
    detected_at: datetime
    reviewed_by: Optional[uuid.UUID] = None


class ScopeAlertReviewRequest(BaseModel):
    decision: str  # CONFIRMED | DISMISSED


def _verified_by(reason: Optional[str]) -> str:
    return "lexical_fallback" if (reason or "").startswith("Stage-1 lexical") else "llm"


def _to_response(change: RequirementChange, risk: Risk, issue_key: str) -> ScopeAlertResponse:
    return ScopeAlertResponse(
        requirement_change_id=change.id,
        risk_id=risk.id,
        issue_key=issue_key,
        severity=risk.severity,
        status=risk.status,
        reason=change.ai_summary,
        change_types=list(change.change_types or []),
        verified_by=_verified_by(change.ai_summary),
        detected_at=risk.created_at,
        reviewed_by=change.reviewed_by,
    )


async def list_scope_alerts(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    *,
    include_resolved: bool = False,
    limit: int = 100,
) -> list[ScopeAlertResponse]:
    async with get_tenant_db_context(tenant_id) as session:
        stmt = (
            select(RequirementChange, Risk, Issue.external_key)
            .join(Risk, Risk.id == RequirementChange.risk_id)
            .join(Issue, Issue.id == RequirementChange.issue_id)
            .where(
                RequirementChange.tenant_id == tenant_id,
                Risk.tenant_id == tenant_id,
                Risk.project_id == project_id,
                Risk.type == RiskType.POSSIBLE_SCOPE_CHANGE.value,
            )
            .order_by(Risk.created_at.desc())
            .limit(max(1, min(limit, 500)))
        )
        if not include_resolved:
            stmt = stmt.where(
                Risk.status.in_([RiskStatus.OPEN.value, RiskStatus.ACKNOWLEDGED.value])
            )
        rows = (await session.execute(stmt)).all()
        return [_to_response(change, risk, key) for change, risk, key in rows]


async def review_scope_alert(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    risk_id: uuid.UUID,
    *,
    reviewer_id: Optional[uuid.UUID],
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
                select(RequirementChange, Risk, Issue.external_key)
                .join(Risk, Risk.id == RequirementChange.risk_id)
                .join(Issue, Issue.id == RequirementChange.issue_id)
                .where(
                    RequirementChange.tenant_id == tenant_id,
                    Risk.tenant_id == tenant_id,
                    Risk.id == risk_id,
                    Risk.project_id == project_id,
                    Risk.type == RiskType.POSSIBLE_SCOPE_CHANGE.value,
                )
            )
        ).first()
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail=f"Scope alert '{risk_id}' not found."
            )
        change, risk, issue_key = row
        if risk.status == RiskStatus.RESOLVED.value:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail="Scope alert is already resolved."
            )
        change.reviewed_by = reviewer_id
        if normalized == REVIEW_CONFIRMED:
            change.scope_expansion = True
            risk.status = RiskStatus.ACKNOWLEDGED.value
            risk.acknowledged_by = reviewer_id
        else:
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
        return _to_response(change, risk, issue_key)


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
                select(RequirementChange, Risk, Issue.external_key)
                .join(Risk, Risk.id == RequirementChange.risk_id)
                .join(Issue, Issue.id == RequirementChange.issue_id)
                .where(
                    RequirementChange.tenant_id == tenant_id,
                    Risk.tenant_id == tenant_id,
                    Risk.id == risk_id,
                    Risk.project_id == project_id,
                    Risk.type == RiskType.POSSIBLE_SCOPE_CHANGE.value,
                )
            )
        ).first()
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail=f"Scope alert '{risk_id}' not found."
            )
        change, risk, issue_key = row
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
        base = _to_response(change, risk, issue_key)
        text_a = rev_a.raw_criteria_text or ""
        text_b = rev_b.raw_criteria_text or ""
        return ScopeAlertDetailResponse(
            **base.model_dump(),
            rev_a_version=rev_a.version,
            rev_b_version=rev_b.version,
            rev_a_text=text_a,
            rev_b_text=text_b,
            segments=build_diff_segments(text_a, text_b),
            constraint_changes=change.constraint_changes,
            volume_change_ratio=change.volume_change_ratio,
        )
