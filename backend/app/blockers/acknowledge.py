"""Acknowledge Risk (TASK-308-2).

No schema change: state lives in `risks.status` + `risks.acknowledged_by`; the acknowledgement
time is the `occurred_at` of the `risk.acknowledged` AuditLog row.

OPEN -> ACKNOWLEDGED, atomically with an AuditLog row and a `risk.acknowledged` OutboxEvent.

Guarantees:
  - Tenant isolation: runs under `get_tenant_db_context` (RLS) and filters on tenant_id.
  - The acting user is always derived from the authenticated token, never from the request body.
  - Concurrency: the risk row is locked with SELECT ... FOR UPDATE, so two simultaneous
    acknowledgements serialize; the second one observes ACKNOWLEDGED and is a no-op.
  - Repeat acknowledgement is idempotent: 200 with the original acknowledger/timestamp and
    `already_acknowledged=true`; no second audit row or outbox event is written.
  - RESOLVED (or any other non-active) risks are rejected with 409.
  - The outbox event is staged in the same transaction; the relay publishes it only after commit.
"""

from __future__ import annotations

from datetime import datetime, timezone
import ipaddress
import logging
import uuid

from fastapi import HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.schemas import TokenClaims
from app.blockers.service import RiskStatus
from app.core.uuidv7 import generate_uuidv7
from app.db.models.models import AuditLog, Risk, User
from app.db.session import get_tenant_db_context
from app.outbox.service import record_outbox_event

logger = logging.getLogger("app.blockers.acknowledge")

RISK_ACKNOWLEDGED_EVENT_TYPE = "risk.acknowledged"
RISK_ACKNOWLEDGED_AUDIT_ACTION = "risk.acknowledged"


class AcknowledgeRiskRequest(BaseModel):
    remediation_note: str | None = Field(default=None, max_length=2000)
    silence_escalation_hours: int | None = Field(default=None, ge=0, le=720)


class AcknowledgeRiskResponse(BaseModel):
    risk_id: uuid.UUID
    project_id: uuid.UUID
    audit_reference: str | None = None
    status: str
    acknowledged_by: uuid.UUID
    acknowledged_by_name: str | None = None
    acknowledged_at: datetime | None = None
    already_acknowledged: bool = False


def _safe_client_ip(request: Request | None) -> str | None:
    raw_host = request.client.host if request is not None and request.client else None
    if not raw_host:
        return None
    try:
        return str(ipaddress.ip_address(raw_host))
    except ValueError:
        return None


async def _resolve_actor(db: AsyncSession, current_user: TokenClaims) -> User | None:
    """Map the authenticated token to a users row of the SAME tenant."""
    predicates = []
    if current_user.sub:
        predicates.append(User.google_sub == current_user.sub)
    if current_user.email:
        predicates.append(func.lower(User.email) == current_user.email.strip().lower())
    if current_user.user_id is not None:
        predicates.append(User.id == current_user.user_id)
    if not predicates:
        return None
    return await db.scalar(
        select(User)
        .where(
            User.tenant_id == current_user.tenant_uuid,
            User.is_active.is_(True),
            or_(*predicates),
        )
        .limit(1)
    )


def _snapshot(risk: Risk) -> dict:
    return {
        "status": risk.status,
        "acknowledged_by": str(risk.acknowledged_by) if risk.acknowledged_by else None,
    }


async def get_acknowledged_at_map(
    db: AsyncSession, tenant_id: uuid.UUID, risk_ids: list[uuid.UUID]
) -> dict[str, datetime]:
    """Latest `risk.acknowledged` audit time per risk id (str), for the given risks."""
    if not risk_ids:
        return {}
    rows = await db.execute(
        select(AuditLog.entity_id, func.max(AuditLog.occurred_at))
        .where(
            AuditLog.tenant_id == tenant_id,
            AuditLog.action == RISK_ACKNOWLEDGED_AUDIT_ACTION,
            AuditLog.entity_type == "risk",
            AuditLog.entity_id.in_([str(risk_id) for risk_id in risk_ids]),
        )
        .group_by(AuditLog.entity_id)
    )
    return {entity_id: occurred_at for entity_id, occurred_at in rows.all()}


