"""GET /api/v1/projects/{id}/dashboard-state (TASK-304-2 / SCRUM-504, SCRUM-532).

Authoritative full-state snapshot used by the dashboard on first load and after REPLAY_GAP:
  - DORA aggregates (from PostgreSQL, same source as /dora-metrics)
  - active Risk alerts (PostgreSQL, under RLS)
  - last_seq: ID of the newest entry in the tenant Redis Stream `tenant_stream:{tenant_id}`

The client renders the snapshot, then resumes the live stream from `last_seq`.
"""

from datetime import datetime, timezone
import logging
from typing import Optional
import uuid

from fastapi import HTTPException, status
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select

from app.blockers.acknowledge import get_acknowledged_at_map
from app.db.models.models import Risk, User
from app.db.session import get_tenant_db_context
from app.dora.schemas import DoraMetricsResponse
from app.dora.service import get_project_dora_metrics
from app.projects.flow_metrics import project_exists
from app.webhooks.enqueue import REDIS_ERRORS, get_redis

logger = logging.getLogger("app.projects.dashboard_state")

# Risk.status values that still need attention. Adjust if your risks use other statuses.
ACTIVE_RISK_STATUSES = ("OPEN", "ACKNOWLEDGED")
MAX_ACTIVE_RISKS = 100
DASHBOARD_DORA_TIMEFRAME_DAYS = 30

STREAM_KEY_TEMPLATE = "tenant_stream:{tenant_id}"
EMPTY_STREAM_LAST_SEQ = "0-0"  # Redis Stream ID that sorts before every real entry


class DashboardRisk(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    type: str
    severity: str
    status: str
    subject_type: str
    subject_id: str
    created_at: datetime
    acknowledged_by: Optional[uuid.UUID] = None
    acknowledged_by_name: Optional[str] = None
    acknowledged_at: Optional[datetime] = None


class DashboardStateResponse(BaseModel):
    project_id: uuid.UUID
    generated_at: datetime
    dora: DoraMetricsResponse
    active_risks: list[DashboardRisk]
    last_seq: str


def _entry_id_to_text(entry_id: object) -> str:
    if isinstance(entry_id, bytes):
        return entry_id.decode("utf-8")
    return str(entry_id)


async def get_stream_last_seq(tenant_id: uuid.UUID) -> str:
    """ID of the newest entry in the tenant stream, or "0-0" if the stream is empty.

    Stream IDs ("<ms>-<n>") only grow, so this value is monotonic between calls.
    """
    stream_key = STREAM_KEY_TEMPLATE.format(tenant_id=tenant_id)
    try:
        newest_entries = await get_redis().xrevrange(stream_key, count=1)
    except REDIS_ERRORS as exc:
        logger.warning("Cannot read last_seq from %s: %s", stream_key, exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Event stream unavailable",
        )

    if not newest_entries:
        return EMPTY_STREAM_LAST_SEQ
    return _entry_id_to_text(newest_entries[0][0])


async def list_active_risks(tenant_id: uuid.UUID, project_id: uuid.UUID) -> list[DashboardRisk]:
    async with get_tenant_db_context(tenant_id) as db:
        statement = (
            select(Risk)
            .where(
                Risk.tenant_id == tenant_id,
                Risk.project_id == project_id,
                Risk.status.in_(ACTIVE_RISK_STATUSES),
            )
            .order_by(Risk.created_at.desc())
            .limit(MAX_ACTIVE_RISKS)
        )
        rows = (await db.execute(statement)).scalars().all()

        acknowledger_ids = {row.acknowledged_by for row in rows if row.acknowledged_by}
        names: dict[uuid.UUID, str] = {}
        if acknowledger_ids:
            name_rows = await db.execute(
                select(User.id, User.full_name).where(
                    User.tenant_id == tenant_id, User.id.in_(acknowledger_ids)
                )
            )
            names = {user_id: full_name for user_id, full_name in name_rows.all()}

        # No acknowledged_at column: the time comes from the AuditLog record.
        acknowledged_ids = [row.id for row in rows if row.acknowledged_by]
        ack_times = await get_acknowledged_at_map(db, tenant_id, acknowledged_ids)

        risks: list[DashboardRisk] = []
        for row in rows:
            risk = DashboardRisk.model_validate(row)
            if row.acknowledged_by:
                risk.acknowledged_by_name = names.get(row.acknowledged_by)
                risk.acknowledged_at = ack_times.get(str(row.id))
            risks.append(risk)
        return risks


async def get_dashboard_state_response(
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    timeframe_days: Optional[int] = None,
) -> DashboardStateResponse:
    async with get_tenant_db_context(tenant_id) as db:
        if not await project_exists(db, tenant_id, project_id):
            raise HTTPException(status_code=404, detail="Project not found")

    # Read last_seq BEFORE the database snapshot. Events are committed to PostgreSQL before
    # they are published to the stream, so the snapshot always contains everything up to
    # last_seq. Events published afterwards are replayed by the client (apply them idempotently).
    last_seq = await get_stream_last_seq(tenant_id)

    dora = await get_project_dora_metrics(
        tenant_id,
        project_id,
        timeframe_days=timeframe_days or DASHBOARD_DORA_TIMEFRAME_DAYS,
    )
    active_risks = await list_active_risks(tenant_id, project_id)

    return DashboardStateResponse(
        project_id=project_id,
        generated_at=datetime.now(timezone.utc),
        dora=dora,
        active_risks=active_risks,
        last_seq=last_seq,
    )
