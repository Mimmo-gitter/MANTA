"""
TASK-404-1 (SCRUM-608): Automated Tests for Hourly Redis Streams Orphaned Consumer Group Cleanup.
"""

from __future__ import annotations

import asyncio
import fnmatch
import json
import logging
from typing import Any
import uuid

import pytest
from redis.exceptions import ResponseError

from app.ws.gateway import WebSocketGatewayManager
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
        entries = self.streams.get(name, [])
        resolved_last_id = (entries[-1][0] if entries else "0-0") if id == "$" else id
        self.seed_stream_group(name, groupname, consumers=[], last_delivered_id=resolved_last_id)
        return True

    async def xadd(self, stream_key: str, fields: dict[str, str]) -> str:
        self._seq_counter += 1
        entry_id = f"{1_700_000_000_000 + self._seq_counter}-0"
        self.streams.setdefault(stream_key, []).append((entry_id, dict(fields)))
        return entry_id

    async def xrevrange(
        self,
        stream_key: str,
        max_id: str = "+",  # noqa: ARG002
        min_id: str = "-",  # noqa: ARG002
        count: int | None = None,
    ) -> list[tuple[str, dict[str, str]]]:
        entries = list(reversed(self.streams.get(stream_key, [])))
        return entries[:count] if count is not None else entries

    async def xreadgroup(
        self,
        *,
        groupname: str,
        consumername: str,
        streams: dict[str, str],
        count: int = 10,
        block: int | None = None,  # noqa: ARG002
    ) -> list[tuple[str, list[tuple[str, dict[str, str]]]]]:
        out: list[tuple[str, list[tuple[str, dict[str, str]]]]] = []
        for skey, _cursor in streams.items():
            if skey not in self.groups or groupname not in self.groups[skey]:
                raise ResponseError("NOGROUP No such consumer group")
            last_id = self.groups[skey][groupname]["last-delivered-id"]
            entries = self.streams.get(skey, [])
            if last_id in {"0", "0-0"}:
                unread = list(entries)
            else:
                last_tuple = tuple(int(p) for p in last_id.split("-", 1))
                unread = [
                    (eid, flds)
                    for eid, flds in entries
                    if tuple(int(p) for p in eid.split("-", 1)) > last_tuple
                ]
            unread = unread[:count]
            self.consumers[(skey, groupname)] = [
                {"name": consumername, "pending": len(unread), "idle": 0}
            ]
            self.groups[skey][groupname]["consumers"] = 1
            if unread:
                self.groups[skey][groupname]["last-delivered-id"] = unread[-1][0]
                self.groups[skey][groupname]["pending"] += len(unread)
                out.append((skey, unread))
        return out

    async def xack(self, stream_key: str, group_name: str, *entry_ids: str) -> int:
        if stream_key in self.groups and group_name in self.groups[stream_key]:
            grp = self.groups[stream_key][group_name]
            grp["pending"] = max(0, grp["pending"] - len(entry_ids))
            return len(entry_ids)
        return 0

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
async def test_fresh_zero_consumer_group_on_quiet_stream_enters_grace_window() -> None:
    """Bug 1 regression: fresh 0-consumer group (start_id='$') on a quiet stream (>1h old entry)
    must NOT be prematurely destroyed during its initial 1h grace window."""
    redis = _FakeRedisStreams()
    now_ms = 1_700_010_000_000
    stream_key = f"manta:events:tenant:{uuid.uuid4()}"

    # Quiet stream whose latest entry is 2 hours old -> XGROUP CREATE ... $ sets last-delivered-id to 2h ago
    stale_entry_id = f"{now_ms - (2 * 3_600_000)}-0"
    redis.streams[stream_key] = [(stale_entry_id, {"event_type": "risk.detected", "payload": "{}"})]

    # 1. Group created via ensure_pod_consumer_group(start_id="$") seeds empty_seen at now_ms
    created = await ensure_pod_consumer_group(
        redis, stream_key, "pod-quiet-new", start_id="$", now_ms=now_ms
    )
    assert created is True
    assert redis.groups[stream_key]["pod-quiet-new"]["last-delivered-id"] == stale_entry_id

    # 2. Raw 0-consumer group created externally with 2h-old last-delivered-id (no empty_seen yet)
    redis.seed_stream_group(
        stream_key,
        "pod-raw-empty",
        consumers=[],
        last_delivered_id=stale_entry_id,
    )

    # First sweep: BOTH groups must be preserved (within 1h grace window)
    res1 = await cleanup_orphaned_consumer_groups(redis, now_ms=now_ms + 60_000)
    assert res1.groups_destroyed == 0
    assert "pod-quiet-new" in redis.groups[stream_key]
    assert "pod-raw-empty" in redis.groups[stream_key]

    # Exactly 1h after creation (elapsed == 3,600,000ms): still preserved (strict > 1h)
    res2 = await cleanup_orphaned_consumer_groups(redis, now_ms=now_ms + DEFAULT_IDLE_THRESHOLD_MS)
    assert res2.groups_destroyed == 0
    assert "pod-quiet-new" in redis.groups[stream_key]

    # Strictly > 1h after creation (elapsed == 3,600,001ms): pod-quiet-new destroyed
    res3 = await cleanup_orphaned_consumer_groups(
        redis, now_ms=now_ms + DEFAULT_IDLE_THRESHOLD_MS + 1
    )
    assert res3.groups_destroyed == 1
    assert "pod-quiet-new" not in redis.groups[stream_key]
    # pod-raw-empty was first seen at now_ms + 60_000, so destroyed once > 1h from then
    assert "pod-raw-empty" in redis.groups[stream_key]

    res4 = await cleanup_orphaned_consumer_groups(
        redis, now_ms=now_ms + 60_000 + DEFAULT_IDLE_THRESHOLD_MS + 1
    )
    assert res4.groups_destroyed == 1
    assert "pod-raw-empty" not in redis.groups[stream_key]