async def acknowledge_risk(
    *,
    current_user: TokenClaims,
    project_id: uuid.UUID,
    risk_id: uuid.UUID,
    request: Request | None = None,
    payload: AcknowledgeRiskRequest | None = None,
) -> AcknowledgeRiskResponse:
    tenant_id = current_user.tenant_uuid

    async with get_tenant_db_context(tenant_id) as db:
        risk = await db.scalar(
            select(Risk)
            .where(
                Risk.id == risk_id,
                Risk.tenant_id == tenant_id,
                Risk.project_id == project_id,
            )
            .with_for_update()
        )
        if risk is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Risk not found")

        actor = await _resolve_actor(db, current_user)
        if actor is None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Authenticated user has no account in this tenant",
            )

        if risk.status == RiskStatus.ACKNOWLEDGED.value:
            ack_name = actor.full_name
            if risk.acknowledged_by is not None and risk.acknowledged_by != actor.id:
                ack_name = await db.scalar(
                    select(User.full_name).where(User.id == risk.acknowledged_by)
                )
            ack_at = await db.scalar(
                select(AuditLog.occurred_at)
                .where(
                    AuditLog.tenant_id == tenant_id,
                    AuditLog.action == RISK_ACKNOWLEDGED_AUDIT_ACTION,
                    AuditLog.entity_type == "risk",
                    AuditLog.entity_id == str(risk.id),
                )
                .order_by(desc(AuditLog.occurred_at))
                .limit(1)
            )
            return AcknowledgeRiskResponse(
                risk_id=risk.id,
                project_id=risk.project_id,
                status=risk.status,
                acknowledged_by=risk.acknowledged_by or actor.id,
                acknowledged_by_name=ack_name,
                acknowledged_at=ack_at,
                already_acknowledged=True,
            )

        if risk.status != RiskStatus.OPEN.value:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Risk in status {risk.status} cannot be acknowledged",
            )

        now = datetime.now(timezone.utc)
        before = _snapshot(risk)
        risk.status = RiskStatus.ACKNOWLEDGED.value
        risk.acknowledged_by = actor.id

        audit_id = generate_uuidv7()
        payload_after = _snapshot(risk)
        if payload is not None:
            if payload.remediation_note is not None:
                payload_after["remediation_note"] = payload.remediation_note
            if payload.silence_escalation_hours is not None:
                payload_after["silence_escalation_hours"] = payload.silence_escalation_hours

        db.add(
            AuditLog(
                id=audit_id,
                tenant_id=tenant_id,
                actor_id=actor.id,
                action=RISK_ACKNOWLEDGED_AUDIT_ACTION,
                entity_type="risk",
                entity_id=str(risk.id),
                ip_address=_safe_client_ip(request),
                user_agent=request.headers.get("user-agent") if request is not None else None,
                payload_before=before,
                payload_after=payload_after,
                occurred_at=now,
            )
        )
        record_outbox_event(
            db,
            tenant_id=tenant_id,
            event_type=RISK_ACKNOWLEDGED_EVENT_TYPE,
            aggregate_type="risk",
            aggregate_id=risk.id,
            project_id=risk.project_id,
            occurred_at=now,
            payload={
                "risk_id": str(risk.id),
                "project_id": str(risk.project_id),
                "tenant_id": str(tenant_id),
                "risk_type": risk.type,
                "status": risk.status,
                "acknowledged_by": str(actor.id),
                "acknowledged_by_name": actor.full_name,
                "acknowledged_at": now.isoformat(),
            },
        )
        await db.flush()

        return AcknowledgeRiskResponse(
            risk_id=risk.id,
            project_id=risk.project_id,
            audit_reference=str(audit_id),
            status=risk.status,
            acknowledged_by=actor.id,
            acknowledged_by_name=actor.full_name,
            acknowledged_at=now,
            already_acknowledged=False,
        )
