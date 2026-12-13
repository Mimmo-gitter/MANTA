"""
TASK-404-2 (SCRUM-609 / US-75): Redis Streams Integration Tests for
Dead-Pod Consumer Group Cleanup, Live-Pod Safety & Pod Restart Recovery.

Includes:
1. Live Redis/Valkey integration tests (`XADD`, `XGROUP CREATE`, `XREADGROUP`,
   `XINFO GROUPS`, `XINFO CONSUMERS`, `XGROUP DESTROY`) against `settings.REDIS_URL`
   (runs in CI with Valkey 7; skips cleanly when local Redis is unreachable).
2. Deterministic 1-hour (`3,600,000 ms`) simulation tests verifying full cleanup,
   structured logging, active/protected group safety, and pod restart recovery
   even when no local Redis daemon is running.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
import logging
import uuid

import pytest
import pytest_asyncio
import redis.asyncio as aioredis
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import ResponseError

from app.config import settings
from app.ws.group_cleanup import (
    DEFAULT_IDLE_THRESHOLD_MS,
    EMPTY_GROUP_SEEN_PREFIX,
    PROTECTED_CONSUMER_GROUPS,
    WS_GROUP_CLEANUP_LOCK_KEY,
    cleanup_orphaned_consumer_groups,
    ensure_pod_consumer_group,
    run_group_cleanup_loop,
)
from tests.test_ws_group_cleanup import _FakeRedisStreams


@pytest_asyncio.fixture
async def live_redis() -> AsyncIterator[aioredis.Redis]:
    """Yield a live async Redis/Valkey client or skip if unreachable."""
    client = aioredis.from_url(settings.REDIS_URL, decode_responses=True)
    try:
        await asyncio.wait_for(client.ping(), timeout=1.5)
    except (RedisConnectionError, OSError, TimeoutError) as exc:
        await client.aclose()
        pytest.skip(f"Redis/Valkey not reachable at {settings.REDIS_URL}: {exc}")

    created_keys: list[str] = []
    client._test_created_keys = created_keys  # type: ignore[attr-defined]
    try:
        yield client
    finally:
        if created_keys:
            await client.delete(*created_keys)
        await client.aclose()


# ---------------------------------------------------------------------------
# 1. Live Redis / Valkey Streams Integration Tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_live_redis_orphaned_group_cleanup_and_logs(
    live_redis: aioredis.Redis,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Real Redis Streams: dead pod group idle > threshold is destroyed & logged."""
    run_id = uuid.uuid4().hex[:8]
    stream_a = f"manta:events:tenant:it-{run_id}-a"
    stream_b = f"tenant_stream:it-{run_id}-b"
    dead_group_a = f"pod-dead-{run_id}-a"
    dead_group_b = f"pod-dead-{run_id}-b"

    live_redis._test_created_keys.extend(  # type: ignore[attr-defined]
        [
            stream_a,
            stream_b,
            f"{EMPTY_GROUP_SEEN_PREFIX}{stream_a}:{dead_group_a}",
            f"{EMPTY_GROUP_SEEN_PREFIX}{stream_b}:{dead_group_b}",
        ]
    )

    await live_redis.xadd(stream_a, {"event_type": "deployment.failed", "run": run_id})
    await live_redis.xadd(stream_b, {"event_type": "risk.detected", "run": run_id})

    assert await ensure_pod_consumer_group(live_redis, stream_a, dead_group_a, start_id="0")
    assert await ensure_pod_consumer_group(live_redis, stream_b, dead_group_b, start_id="0")

    # Register consumers via XREADGROUP (leave one pending on stream_a)
    await live_redis.xreadgroup(
        groupname=dead_group_a,
        consumername="dead-consumer-1",
        streams={stream_a: ">"},
        count=1,
    )
    await live_redis.xreadgroup(
        groupname=dead_group_b,
        consumername="dead-consumer-2",
        streams={stream_b: ">"},
        count=1,
    )

    # Wait past short integration idle threshold (60 ms)
    await asyncio.sleep(0.09)

    with caplog.at_level(logging.INFO, logger="app.ws.group_cleanup"):
        result = await cleanup_orphaned_consumer_groups(
            live_redis,
            stream_patterns=(f"manta:events:tenant:it-{run_id}-*", f"tenant_stream:it-{run_id}-*"),
            idle_threshold_ms=50,
        )

    assert result.streams_scanned == 2
    assert result.groups_inspected == 2
    assert result.groups_destroyed == 2
    assert result.errors == 0

    destroyed_pairs = {(rec.stream_key, rec.group_name) for rec in result.destroyed}
    assert destroyed_pairs == {(stream_a, dead_group_a), (stream_b, dead_group_b)}

    groups_a = {g["name"] for g in await live_redis.xinfo_groups(stream_a)}
    groups_b = {g["name"] for g in await live_redis.xinfo_groups(stream_b)}
    assert dead_group_a not in groups_a
    assert dead_group_b not in groups_b

    destroyed_logs = [
        rec for rec in caplog.records if getattr(rec, "event", None) == "ws_group_cleanup_destroyed"
    ]
    completed_logs = [
        rec for rec in caplog.records if getattr(rec, "event", None) == "ws_group_cleanup_completed"
    ]
    assert len(destroyed_logs) == 2
    assert len(completed_logs) == 1
    assert getattr(completed_logs[0], "groups_destroyed", None) == 2


