"""
TASK-404-1 (SCRUM-608): Automated Tests for Hourly Redis Streams Orphaned Consumer Group Cleanup.
"""

from __future__ import annotations

import asyncio
import fnmatch
import logging
from typing import Any
import uuid

import pytest
from redis.exceptions import ResponseError

from app.ws.group_cleanup import (
    DEFAULT_IDLE_THRESHOLD_MS,
    PROTECTED_CONSUMER_GROUPS,
    WS_GROUP_CLEANUP_CRON_NAME,
    WS_GROUP_CLEANUP_LOCK_KEY,
    cleanup_orphaned_consumer_groups,
    discover_tenant_stream_keys,
    ensure_pod_consumer_group,
    run_group_cleanup_cron,
    run_group_cleanup_loop,
)
from workers.worker import WorkerSettings, dispatch_worker_job, run_ws_group_cleanup_arq


class _FakeRedisStreams:
    """In-memory Redis Streams stub supporting XINFO GROUPS, XINFO CONSUMERS & XGROUP DESTROY."""

    def __init__(self) -> None:
        self.streams: dict[str, list[tuple[str, dict[str, str]]]] = {}
        self.groups: dict[str, dict[str, dict[str, Any]]] = {}
        self.consumers: dict[tuple[str, str], list[dict[str, Any]]] = {}
        self.kv: dict[str, str] = {}
        self.destroyed_calls: list[tuple[str, str]] = []
        self.error_streams: set[str] = set()
        self._seq_counter = 0

    def seed_stream_group(
        self,
        stream_key: str,
        group_name: str,
        *,
        consumers: list[dict[str, Any]] | None = None,
        pending: int = 0,
        last_delivered_id: str = "0-0",
    ) -> None:
        self.streams.setdefault(stream_key, [])
        self.groups.setdefault(stream_key, {})[group_name] = {
            "name": group_name,
            "consumers": len(consumers or []),
            "pending": pending,
            "last-delivered-id": last_delivered_id,
        }
        self.consumers[(stream_key, group_name)] = list(consumers or [])

    async def scan_iter(self, match: str = "*", count: int = 200):  # noqa: ARG002
        for key in sorted(set(self.streams) | set(self.kv)):
            if fnmatch.fnmatch(key, match):
                yield key

    async def xinfo_groups(self, stream_key: str) -> list[dict[str, Any]]:
        if stream_key in self.error_streams:
            raise ResponseError("ERR simulated xinfo failure")
        if stream_key not in self.streams:
            raise ResponseError("ERR no such key")
        return [dict(g) for g in self.groups.get(stream_key, {}).values()]

    async def xinfo_consumers(self, stream_key: str, group_name: str) -> list[dict[str, Any]]:
        if stream_key not in self.groups or group_name not in self.groups[stream_key]:
            raise ResponseError("NOGROUP No such consumer group")
        return [dict(c) for c in self.consumers.get((stream_key, group_name), [])]

    async def xgroup_destroy(self, stream_key: str, group_name: str) -> int:
        self.destroyed_calls.append((stream_key, group_name))
        if stream_key in self.groups and group_name in self.groups[stream_key]:
            del self.groups[stream_key][group_name]
            self.consumers.pop((stream_key, group_name), None)
            return 1
        return 0

    async def xgroup_create(
        self,
        *,
        name: str,
        groupname: str,
        id: str = "$",
        mkstream: bool = True,
    ) -> bool:
        if name not in self.streams:
            if not mkstream:
                raise ResponseError("ERR no such key")
            self.streams[name] = []
        if groupname in self.groups.get(name, {}):
            raise ResponseError("BUSYGROUP Consumer Group name already exists")
        self.seed_stream_group(name, groupname, consumers=[], last_delivered_id=id)
        return True

    async def xadd(self, stream_key: str, fields: dict[str, str]) -> str:
        self._seq_counter += 1
        entry_id = f"{1_700_000_000_000 + self._seq_counter}-0"
        self.streams.setdefault(stream_key, []).append((entry_id, dict(fields)))
        return entry_id

    async def xreadgroup(
        self,
        *,
        groupname: str,
        consumername: str,
        streams: dict[str, str],
        count: int = 10,  # noqa: ARG002
    ) -> list[tuple[str, list[tuple[str, dict[str, str]]]]]:
        out: list[tuple[str, list[tuple[str, dict[str, str]]]]] = []
        for skey, _cursor in streams.items():
            if skey not in self.groups or groupname not in self.groups[skey]:
                raise ResponseError("NOGROUP No such consumer group")
            entries = self.streams.get(skey, [])
            if entries:
                self.consumers[(skey, groupname)] = [
                    {"name": consumername, "pending": 0, "idle": 0}
                ]
                self.groups[skey][groupname]["consumers"] = 1
                self.groups[skey][groupname]["last-delivered-id"] = entries[-1][0]
                out.append((skey, list(entries)))
        return out

    async def get(self, key: str) -> str | None:
        return self.kv.get(key)

    async def set(
        self,
        key: str,
        value: str,
        *,
        nx: bool = False,
        ex: int | None = None,  # noqa: ARG002
    ) -> bool:
        if nx and key in self.kv:
            return False
        self.kv[key] = value
        return True

    async def delete(self, *keys: str) -> int:
        removed = 0
        for key in keys:
            if key in self.kv:
                del self.kv[key]
                removed += 1
        return removed


