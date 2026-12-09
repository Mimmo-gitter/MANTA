"""TASK-403-1: scheduled 6-hour GitHub & Jira reconciliation worker (ARQ cron + manual job).

Runs at 00:00, 06:00, 12:00 and 18:00 UTC for every active tenant, or on demand for one
tenant through the `reconciliation.run` queue job (`POST /api/v1/reconciliation/run`).
"""

import asyncio
from datetime import UTC, datetime, timedelta
import logging
import uuid
from typing import Any

from app.db.session import AsyncSessionLocal
from app.reconciliation.service import ReconciliationResult, reconcile_tenant
from workers.blocker_detector import discover_active_tenants

logger = logging.getLogger("workers.reconciliation")

RECONCILIATION_CRON_NAME = "provider_reconciliation_6h"
RECONCILIATION_CRON_HOURS = {0, 6, 12, 18}


async def run_reconciliation_cron(
    ctx: dict[str, Any] | None = None,
    *,
    tenant_ids: list[uuid.UUID] | None = None,
) -> dict[str, Any]:
    """Reconcile all active tenants (or the given ones). One tenant failing never stops the rest."""
    context = ctx if isinstance(ctx, dict) else {}
    targets = tenant_ids or context.get("tenant_ids")
    if targets is None:
        targets = await discover_active_tenants(session_factory=AsyncSessionLocal)

    total = ReconciliationResult()
    failed_tenants = 0
    for tenant_id in targets:
        try:
            tenant_result = await reconcile_tenant(tenant_id)
            total.merge(tenant_result)
        except Exception as exc:
            failed_tenants += 1
            total.errors.append(f"{tenant_id}:{exc}")
            logger.exception("reconciliation failed for tenant %s", tenant_id)

    summary = total.to_dict()
    summary["tenants"] = len(targets)
    summary["failed_tenants"] = failed_tenants
    return summary


async def process_reconciliation_job(parsed_payload: dict[str, Any]) -> dict[str, Any]:
    """Queue job `reconciliation.run`: reconcile the single tenant named in the envelope."""
    tenant_id = uuid.UUID(str(parsed_payload["tenant_id"]))
    result = await reconcile_tenant(tenant_id)
    return result.to_dict()


# ------------------------------------------------------------------ daemon scheduler loop


RECONCILIATION_LOCK_KEY = "lock:provider_reconciliation"


def seconds_until_next_run(now: datetime | None = None) -> float:
    """Seconds until the next 00/06/12/18 UTC boundary."""
    current = now or datetime.now(UTC)
    for hour in sorted(RECONCILIATION_CRON_HOURS):
        candidate = current.replace(hour=hour, minute=0, second=0, microsecond=0)
        if candidate > current:
            return (candidate - current).total_seconds()
    tomorrow = (current + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    return (tomorrow - current).total_seconds()


async def run_reconciliation_loop(
    stop_event: asyncio.Event,
    *,
    redis: Any | None = None,
    worker_id: str = "reconciliation",
    max_iterations: int | None = None,
) -> int:
    """Background 6-hour scheduler for `run_worker_daemon()`. Redis lock keeps one runner per slot."""
    iterations = 0
    while not stop_event.is_set():
        wait = seconds_until_next_run()
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=wait)
            break  # stop requested while waiting
        except TimeoutError:
            pass

        acquired = True
        if redis is not None:
            try:
                acquired = bool(
                    await redis.set(RECONCILIATION_LOCK_KEY, worker_id, nx=True, ex=3600)
                )
            except Exception:
                acquired = True
        if acquired:
            try:
                summary = await run_reconciliation_cron()
                logger.info("reconciliation run finished: %s", summary)
            except Exception:
                logger.exception("reconciliation run crashed")
        iterations += 1
        if max_iterations is not None and iterations >= max_iterations:
            break
    return iterations