@pytest.mark.asyncio
async def test_live_redis_live_pod_and_protected_group_safety(
    live_redis: aioredis.Redis,
) -> None:
    """Real Redis Streams: active pod and durable service groups are never destroyed."""
    run_id = uuid.uuid4().hex[:8]
    stream_key = f"tenant_stream:it-safety-{run_id}"
    dead_group = f"pod-dead-{run_id}"
    live_group = f"pod-live-{run_id}"

    live_redis._test_created_keys.append(stream_key)  # type: ignore[attr-defined]

    await live_redis.xadd(stream_key, {"event_type": "seed", "run": run_id})
    await ensure_pod_consumer_group(live_redis, stream_key, dead_group, start_id="0")
    await ensure_pod_consumer_group(live_redis, stream_key, live_group, start_id="0")
    for protected in PROTECTED_CONSUMER_GROUPS:
        await ensure_pod_consumer_group(live_redis, stream_key, protected, start_id="0")
        await live_redis.xreadgroup(
            groupname=protected,
            consumername=f"{protected}-worker",
            streams={stream_key: ">"},
            count=1,
        )

    # Dead pod reads once, then goes idle
    await live_redis.xreadgroup(
        groupname=dead_group,
        consumername="dead-worker",
        streams={stream_key: ">"},
        count=1,
    )
    await asyncio.sleep(0.18)

    # Active pod reads fresh event right before cleanup (idle < 120 ms)
    await live_redis.xadd(stream_key, {"event_type": "fresh", "run": run_id})
    await live_redis.xreadgroup(
        groupname=live_group,
        consumername="live-worker",
        streams={stream_key: ">"},
        count=10,
    )

    result = await cleanup_orphaned_consumer_groups(
        live_redis,
        stream_patterns=(f"tenant_stream:it-safety-{run_id}",),
        idle_threshold_ms=120,
    )

    assert result.groups_destroyed == 1
    assert result.groups_preserved == 1
    assert result.protected_skipped == len(PROTECTED_CONSUMER_GROUPS)
    assert result.errors == 0

    remaining_groups = {g["name"] for g in await live_redis.xinfo_groups(stream_key)}
    assert dead_group not in remaining_groups
    assert live_group in remaining_groups
    for protected in PROTECTED_CONSUMER_GROUPS:
        assert protected in remaining_groups


@pytest.mark.asyncio
async def test_live_redis_pod_restart_recreates_group_and_reads_new_events(
    live_redis: aioredis.Redis,
) -> None:
    """Real Redis Streams: restarted pod recreates destroyed group cleanly & reads XADD."""
    run_id = uuid.uuid4().hex[:8]
    stream_key = f"manta:events:tenant:it-restart-{run_id}"
    pod_group = f"ws-pod-{run_id}"

    live_redis._test_created_keys.append(stream_key)  # type: ignore[attr-defined]

    # Initial pod startup
    assert await ensure_pod_consumer_group(live_redis, stream_key, pod_group, start_id="$") is True
    assert await ensure_pod_consumer_group(live_redis, stream_key, pod_group, start_id="$") is False

    await live_redis.xadd(stream_key, {"event_type": "before.crash", "run": run_id})
    initial_batch = await live_redis.xreadgroup(
        groupname=pod_group,
        consumername="pod-instance-1",
        streams={stream_key: ">"},
        count=10,
    )
    assert len(initial_batch) == 1

    # Simulate pod death > idle threshold -> cleanup destroys group
    await asyncio.sleep(0.09)
    res = await cleanup_orphaned_consumer_groups(
        live_redis,
        stream_patterns=(f"manta:events:tenant:it-restart-{run_id}",),
        idle_threshold_ms=50,
    )
    assert res.groups_destroyed == 1

    with pytest.raises(ResponseError, match="NOGROUP"):
        await live_redis.xreadgroup(
            groupname=pod_group,
            consumername="pod-instance-2",
            streams={stream_key: ">"},
            count=10,
        )

    # Pod restarts -> idempotently recreates group & consumes subsequent events
    assert await ensure_pod_consumer_group(live_redis, stream_key, pod_group, start_id="$") is True
    new_entry_id = await live_redis.xadd(
        stream_key,
        {"event_type": "after.restart", "run": run_id},
    )
    restarted_batch = await live_redis.xreadgroup(
        groupname=pod_group,
        consumername="pod-instance-2",
        streams={stream_key: ">"},
        count=10,
    )
    assert len(restarted_batch) == 1
    assert restarted_batch[0][1][0][0] == new_entry_id
    assert restarted_batch[0][1][0][1]["event_type"] == "after.restart"