@pytest.mark.asyncio
async def test_exact_1h_boundary_and_multi_pattern_scan_fairness() -> None:
    """Problem 3 regressions: strict > 1h boundary (3,600,000 preserved, 3,600,001 destroyed)
    and round-robin discover_tenant_stream_keys() fairness across patterns."""
    redis = _FakeRedisStreams()
    stream_key = f"manta:events:tenant:{uuid.uuid4()}"

    # Consumer at exactly 3,600,000ms must be preserved; 3,600,001ms must be destroyed
    redis.seed_stream_group(
        stream_key,
        "pod-exact-1h",
        consumers=[{"name": "c1", "pending": 0, "idle": DEFAULT_IDLE_THRESHOLD_MS}],
    )
    redis.seed_stream_group(
        stream_key,
        "pod-over-1h",
        consumers=[{"name": "c1", "pending": 0, "idle": DEFAULT_IDLE_THRESHOLD_MS + 1}],
    )

    res = await cleanup_orphaned_consumer_groups(redis)
    assert res.groups_destroyed == 1
    assert "pod-exact-1h" in redis.groups[stream_key]
    assert "pod-over-1h" not in redis.groups[stream_key]

    # Multi-pattern scan_limit fairness: 15 manta:events:tenant:* + 5 tenant_stream:* with limit=10
    fair_redis = _FakeRedisStreams()
    for idx in range(15):
        fair_redis.streams[f"manta:events:tenant:t-{idx:02d}"] = []
    for idx in range(5):
        fair_redis.streams[f"tenant_stream:t-{idx:02d}"] = []

    discovered = await discover_tenant_stream_keys(fair_redis, scan_limit=10)
    assert len(discovered) == 10
    assert sum(1 for k in discovered if k.startswith("manta:events:tenant:")) == 5
    assert sum(1 for k in discovered if k.startswith("tenant_stream:")) == 5


@pytest.mark.asyncio
async def test_websocket_gateway_registers_reads_xreadgroup_and_recovers_nogroup() -> None:
    """Bug 2 regression: WebSocketGatewayManager creates ws-pod-* consumer groups, consumes via
    XREADGROUP + XACK, stays protected from cleanup while live, and recovers cleanly from NOGROUP."""
    redis = _FakeRedisStreams()
    tenant_id = uuid.uuid4()
    stream_key = f"tenant_stream:{tenant_id}"

    sent_frames: list[dict[str, Any]] = []

    class _FakeSocket:
        async def send_text(self, text: str) -> None:
            sent_frames.append(json.loads(text))

    ws = _FakeSocket()
    gateway = WebSocketGatewayManager(redis_client=redis, pod_id="pod-test-1", xread_block_ms=10)
    try:
        await gateway.register_subscriber(tenant_id, ws, initial_cursor="0-0")
        assert gateway.consumer_group_name in redis.groups[stream_key]

        # Publish event -> pump_tenant_once reads via XREADGROUP + XACKs
        await redis.xadd(
            stream_key,
            {
                "event_id": str(uuid.uuid4()),
                "event_type": "risk.detected",
                "tenant_id": str(tenant_id),
                "payload": json.dumps({"summary": "first"}),
            },
        )
        delivered = await gateway.pump_tenant_once(tenant_id, block_ms=0)
        assert delivered == 1
        assert len(sent_frames) == 1
        assert sent_frames[0]["data"]["summary"] == "first"
        assert redis.groups[stream_key][gateway.consumer_group_name]["pending"] == 0

        # Active pod group (idle == 0) is preserved by cleanup
        cleanup_res = await cleanup_orphaned_consumer_groups(redis)
        assert cleanup_res.groups_destroyed == 0
        assert gateway.consumer_group_name in redis.groups[stream_key]

        # Simulate external group destruction -> pump_tenant_once auto-recovers from NOGROUP
        await redis.xgroup_destroy(stream_key, gateway.consumer_group_name)
        assert gateway.consumer_group_name not in redis.groups[stream_key]

        await redis.xadd(
            stream_key,
            {
                "event_id": str(uuid.uuid4()),
                "event_type": "risk.detected",
                "tenant_id": str(tenant_id),
                "payload": json.dumps({"summary": "recovered"}),
            },
        )
        delivered_after = await gateway.pump_tenant_once(tenant_id, block_ms=0)
        assert delivered_after == 1
        assert gateway.consumer_group_name in redis.groups[stream_key]
        assert sent_frames[-1]["data"]["summary"] == "recovered"
    finally:
        await gateway.shutdown()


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
