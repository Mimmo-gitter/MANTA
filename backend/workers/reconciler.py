"""TASK-403-1 (US-50): scheduled 6-hour GitHub & Jira reconciliation worker.

Runs at 00:00, 06:00, 12:00 and 18:00 UTC for every active tenant (discovered via
the SECURITY DEFINER `list_active_tenants` RPC), or on demand for one tenant through
`reconciliation.run` (`POST /api/v1/reconciliation/run`) and `reconciliation.backfill`.
"""

import asyncio
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
import logging
import os
from pathlib import Path
import signal
import time
from typing import Any
import uuid

import httpx

from app.config import settings
from app.db.session import AsyncSessionLocal, async_engine
from app.reconciliation.service import (
    ReconciliationResult,
    process_reconciliation_backfill_payload,
    reconcile_tenant,
)
from workers.blocker_detector import discover_active_tenants, write_heartbeat

logger = logging.getLogger("workers.reconciler")

RECONCILIATION_CRON_NAME = "provider_reconciliation_6h"
RECONCILIATION_CRON_HOURS: frozenset[int] = frozenset({0, 6, 12, 18})
RECONCILIATION_LOCK_KEY = "arq:cron:provider_reconciliation:lock"
DEFAULT_HEARTBEAT_FILE = Path(
    os.getenv("RECONCILIATION_HEARTBEAT_FILE", settings.RECONCILIATION_HEARTBEAT_FILE)
)


async def run_reconciliation_cron(
    ctx: dict[str, Any] | None = None,
    *,
    tenant_ids: list[uuid.UUID] | None = None,
    http_client: httpx.AsyncClient | None = None,
    enqueue_backfill: bool = False,
    redis_client: Any | None = None,
    session_factory: Any = AsyncSessionLocal,
    tenant_session_factory: Callable[[uuid.UUID], Any] | None = None,
) -> dict[str, Any]:
    """Reconcile all active tenants (or the given ones). One tenant failing never stops the rest."""
    context = ctx if isinstance(ctx, dict) else {}
    targets = tenant_ids if tenant_ids is not None else context.get("tenant_ids")
    if targets is None:
        targets = await discover_active_tenants(session_factory=session_factory)

    effective_enqueue = bool(enqueue_backfill or context.get("enqueue_backfill", False))
    effective_redis = redis_client if redis_client is not None else context.get("redis")

    total = ReconciliationResult()
    failed_tenants = 0
    for tenant_id in targets:
        try:
            tenant_result = await reconcile_tenant(
                tenant_id,
                http_client=http_client,
                tenant_session_factory=tenant_session_factory,
                enqueue_backfill=effective_enqueue,
                redis_client=effective_redis,
            )
            total.merge(tenant_result)
        except Exception as exc:
            failed_tenants += 1
            total.errors.append(f"{tenant_id}:{exc}")
            logger.exception("reconciliation failed for tenant %s", tenant_id)

    summary = total.to_dict()
    summary["tenants"] = len(targets)
    summary["failed_tenants"] = failed_tenants
    return summary


async def process_reconciliation_job(
    parsed_payload: dict[str, Any],
    *,
    http_client: httpx.AsyncClient | None = None,
    redis_client: Any | None = None,
    tenant_session_factory: Callable[[uuid.UUID], Any] | None = None,
) -> dict[str, Any]:
    """Queue job `reconciliation.run`: reconcile the single tenant named in the envelope."""
    tenant_id = uuid.UUID(str(parsed_payload["tenant_id"]))
    inner = parsed_payload.get("payload")
    enqueue_backfill = bool(inner.get("enqueue_backfill")) if isinstance(inner, dict) else False
    effective_redis = redis_client
    if enqueue_backfill and effective_redis is None:
        from app.webhooks.enqueue import get_redis

        effective_redis = get_redis()

    result = await reconcile_tenant(
        tenant_id,
        http_client=http_client,
        tenant_session_factory=tenant_session_factory,
        enqueue_backfill=enqueue_backfill,
        redis_client=effective_redis,
    )
    return result.to_dict()


async def process_reconciliation_backfill_job(
    parsed_payload: dict[str, Any],
    *,
    tenant_session_factory: Callable[[uuid.UUID], Any] | None = None,
) -> dict[str, Any]:
    """Queue job `reconciliation.backfill`: idempotently ingest one missing/drifted provider item."""
    return await process_reconciliation_backfill_payload(
        parsed_payload,
        tenant_session_factory=tenant_session_factory,
    )


# ------------------------------------------------------------------ daemon scheduler loop


def seconds_until_next_run(now: datetime | None = None) -> float:
    """Seconds until the next 00/06/12/18 UTC boundary."""
    current = now or datetime.now(UTC)
    if current.tzinfo is None:
        current = current.replace(tzinfo=UTC)
    else:
        current = current.astimezone(UTC)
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
    worker_id: str = "reconciler",
    max_iterations: int | None = None,
    sleep_seconds_fn: Callable[[], float] = seconds_until_next_run,
    heartbeat_path: Path = DEFAULT_HEARTBEAT_FILE,
    run_immediately: bool = False,
) -> int:
    """Background 6-hour scheduler for `run_worker_daemon()`. Redis lock keeps one runner per slot."""
    iterations = 0
    while not stop_event.is_set():
        if not (run_immediately and iterations == 0):
            wait = max(0.0, float(sleep_seconds_fn()))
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
            except Exception as exc:
                logger.warning("Redis reconciliation lock check failed (%s); skipping tick", exc)
                acquired = False
        if acquired:
            try:
                summary = await run_reconciliation_cron()
                logger.info("reconciliation run finished: %s", summary)
            except Exception:
                logger.exception("reconciliation run crashed")
        write_heartbeat(heartbeat_path)
        iterations += 1
        if max_iterations is not None and iterations >= max_iterations:
            break
    return iterations


async def main() -> None:
    """Standalone CLI entrypoint for `python -m workers.reconciler`."""
    logging.basicConfig(
        level=os.getenv("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except (NotImplementedError, ValueError):
            signal.signal(sig, lambda *_: loop.call_soon_threadsafe(stop_event.set))

    try:
        started = time.monotonic()
        await run_reconciliation_loop(stop_event, run_immediately=True)
        logger.info("Reconciler finished after %.2fs.", time.monotonic() - started)
    finally:
        await async_engine.dispose()
        logger.info("Reconciler stopped cleanly.")


if __name__ == "__main__":
    asyncio.run(main())


__all__ = [
    "DEFAULT_HEARTBEAT_FILE",
    "RECONCILIATION_CRON_HOURS",
    "RECONCILIATION_CRON_NAME",
    "RECONCILIATION_LOCK_KEY",
    "process_reconciliation_backfill_job",
    "process_reconciliation_job",
    "run_reconciliation_cron",
    "run_reconciliation_loop",
    "seconds_until_next_run",
]