@pytest.mark.asyncio
async def test_live_redis_wrongtype_and_distributed_lock(
    live_redis: aioredis.Redis,
) -> None:
    """Real Redis: WRONGTYPE key is skipped cleanly & NX lock prevents duplicate sweep."""
    run_id = uuid.uuid4().hex[:8]
    wrongtype_key = f"tenant_stream:it-wrongtype-{run_id}"
    stream_key = f"tenant_stream:it-lock-{run_id}"
    pod_group = f"pod-lock-{run_id}"
    lock_held_before = await live_redis.get(WS_GROUP_CLEANUP_LOCK_KEY)

    live_redis._test_created_keys.extend([wrongtype_key, stream_key])  # type: ignore[attr-defined]
    if lock_held_before is None:
        live_redis._test_created_keys.append(WS_GROUP_CLEANUP_LOCK_KEY)  # type: ignore[attr-defined]

    await live_redis.set(wrongtype_key, "not-a-stream")
    await live_redis.xadd(stream_key, {"event_type": "seed"})
    await ensure_pod_consumer_group(live_redis, stream_key, pod_group, start_id="0")
    await live_redis.xreadgroup(
        groupname=pod_group,
        consumername="worker-1",
        streams={stream_key: ">"},
        count=1,
    )
    await asyncio.sleep(0.08)

    # Hold distributed lock as another worker
    await live_redis.set(WS_GROUP_CLEANUP_LOCK_KEY, "other-worker", ex=30)
    stop_event = asyncio.Event()
    ticks = await run_group_cleanup_loop(
        stop_event,
        interval_seconds=0.0,
        redis=live_redis,
        worker_id="replica-2",
        max_iterations=1,
        run_immediately=True,
    )
    assert ticks == 1
    assert pod_group in {g["name"] for g in await live_redis.xinfo_groups(stream_key)}

    # Direct sweep skips WRONGTYPE cleanly and destroys stale group
    res = await cleanup_orphaned_consumer_groups(
        live_redis,
        stream_patterns=(f"tenant_stream:it-wrongtype-{run_id}", f"tenant_stream:it-lock-{run_id}"),
        idle_threshold_ms=50,
    )
    assert res.errors == 0
    assert res.groups_destroyed == 1


# ---------------------------------------------------------------------------
# 2. Deterministic 1-Hour (3,600,000 ms) Simulation Integration Tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_integration_orphaned_group_cleanup_and_structured_logs(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Verify >1h idle orphaned groups are destroyed with full structured log fields."""
    redis = _FakeRedisStreams()
    t1 = uuid.uuid4()
    t2 = uuid.uuid4()
    stream_a = f"manta:events:tenant:{t1}"
    stream_b = f"tenant_stream:{t2}"

    redis.seed_stream_group(
        stream_a,
        "pod-dead-1h-plus",
        consumers=[
            {"name": "c1", "pending": 3, "idle": DEFAULT_IDLE_THRESHOLD_MS + 60_000},
            {"name": "c2", "pending": 1, "idle": DEFAULT_IDLE_THRESHOLD_MS + 120_000},
        ],
        pending=4,
    )
    redis.seed_stream_group(
        stream_b,
        "pod-dead-zero-consumers",
        consumers=[],
        last_delivered_id=f"{1_700_000_000_000 - (2 * DEFAULT_IDLE_THRESHOLD_MS)}-0",
    )

    # First sweep: pod-dead-1h-plus is destroyed immediately; 0-consumer group enters grace window
    with caplog.at_level(logging.INFO, logger="app.ws.group_cleanup"):
        result_first = await cleanup_orphaned_consumer_groups(redis, now_ms=1_700_000_000_000)

    assert result_first.groups_destroyed == 1
    assert result_first.groups_preserved == 1
    assert result_first.errors == 0
    assert "pod-dead-zero-consumers" in redis.groups[stream_b]

    # Second sweep > 1h later: 0-consumer group exceeds grace window and is destroyed
    with caplog.at_level(logging.INFO, logger="app.ws.group_cleanup"):
        result_second = await cleanup_orphaned_consumer_groups(
            redis,
            now_ms=1_700_000_000_000 + DEFAULT_IDLE_THRESHOLD_MS + 1_000,
        )

    assert result_second.groups_destroyed == 1
    assert result_second.errors == 0
    assert "pod-dead-zero-consumers" not in redis.groups[stream_b]

    destroyed_logs = [
        rec for rec in caplog.records if getattr(rec, "event", None) == "ws_group_cleanup_destroyed"
    ]
    completed_logs = [
        rec for rec in caplog.records if getattr(rec, "event", None) == "ws_group_cleanup_completed"
    ]
    assert len(destroyed_logs) == 2
    assert len(completed_logs) == 2
    assert any(
        getattr(rec, "group_name", None) == "pod-dead-1h-plus"
        and getattr(rec, "pending_count", None) == 4
        for rec in destroyed_logs
    )
    assert any(
        getattr(rec, "group_name", None) == "pod-dead-zero-consumers"
        and getattr(rec, "reason", None) == "zero_consumers_idle_exceeded"
        for rec in destroyed_logs
    )


