"""TASK-403-1: manually trigger the reconciliation job for the caller's tenant."""

import logging
import uuid

from fastapi import APIRouter, Body, Depends, HTTPException, status
from pydantic import BaseModel

from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.observability.tracing import inject_trace_carrier
from app.webhooks.enqueue import get_redis
from workers.worker import enqueue_job, serialize_job_payload

logger = logging.getLogger("app.reconciliation.router")

RECONCILIATION_JOB_TYPE = "reconciliation.run"

router = APIRouter(prefix="/api/v1/reconciliation", tags=["Provider Reconciliation"])
require_tenant_admin = require_permission(Permission.MANAGE_WEBHOOK_INTEGRATIONS)


class ReconciliationTriggerRequest(BaseModel):
    enqueue_backfill: bool = False


class ReconciliationTriggerResponse(BaseModel):
    job_id: str
    status: str = "queued"
    enqueue_backfill: bool = False


@router.post(
    "/run",
    response_model=ReconciliationTriggerResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
async def trigger_reconciliation(
    body: ReconciliationTriggerRequest | None = Body(default=None),
    user: TokenClaims = Depends(require_tenant_admin),
) -> ReconciliationTriggerResponse:
    job_id = str(uuid.uuid4())
    enqueue_backfill = bool(body.enqueue_backfill) if body is not None else False
    carrier = inject_trace_carrier()
    envelope = serialize_job_payload(
        job_id=job_id,
        tenant_id=str(user.tenant_uuid),
        priority="default",
        job_type=RECONCILIATION_JOB_TYPE,
        payload={"trigger": "manual", "enqueue_backfill": enqueue_backfill},
        provider="internal",
        traceparent=carrier.get("traceparent"),
        tracestate=carrier.get("tracestate"),
    )
    try:
        await enqueue_job(get_redis(), envelope, priority="default")
    except Exception as exc:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, detail="Job queue unavailable."
        ) from exc
    logger.info(
        "reconciliation_manual_trigger job_id=%s tenant=%s enqueue_backfill=%s",
        job_id,
        user.tenant_uuid,
        enqueue_backfill,
        extra={
            "event": "reconciliation_manual_trigger",
            "job_id": job_id,
            "tenant_id": str(user.tenant_uuid),
            "enqueue_backfill": enqueue_backfill,
        },
    )
    return ReconciliationTriggerResponse(job_id=job_id, enqueue_backfill=enqueue_backfill)