@pytest.mark.asyncio
async def test_cleanup_destroys_stale_pod_groups_and_preserves_active_and_protected(
    caplog: pytest.LogCaptureFixture,
) -> None:
    redis = _FakeRedisStreams()
    t1 = uuid.uuid4()
    t2 = uuid.uuid4()
    stream_a = f"manta:events:tenant:{t1}"
    stream_b = f"tenant_stream:{t2}"

    # Stale pod group idle > 1h (all consumers >= 3,600,000ms) -> MUST BE DESTROYED
    redis.seed_stream_group(
        stream_a,
        "pod-dead-1",
        consumers=[
            {"name": "c1", "pending": 2, "idle": DEFAULT_IDLE_THRESHOLD_MS + 60_000},
            {"name": "c2", "pending": 0, "idle": DEFAULT_IDLE_THRESHOLD_MS + 120_000},
        ],
        pending=2,
    )
    # Active pod group (one consumer idle 5s, one idle 2h) -> MUST BE PRESERVED
    redis.seed_stream_group(
        stream_a,
        "pod-live-1",
        consumers=[
            {"name": "c1", "pending": 0, "idle": 5_000},
            {"name": "c2", "pending": 0, "idle": DEFAULT_IDLE_THRESHOLD_MS * 2},
        ],
    )
    # Stale pod group on tenant_stream:* -> MUST BE DESTROYED
    redis.seed_stream_group(
        stream_b,
        "pod-dead-2",
        consumers=[{"name": "c1", "pending": 0, "idle": DEFAULT_IDLE_THRESHOLD_MS + 1}],
    )
    # Durable notification-consumers group idle > 1h -> MUST BE PRESERVED
    redis.seed_stream_group(
        stream_b,
        "notification-consumers",
        consumers=[{"name": "notifier-1", "pending": 0, "idle": DEFAULT_IDLE_THRESHOLD_MS * 5}],
    )

    with caplog.at_level(logging.INFO, logger="app.ws.group_cleanup"):
        result = await cleanup_orphaned_consumer_groups(redis)

    assert result.streams_scanned == 2
    assert result.groups_inspected == 4
    assert result.groups_destroyed == 2
    assert result.groups_preserved == 1
    assert result.protected_skipped == 1
    assert result.errors == 0

    destroyed_pairs = {(rec.stream_key, rec.group_name) for rec in result.destroyed}
    assert destroyed_pairs == {(stream_a, "pod-dead-1"), (stream_b, "pod-dead-2")}
    assert "pod-dead-1" not in redis.groups[stream_a]
    assert "pod-live-1" in redis.groups[stream_a]
    assert "pod-dead-2" not in redis.groups[stream_b]
    assert "notification-consumers" in redis.groups[stream_b]

    destroyed_logs = [
        rec for rec in caplog.records if getattr(rec, "event", None) == "ws_group_cleanup_destroyed"
    ]
    assert len(destroyed_logs) == 2
    assert any(getattr(rec, "group_name", None) == "pod-dead-1" for rec in destroyed_logs)


@pytest.mark.asyncio
async def test_zero_consumer_group_uses_last_delivered_id_or_empty_grace_window() -> None:
    redis = _FakeRedisStreams()
    now_ms = 1_700_010_000_000
    stream_key = f"manta:events:tenant:{uuid.uuid4()}"

    # Group with 0 consumers whose last-delivered-id is 2h old -> destroyed immediately
    stale_delivered_id = f"{now_ms - (2 * 3_600_000)}-0"
    redis.seed_stream_group(
        stream_key,
        "pod-old-delivered",
        consumers=[],
        last_delivered_id=stale_delivered_id,
    )
    # Brand-new 0-consumer group at 0-0 -> grace window first, destroyed only after > 1h
    redis.seed_stream_group(
        stream_key,
        "pod-fresh-empty",
        consumers=[],
        last_delivered_id="0-0",
    )

    res1 = await cleanup_orphaned_consumer_groups(redis, now_ms=now_ms)
    assert res1.groups_destroyed == 1
    assert "pod-old-delivered" not in redis.groups[stream_key]
    assert "pod-fresh-empty" in redis.groups[stream_key]

    # 30 minutes later: still within 1h grace window -> preserved
    res2 = await cleanup_orphaned_consumer_groups(redis, now_ms=now_ms + 1_800_000)
    assert res2.groups_destroyed == 0
    assert "pod-fresh-empty" in redis.groups[stream_key]

    # 61 minutes later: > 1h idle with 0 consumers -> destroyed
    res3 = await cleanup_orphaned_consumer_groups(redis, now_ms=now_ms + 3_660_000)
    assert res3.groups_destroyed == 1
    assert "pod-fresh-empty" not in redis.groups[stream_key]


