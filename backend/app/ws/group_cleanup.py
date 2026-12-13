"""
TASK-404-1 (SCRUM-608): Hourly Redis Streams Orphaned Consumer Group Cleanup ARQ Job.

Scans per-tenant Redis Streams (`manta:events:tenant:*` and `tenant_stream:*`) via
`XINFO GROUPS` and `XINFO CONSUMERS`, destroying stale/orphaned pod consumer groups
that have been idle for more than 1 hour with zero active consumers via
`XGROUP DESTROY` while preserving active pod consumer groups and durable service
consumer groups (`notification-consumers`, `outbox-consumers`).
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass, field
import logging
import time
from typing import Any, Optional

from redis.exceptions import ResponseError

from app.config import settings

logger = logging.getLogger("app.ws.group_cleanup")

DEFAULT_STREAM_PATTERNS: tuple[str, ...] = ("manta:events:tenant:*", "tenant_stream:*")
DEFAULT_IDLE_THRESHOLD_MS = 3_600_000  # 1 hour
DEFAULT_CLEANUP_INTERVAL_SECONDS = 3600.0
DEFAULT_SCAN_LIMIT = 1000
WS_GROUP_CLEANUP_CRON_NAME = "ws_group_cleanup_hourly"
WS_GROUP_CLEANUP_LOCK_KEY = "arq:cron:ws_group_cleanup:lock"
EMPTY_GROUP_SEEN_PREFIX = "ws:group_cleanup:empty_seen:"
PROTECTED_CONSUMER_GROUPS: frozenset[str] = frozenset(
    {"notification-consumers", "outbox-consumers"}
)


def _decode_str(value: Any) -> str:
    if isinstance(value, (bytes, bytearray)):
        return value.decode("utf-8", errors="replace")
    return str(value)


def _get_field(mapping: Mapping[Any, Any], field_name: str) -> Any:
    if field_name in mapping:
        return mapping[field_name]
    b_key = field_name.encode("utf-8")
    if b_key in mapping:
        return mapping[b_key]
    return None


def _to_non_negative_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return None


def _parse_stream_id_ms(stream_id: Any) -> int | None:
    if stream_id is None:
        return None
    text = _decode_str(stream_id).strip()
    if not text or text in {"0", "0-0"}:
        return None
    head = text.split("-", 1)[0]
    try:
        ms = int(head)
    except ValueError:
        return None
    return ms if ms > 0 else None


def _resolve_stream_patterns(stream_patterns: Sequence[str] | str | None = None) -> tuple[str, ...]:
    if stream_patterns is None:
        raw = getattr(
            settings,
            "WS_GROUP_CLEANUP_STREAM_PATTERNS",
            ",".join(DEFAULT_STREAM_PATTERNS),
        )
    elif isinstance(stream_patterns, str):
        raw = stream_patterns
    else:
        cleaned = tuple(p.strip() for p in stream_patterns if isinstance(p, str) and p.strip())
        return cleaned or DEFAULT_STREAM_PATTERNS

    parts = tuple(p.strip() for p in str(raw).split(",") if p.strip())
    return parts or DEFAULT_STREAM_PATTERNS


def _resolve_protected_groups(
    protected_groups: Iterable[str] | str | None = None,
) -> frozenset[str]:
    if protected_groups is None:
        raw = getattr(
            settings,
            "WS_GROUP_CLEANUP_PROTECTED_GROUPS",
            ",".join(sorted(PROTECTED_CONSUMER_GROUPS)),
        )
        parts = {p.strip() for p in str(raw).split(",") if p.strip()}
        return frozenset(parts) if parts else PROTECTED_CONSUMER_GROUPS
    if isinstance(protected_groups, str):
        parts = {p.strip() for p in protected_groups.split(",") if p.strip()}
        return frozenset(parts)
    return frozenset(p.strip() for p in protected_groups if isinstance(p, str) and p.strip())


def _resolve_idle_threshold_ms(idle_threshold_ms: int | None = None) -> int:
    if idle_threshold_ms is not None:
        if idle_threshold_ms <= 0:
            raise ValueError("idle_threshold_ms must be a positive integer.")
        return int(idle_threshold_ms)
    seconds = int(getattr(settings, "WS_GROUP_CLEANUP_IDLE_THRESHOLD_SECONDS", 3600))
    return max(1, seconds) * 1000


def _empty_seen_key(stream_key: str, group_name: str) -> str:
    return f"{EMPTY_GROUP_SEEN_PREFIX}{stream_key}:{group_name}"


@dataclass(frozen=True, slots=True)
class DestroyedGroupRecord:
    """Audit details for one destroyed orphaned Redis Stream consumer group."""

    stream_key: str
    group_name: str
    consumer_count: int
    min_consumer_idle_ms: int | None
    pending_count: int
    reason: str


@dataclass(slots=True)
class GroupCleanupResult:
    """Aggregate summary for one orphaned consumer group cleanup sweep."""

    streams_scanned: int = 0
    groups_inspected: int = 0
    groups_destroyed: int = 0
    groups_preserved: int = 0
    protected_skipped: int = 0
    errors: int = 0
    duration_ms: int = 0
    destroyed: list[DestroyedGroupRecord] = field(default_factory=list)
    error_details: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "streams_scanned": self.streams_scanned,
            "groups_inspected": self.groups_inspected,
            "groups_destroyed": self.groups_destroyed,
            "groups_preserved": self.groups_preserved,
            "protected_skipped": self.protected_skipped,
            "errors": self.errors,
            "duration_ms": self.duration_ms,
            "destroyed": [
                {
                    "stream_key": rec.stream_key,
                    "group_name": rec.group_name,
                    "consumer_count": rec.consumer_count,
                    "min_consumer_idle_ms": rec.min_consumer_idle_ms,
                    "pending_count": rec.pending_count,
                    "reason": rec.reason,
                }
                for rec in self.destroyed
            ],
        }


async def discover_tenant_stream_keys(
    redis: Any,
    *,
    patterns: Sequence[str] | str | None = None,
    scan_limit: int | None = None,
) -> list[str]:
    """
    Discover per-tenant Redis Stream keys matching configured patterns via bounded SCAN.

    Uses round-robin iteration across configured patterns so a large keyspace on an
    earlier pattern never starves subsequent patterns when `scan_limit` is reached.
    """
    resolved_patterns = _resolve_stream_patterns(patterns)
    effective_limit = max(
        1,
        int(
            scan_limit
            if scan_limit is not None
            else getattr(settings, "METRICS_REDIS_SCAN_LIMIT", DEFAULT_SCAN_LIMIT)
        ),
    )

    discovered: set[str] = set()
    scan_iter_fn = getattr(redis, "scan_iter", None)
    keys_fn = getattr(redis, "keys", None)

    async_iters: list[Any] = []
    sync_batches: list[list[str]] = []

    for pattern in resolved_patterns:
        if callable(scan_iter_fn):
            iterator = scan_iter_fn(match=pattern, count=200)
            if hasattr(iterator, "__aiter__"):
                async_iters.append(iterator.__aiter__())
                continue

        if callable(keys_fn):
            raw_keys = await keys_fn(pattern)
            if isinstance(raw_keys, (list, tuple, set, frozenset)):
                sync_batches.append(sorted(_decode_str(k) for k in raw_keys))

    active_sources: list[tuple[str, Any]] = [("async", it) for it in async_iters] + [
        ("sync", iter(batch)) for batch in sync_batches
    ]

    try:
        while active_sources and len(discovered) < effective_limit:
            next_sources: list[tuple[str, Any]] = []
            for kind, source in active_sources:
                if len(discovered) >= effective_limit:
                    next_sources.append((kind, source))
                    continue

                if kind == "async":
                    try:
                        while True:
                            raw_key = await source.__anext__()
                            key_str = _decode_str(raw_key)
                            if key_str not in discovered:
                                discovered.add(key_str)
                                break
                        next_sources.append((kind, source))
                    except StopAsyncIteration:
                        pass
                else:
                    try:
                        while True:
                            key_str = next(source)
                            if key_str not in discovered:
                                discovered.add(key_str)
                                break
                        next_sources.append((kind, source))
                    except StopIteration:
                        pass

            active_sources = next_sources
    finally:
        for it in async_iters:
            aclose_fn = getattr(it, "aclose", None)
            if callable(aclose_fn):
                with suppress(Exception):
                    await aclose_fn()

    return sorted(discovered)


async def evaluate_group_staleness(
    redis: Any,
    stream_key: str,
    group_info: Mapping[Any, Any],
    *,
    idle_threshold_ms: int = DEFAULT_IDLE_THRESHOLD_MS,
    now_ms: int | None = None,
    protected_groups: frozenset[str] = PROTECTED_CONSUMER_GROUPS,
) -> tuple[bool, str, int, int | None]:
    """
    Evaluate whether a Redis Stream consumer group is orphaned and safe to destroy.

    Returns `(should_destroy, reason, consumer_count, min_idle_ms)`.
    """
    raw_name = _get_field(group_info, "name")
    group_name = _decode_str(raw_name).strip() if raw_name is not None else ""
    if not group_name:
        return False, "empty_group_name", 0, None

    if group_name in protected_groups:
        reported_consumers = _to_non_negative_int(_get_field(group_info, "consumers")) or 0
        return False, "protected_group", reported_consumers, None

    ref_now_ms = int(now_ms if now_ms is not None else time.time() * 1000)

    xinfo_consumers_fn = getattr(redis, "xinfo_consumers", None)
    consumers: list[Mapping[Any, Any]] = []
    if callable(xinfo_consumers_fn):
        raw_consumers = await xinfo_consumers_fn(stream_key, group_name)
        if isinstance(raw_consumers, (list, tuple)):
            consumers = [c for c in raw_consumers if isinstance(c, Mapping)]

    seen_key = _empty_seen_key(stream_key, group_name)

    if consumers:
        idle_values: list[int] = []
        active_count = 0
        for consumer in consumers:
            idle_ms = _to_non_negative_int(_get_field(consumer, "idle"))
            if idle_ms is None:
                idle_ms = 0
            idle_values.append(idle_ms)
            if idle_ms <= idle_threshold_ms:
                active_count += 1

        min_idle_ms = min(idle_values) if idle_values else None
        if active_count > 0:
            delete_fn = getattr(redis, "delete", None)
            if callable(delete_fn):
                with suppress(Exception):
                    await delete_fn(seen_key)
            return False, "active_consumers", len(consumers), min_idle_ms

        return True, "all_consumers_idle", len(consumers), min_idle_ms

    # Zero consumers registered in the group: always enforce the empty_seen grace window
    # before destroying so freshly created groups (start_id="$") on quiet streams whose
    # last-delivered-id predates > 1h are never deleted prematurely.
    get_fn = getattr(redis, "get", None)
    set_fn = getattr(redis, "set", None)
    if callable(get_fn) and callable(set_fn):
        first_seen_raw = await get_fn(seen_key)
        if first_seen_raw is None:
            ttl_seconds = max(60, int(idle_threshold_ms / 1000) * 4)
            await set_fn(seen_key, str(ref_now_ms), ex=ttl_seconds)
            return False, "empty_group_grace_window", 0, 0
        try:
            first_seen_ms = int(_decode_str(first_seen_raw).strip())
        except ValueError:
            first_seen_ms = ref_now_ms
        elapsed_ms = max(0, ref_now_ms - first_seen_ms)
        if elapsed_ms > idle_threshold_ms:
            return True, "zero_consumers_idle_exceeded", 0, elapsed_ms
        return False, "empty_group_within_threshold", 0, elapsed_ms

    # Minimal test doubles without get/set fall back to last-delivered-id age.
    last_delivered_ms = _parse_stream_id_ms(_get_field(group_info, "last-delivered-id"))
    if last_delivered_ms is not None:
        elapsed_ms = max(0, ref_now_ms - last_delivered_ms)
        if elapsed_ms > idle_threshold_ms:
            return True, "zero_consumers_last_delivered_idle", 0, elapsed_ms
        return False, "zero_consumers_within_threshold", 0, elapsed_ms

    return True, "zero_consumers_no_tracking", 0, None


async def cleanup_orphaned_consumer_groups(
    redis: Any,
    *,
    stream_patterns: Sequence[str] | str | None = None,
    idle_threshold_ms: int | None = None,
    protected_groups: Iterable[str] | str | None = None,
    now_ms: int | None = None,
    scan_limit: int | None = None,
) -> GroupCleanupResult:
    """
    Scan tenant Redis Streams (`XINFO GROUPS` / `XINFO CONSUMERS`) and destroy orphaned
    consumer groups idle longer than `idle_threshold_ms` with zero active consumers.
    """
    started_mono = time.monotonic()
    threshold_ms = _resolve_idle_threshold_ms(idle_threshold_ms)
    resolved_protected = _resolve_protected_groups(protected_groups)
    result = GroupCleanupResult()

    try:
        stream_keys = await discover_tenant_stream_keys(
            redis,
            patterns=stream_patterns,
            scan_limit=scan_limit,
        )
    except Exception as exc:
        result.errors += 1
        result.error_details.append(f"discover:{exc}")
        logger.warning("ws.group_cleanup.discover_failed error=%s", exc)
        result.duration_ms = max(0, int((time.monotonic() - started_mono) * 1000))
        return result

    for stream_key in stream_keys:
        result.streams_scanned += 1
        try:
            raw_groups = await redis.xinfo_groups(stream_key)
        except ResponseError as exc:
            err_lower = str(exc).lower()
            if "no such key" in err_lower or "wrongtype" in err_lower:
                continue
            result.errors += 1
            result.error_details.append(f"{stream_key}:{exc}")
            logger.warning("ws.group_cleanup.xinfo_failed stream=%s error=%s", stream_key, exc)
            continue
        except Exception as exc:
            result.errors += 1
            result.error_details.append(f"{stream_key}:{exc}")
            logger.warning("ws.group_cleanup.xinfo_failed stream=%s error=%s", stream_key, exc)
            continue

        if not isinstance(raw_groups, (list, tuple)):
            continue

        for group_info in raw_groups:
            if not isinstance(group_info, Mapping):
                continue

            raw_name = _get_field(group_info, "name")
            group_name = _decode_str(raw_name).strip() if raw_name is not None else ""
            if not group_name:
                continue

            result.groups_inspected += 1
            pending_count = _to_non_negative_int(_get_field(group_info, "pending")) or 0

            try:
                (
                    should_destroy,
                    reason,
                    consumer_count,
                    min_idle_ms,
                ) = await evaluate_group_staleness(
                    redis,
                    stream_key,
                    group_info,
                    idle_threshold_ms=threshold_ms,
                    now_ms=now_ms,
                    protected_groups=resolved_protected,
                )
            except ResponseError as exc:
                if "nogroup" in str(exc).lower() or "no such key" in str(exc).lower():
                    continue
                result.errors += 1
                result.error_details.append(f"{stream_key}:{group_name}:{exc}")
                logger.warning(
                    "ws.group_cleanup.eval_failed stream=%s group=%s error=%s",
                    stream_key,
                    group_name,
                    exc,
                )
                continue
            except Exception as exc:
                result.errors += 1
                result.error_details.append(f"{stream_key}:{group_name}:{exc}")
                logger.warning(
                    "ws.group_cleanup.eval_failed stream=%s group=%s error=%s",
                    stream_key,
                    group_name,
                    exc,
                )
                continue

            if not should_destroy:
                if reason == "protected_group":
                    result.protected_skipped += 1
                else:
                    result.groups_preserved += 1
                continue

            try:
                destroyed_flag = await redis.xgroup_destroy(stream_key, group_name)
            except ResponseError as exc:
                if "nogroup" in str(exc).lower() or "no such key" in str(exc).lower():
                    continue
                result.errors += 1
                result.error_details.append(f"{stream_key}:{group_name}:{exc}")
                logger.warning(
                    "ws.group_cleanup.destroy_failed stream=%s group=%s error=%s",
                    stream_key,
                    group_name,
                    exc,
                )
                continue
            except Exception as exc:
                result.errors += 1
                result.error_details.append(f"{stream_key}:{group_name}:{exc}")
                logger.warning(
                    "ws.group_cleanup.destroy_failed stream=%s group=%s error=%s",
                    stream_key,
                    group_name,
                    exc,
                )
                continue

            delete_fn = getattr(redis, "delete", None)
            if callable(delete_fn):
                with suppress(Exception):
                    await delete_fn(_empty_seen_key(stream_key, group_name))

            if destroyed_flag:
                record = DestroyedGroupRecord(
                    stream_key=stream_key,
                    group_name=group_name,
                    consumer_count=consumer_count,
                    min_consumer_idle_ms=min_idle_ms,
                    pending_count=pending_count,
                    reason=reason,
                )
                result.destroyed.append(record)
                result.groups_destroyed += 1
                logger.info(
                    "ws.group_cleanup.destroyed stream=%s group=%s consumers=%d "
                    "idle_ms=%s pending=%d reason=%s",
                    stream_key,
                    group_name,
                    consumer_count,
                    min_idle_ms if min_idle_ms is not None else "unknown",
                    pending_count,
                    reason,
                    extra={
                        "event": "ws_group_cleanup_destroyed",
                        "stream_key": stream_key,
                        "group_name": group_name,
                        "consumer_count": consumer_count,
                        "idle_ms": min_idle_ms,
                        "pending_count": pending_count,
                        "reason": reason,
                    },
                )

    result.duration_ms = max(0, int((time.monotonic() - started_mono) * 1000))
    logger.info(
        "ws.group_cleanup.completed streams_scanned=%d groups_inspected=%d "
        "groups_destroyed=%d groups_preserved=%d protected_skipped=%d errors=%d duration_ms=%d",
        result.streams_scanned,
        result.groups_inspected,
        result.groups_destroyed,
        result.groups_preserved,
        result.protected_skipped,
        result.errors,
        result.duration_ms,
        extra={
            "event": "ws_group_cleanup_completed",
            **result.to_dict(),
        },
    )
    return result


async def ensure_pod_consumer_group(
    redis: Any,
    stream_key: str,
    group_name: str,
    *,
    start_id: str = "$",
    mkstream: bool = True,
    now_ms: int | None = None,
    idle_threshold_ms: int | None = None,
) -> bool:
    """
    Idempotently create a pod consumer group via `XGROUP CREATE ... MKSTREAM`.

    Seeds the `empty_seen` timestamp when a brand-new group is created so fresh
    `0`-consumer groups on quiet streams (`start_id="$"`) receive a full grace
    window before becoming eligible for cleanup.

    Returns `True` when newly created, or `False` when the group already exists (`BUSYGROUP`),
    guaranteeing a restarting pod recreates its consumer group cleanly after stale cleanup.
    """
    try:
        await redis.xgroup_create(
            name=stream_key,
            groupname=group_name,
            id=start_id,
            mkstream=mkstream,
        )
    except ResponseError as exc:
        if "BUSYGROUP" in str(exc).upper():
            return False
        raise

    set_fn = getattr(redis, "set", None)
    if callable(set_fn):
        threshold_ms = _resolve_idle_threshold_ms(idle_threshold_ms)
        ref_now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
        ttl_seconds = max(60, int(threshold_ms / 1000) * 4)
        with suppress(Exception):
            await set_fn(_empty_seen_key(stream_key, group_name), str(ref_now_ms), ex=ttl_seconds)

    return True


async def run_group_cleanup_cron(ctx: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    """ARQ scheduled hourly cron entrypoint for cleaning up orphaned Redis Stream groups."""
    context = ctx if isinstance(ctx, dict) else {}
    provided_redis = context.get("redis")
    stream_patterns = context.get("stream_patterns")
    idle_threshold_ms = context.get("idle_threshold_ms")
    protected_groups = context.get("protected_groups")
    now_ms = context.get("now_ms")

    if provided_redis is not None:
        res = await cleanup_orphaned_consumer_groups(
            provided_redis,
            stream_patterns=stream_patterns,
            idle_threshold_ms=idle_threshold_ms,
            protected_groups=protected_groups,
            now_ms=now_ms,
        )
        return res.to_dict()

    import redis.asyncio as aioredis

    client = aioredis.from_url(settings.REDIS_URL, decode_responses=True)
    try:
        res = await cleanup_orphaned_consumer_groups(
            client,
            stream_patterns=stream_patterns,
            idle_threshold_ms=idle_threshold_ms,
            protected_groups=protected_groups,
            now_ms=now_ms,
        )
        return res.to_dict()
    finally:
        aclose = getattr(client, "aclose", None) or getattr(client, "close", None)
        if aclose is not None:
            close_res = aclose()
            if asyncio.iscoroutine(close_res):
                await close_res


async def _try_acquire_cleanup_lock(
    redis: Any,
    worker_id: str,
    ttl_seconds: int,
) -> bool:
    if redis is None:
        return True
    try:
        acquired = await redis.set(
            WS_GROUP_CLEANUP_LOCK_KEY,
            worker_id,
            nx=True,
            ex=max(1, ttl_seconds),
        )
        return bool(acquired)
    except Exception as exc:
        logger.warning("ws.group_cleanup.lock_failed error=%s (continuing)", exc)
        return True


async def run_group_cleanup_loop(
    stop_event: asyncio.Event,
    *,
    interval_seconds: Optional[float] = None,
    redis: Optional[Any] = None,
    worker_id: str = "ws-group-cleanup",
    max_iterations: Optional[int] = None,
    run_immediately: bool = False,
) -> int:
    """Background hourly scheduler loop inside `run_worker_daemon()` with Redis NX lock."""
    effective_interval = (
        float(interval_seconds)
        if interval_seconds is not None
        else float(getattr(settings, "WS_GROUP_CLEANUP_INTERVAL_SECONDS", 3600.0))
    )
    if effective_interval < 0:
        raise ValueError(f"interval_seconds must be non-negative (got {effective_interval})")

    lock_ttl = max(60, int(effective_interval * 0.8)) if effective_interval > 0 else 60
    iterations = 0

    if not run_immediately and not stop_event.is_set():
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=effective_interval)
            return 0
        except TimeoutError:
            pass

    while not stop_event.is_set():
        if max_iterations is not None and iterations >= max_iterations:
            break

        started = time.monotonic()
        try:
            if await _try_acquire_cleanup_lock(redis, worker_id, lock_ttl):
                await run_group_cleanup_cron({"redis": redis} if redis is not None else None)
        except Exception:
            logger.exception("Unhandled exception during scheduled WS group cleanup tick")

        iterations += 1
        if stop_event.is_set():
            break
        if max_iterations is not None and iterations >= max_iterations:
            break

        elapsed = time.monotonic() - started
        sleep_time = max(0.0, effective_interval - elapsed)
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=sleep_time)
        except TimeoutError:
            pass

    return iterations


__all__ = [
    "DEFAULT_CLEANUP_INTERVAL_SECONDS",
    "DEFAULT_IDLE_THRESHOLD_MS",
    "DEFAULT_SCAN_LIMIT",
    "DEFAULT_STREAM_PATTERNS",
    "EMPTY_GROUP_SEEN_PREFIX",
    "PROTECTED_CONSUMER_GROUPS",
    "WS_GROUP_CLEANUP_CRON_NAME",
    "WS_GROUP_CLEANUP_LOCK_KEY",
    "DestroyedGroupRecord",
    "GroupCleanupResult",
    "cleanup_orphaned_consumer_groups",
    "discover_tenant_stream_keys",
    "ensure_pod_consumer_group",
    "evaluate_group_staleness",
    "run_group_cleanup_cron",
    "run_group_cleanup_loop",
]