@pytest.mark.asyncio
async def test_integration_live_pod_safety_and_protected_groups() -> None:
    """Verify active pods (<1h idle), grace-window empty groups, and durable groups survive."""
    redis = _FakeRedisStreams()
    now_ms = 1_700_010_000_000
    stream_key = f"tenant_stream:{uuid.uuid4()}"

    redis.seed_stream_group(
        stream_key,
        "pod-live-mixed",
        consumers=[
            {"name": "active-c", "pending": 0, "idle": 15_000},
            {"name": "old-c", "pending": 0, "idle": DEFAULT_IDLE_THRESHOLD_MS * 3},
        ],
    )
    redis.seed_stream_group(
        stream_key,
        "pod-fresh-empty",
        consumers=[],
        last_delivered_id="0-0",
    )
    for protected in PROTECTED_CONSUMER_GROUPS:
        redis.seed_stream_group(
            stream_key,
            protected,
            consumers=[{"name": "svc-1", "pending": 0, "idle": DEFAULT_IDLE_THRESHOLD_MS * 10}],
        )

    res = await cleanup_orphaned_consumer_groups(redis, now_ms=now_ms)
    assert res.groups_destroyed == 0
    assert res.groups_preserved == 2
    assert res.protected_skipped == len(PROTECTED_CONSUMER_GROUPS)
    assert "pod-live-mixed" in redis.groups[stream_key]
    assert "pod-fresh-empty" in redis.groups[stream_key]
    for protected in PROTECTED_CONSUMER_GROUPS:
        assert protected in redis.groups[stream_key]


@pytest.mark.asyncio
async def test_integration_pod_restart_recreates_group_and_consumes_events() -> None:
    """Verify pod restart after 1h cleanup recreates consumer group & resumes XREADGROUP."""
    redis = _FakeRedisStreams()
    stream_key = f"manta:events:tenant:{uuid.uuid4()}"
    pod_group = "ws-pod-restart-e2e"

    assert await ensure_pod_consumer_group(redis, stream_key, pod_group, start_id="$") is True
    redis.groups[stream_key][pod_group]["consumers"] = 1
    redis.consumers[(stream_key, pod_group)] = [
        {"name": "worker-1", "pending": 0, "idle": DEFAULT_IDLE_THRESHOLD_MS + 1_000}
    ]

    res = await cleanup_orphaned_consumer_groups(redis)
    assert res.groups_destroyed == 1
    assert pod_group not in redis.groups[stream_key]

    assert await ensure_pod_consumer_group(redis, stream_key, pod_group, start_id="$") is True
    entry_id = await redis.xadd(stream_key, {"event_type": "incident.spike", "severity": "high"})
    batches = await redis.xreadgroup(
        groupname=pod_group,
        consumername="worker-restarted",
        streams={stream_key: ">"},
    )
    assert len(batches) == 1
    assert batches[0][1][0][0] == entry_id


@pytest.mark.asyncio
async def test_integration_distributed_lock_and_wrongtype_isolation() -> None:
    """Verify NX lock prevents concurrent sweep and per-stream errors do not halt cleanup."""
    redis = _FakeRedisStreams()
    bad_stream = f"tenant_stream:{uuid.uuid4()}"
    good_stream = f"tenant_stream:{uuid.uuid4()}"
    redis.seed_stream_group(bad_stream, "pod-bad", consumers=[{"idle": 5_000_000}])
    redis.error_streams.add(bad_stream)
    redis.seed_stream_group(good_stream, "pod-good", consumers=[{"idle": 5_000_000}])

    await redis.set(WS_GROUP_CLEANUP_LOCK_KEY, "other-replica", nx=True, ex=60)
    ticks = await run_group_cleanup_loop(
        asyncio.Event(),
        interval_seconds=0.0,
        redis=redis,
        worker_id="replica-1",
        max_iterations=1,
        run_immediately=True,
    )
    assert ticks == 1
    assert "pod-good" in redis.groups[good_stream]

    res = await cleanup_orphaned_consumer_groups(redis)
    assert res.errors == 1
    assert res.groups_destroyed == 1
    assert "pod-good" not in redis.groups[good_stream]