@pytest.mark.asyncio
async def test_pod_restart_after_cleanup_recreates_consumer_group_cleanly() -> None:
    redis = _FakeRedisStreams()
    stream_key = f"manta:events:tenant:{uuid.uuid4()}"
    pod_group = "ws-pod-restarted-1"

    created = await ensure_pod_consumer_group(redis, stream_key, pod_group, start_id="$")
    assert created is True
    assert (await ensure_pod_consumer_group(redis, stream_key, pod_group, start_id="$")) is False

    # Simulate pod dying for 2h -> hourly cleanup destroys the orphaned group
    redis.groups[stream_key][pod_group]["consumers"] = 1
    redis.consumers[(stream_key, pod_group)] = [
        {"name": "pod-worker", "pending": 0, "idle": 7_200_000}
    ]
    res = await cleanup_orphaned_consumer_groups(redis)
    assert res.groups_destroyed == 1
    assert pod_group not in redis.groups[stream_key]

    # Pod restarts and recreates its group cleanly, then consumes new events
    recreated = await ensure_pod_consumer_group(redis, stream_key, pod_group, start_id="$")
    assert recreated is True
    entry_id = await redis.xadd(stream_key, {"event_type": "risk.detected", "payload": "{}"})
    batches = await redis.xreadgroup(
        groupname=pod_group,
        consumername="pod-worker-restarted",
        streams={stream_key: ">"},
    )
    assert len(batches) == 1
    assert batches[0][1][0][0] == entry_id


@pytest.mark.asyncio
async def test_cleanup_isolates_per_stream_errors_and_discovers_patterns() -> None:
    redis = _FakeRedisStreams()
    bad_stream = f"manta:events:tenant:{uuid.uuid4()}"
    good_stream = f"manta:events:tenant:{uuid.uuid4()}"
    unrelated_stream = "other:stream:1"

    redis.seed_stream_group(bad_stream, "pod-bad", consumers=[{"idle": 9_999_999}])
    redis.error_streams.add(bad_stream)
    redis.seed_stream_group(good_stream, "pod-good-stale", consumers=[{"idle": 9_999_999}])
    redis.seed_stream_group(unrelated_stream, "pod-unrelated", consumers=[{"idle": 9_999_999}])

    discovered = await discover_tenant_stream_keys(redis)
    assert set(discovered) == {bad_stream, good_stream}
    assert unrelated_stream not in discovered

    res = await cleanup_orphaned_consumer_groups(redis)
    assert res.errors == 1
    assert res.groups_destroyed == 1
    assert "pod-good-stale" not in redis.groups[good_stream]
    assert "pod-unrelated" in redis.groups[unrelated_stream]


@pytest.mark.asyncio
async def test_worker_hourly_arq_cron_dispatch_and_daemon_lock() -> None:
    # 1. Hourly cron job registered on WorkerSettings
    cron_by_name = {job.name: job for job in WorkerSettings.cron_jobs}
    assert WS_GROUP_CLEANUP_CRON_NAME in cron_by_name
    cleanup_cron = cron_by_name[WS_GROUP_CLEANUP_CRON_NAME]
    assert cleanup_cron.minute == {0}
    assert cleanup_cron.unique is True
    assert run_ws_group_cleanup_arq in WorkerSettings.functions
    assert "notification-consumers" in PROTECTED_CONSUMER_GROUPS

    # 2. ARQ job dispatch + cron entrypoint
    redis = _FakeRedisStreams()
    stream_key = f"manta:events:tenant:{uuid.uuid4()}"
    redis.seed_stream_group(stream_key, "pod-stale", consumers=[{"idle": 4_000_000}])

    cron_res = await run_group_cleanup_cron({"redis": redis})
    assert cron_res["groups_destroyed"] == 1

    redis.seed_stream_group(stream_key, "pod-stale-2", consumers=[{"idle": 4_000_000}])
    dispatched = await dispatch_worker_job(
        {"job_type": "ws.group_cleanup", "payload": {"redis": redis}}
    )
    assert dispatched["groups_destroyed"] == 1

    # 3. Daemon loop respects distributed NX lock
    redis.seed_stream_group(stream_key, "pod-stale-3", consumers=[{"idle": 4_000_000}])
    await redis.set(WS_GROUP_CLEANUP_LOCK_KEY, "other-worker", nx=True, ex=60)
    stop_event = asyncio.Event()
    ticks = await run_group_cleanup_loop(
        stop_event,
        interval_seconds=0.0,
        redis=redis,
        worker_id="this-worker",
        max_iterations=1,
        run_immediately=True,
    )
    assert ticks == 1
    # Lock was held by other-worker, so pod-stale-3 was not touched by this replica
    assert "pod-stale-3" in redis.groups[stream_key]
