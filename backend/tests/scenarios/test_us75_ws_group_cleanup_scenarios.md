# US-75: Redis Streams Dead-Pod Consumer Group Cleanup, Live-Pod Safety & Pod Restart Recovery Scenarios

**Task:** `SCRUM-609` (`TASK-404-2`: Write scenarios & pytest Redis Streams integration tests for dead-pod cleanup, live-pod safety & pod restart)  
**Parent Story:** `SCRUM-607` (`STORY-404` — `US-75`: Redis Streams Orphaned Consumer Group Cleanup)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.50 SP (`1h` / `60m`)  
**Target Modules:** [`backend/app/ws/group_cleanup.py`](../../app/ws/group_cleanup.py), [`backend/workers/worker.py`](../../workers/worker.py), [`backend/app/config.py`](../../app/config.py)  
**Authoritative Test Suites:** [`backend/tests/test_ws_group_cleanup_integration.py`](../test_ws_group_cleanup_integration.py), [`backend/tests/test_ws_group_cleanup.py`](../test_ws_group_cleanup.py)

---

## 1. Objective & Scope

Validate that the hourly Redis Streams orphaned consumer group cleanup job (`cleanup_orphaned_consumer_groups`, `run_group_cleanup_cron`, `run_group_cleanup_loop`) and pod startup helper (`ensure_pod_consumer_group`):
1. **Orphaned Group Deletion (>1h Idle):** Discovers per-tenant Redis Streams (`manta:events:tenant:*`, `tenant_stream:*`) via bounded `SCAN` (`discover_tenant_stream_keys`), inspects `XINFO GROUPS` and `XINFO CONSUMERS`, and destroys stale/orphaned pod consumer groups whose consumers are all idle for `> 1 hour` (`idle >= 3,600,000 ms`) or that have `0` consumers past the 1h threshold via `XGROUP DESTROY`.
2. **Active Pod Preservation:** Preserves any consumer group that has at least one active consumer (`idle < idle_threshold_ms`), even if other consumers in the same group are stale (`idle >= idle_threshold_ms`), and preserves durable service groups (`notification-consumers`, `outbox-consumers`) regardless of idle time.
3. **Structured Log Output:** Emits structured `INFO` logs for every destroyed group (`event="ws_group_cleanup_destroyed"` with `stream_key`, `group_name`, `consumer_count`, `idle_ms`, `pending_count`, `reason`) and an aggregate sweep summary (`event="ws_group_cleanup_completed"` with `streams_scanned`, `groups_inspected`, `groups_destroyed`, `groups_preserved`, `protected_skipped`, `errors`, `duration_ms`).
4. **Seamless Group Recreation on Pod Restart:** After a dead pod's consumer group is destroyed by cleanup, a restarted pod calling `ensure_pod_consumer_group(redis, stream_key, group_name, start_id="$", mkstream=True)` idempotently recreates its group (`True` on create, `False` on `BUSYGROUP`) and immediately consumes new `XADD` events via `XREADGROUP` without `NOGROUP` errors.

---

## 2. QA Verification Scenarios

### Scenario 1: Orphaned Dead-Pod Group Deletion (>1h Idle) & Structured Log Verification
- **Given:** Per-tenant Redis Streams `manta:events:tenant:{t1}` and `tenant_stream:{t2}` exist with stale pod consumer groups (`pod-dead-1`, `pod-dead-2`) whose consumers have `idle > 3,600,000 ms` (e.g., `3,660,000 ms` / `>1h`), including unacknowledged pending entries (`pending > 0`).
- **When:** `cleanup_orphaned_consumer_groups(redis)` executes.
- **Expected Result:**
  - Both `pod-dead-1` and `pod-dead-2` are destroyed via `XGROUP DESTROY` and no longer appear in `XINFO GROUPS`.
  - `GroupCleanupResult.groups_destroyed == 2` and `result.destroyed` contains `DestroyedGroupRecord` entries with `reason == "all_consumers_idle"` (or `"zero_consumers_last_delivered_idle"` / `"zero_consumers_idle_exceeded"` for 0-consumer groups).
  - `app.ws.group_cleanup` emits one `ws_group_cleanup_destroyed` structured log record per destroyed group and one `ws_group_cleanup_completed` summary log record.

### Scenario 2: Live-Pod Safety & Durable Service Group Preservation
- **Given:**
  - `pod-live-1` has an active consumer (`idle = 5,000 ms < 3,600,000 ms`) alongside a stale consumer (`idle = 7,200,000 ms`).
  - `pod-live-0-fresh` is a newly created `0`-consumer group (`last-delivered-id = 0-0`) within the 1h grace window (`ws:group_cleanup:empty_seen:*`).
  - Durable service groups `notification-consumers` and `outbox-consumers` are idle for `> 5h`.
- **When:** `cleanup_orphaned_consumer_groups(redis)` executes.
- **Expected Result:**
  - `pod-live-1` and `pod-live-0-fresh` are preserved (`groups_preserved == 2`, not in `XGROUP DESTROY` calls).
  - `notification-consumers` and `outbox-consumers` are skipped (`protected_skipped == 2`) and remain intact in `XINFO GROUPS`.
  - If `pod-live-0-fresh` previously had an `empty_seen` tracking key and a consumer becomes active, the tracking key is cleared.

### Scenario 3: Pod Restart Recovery & Seamless Group Recreation After Cleanup
- **Given:** Pod `ws-pod-restarted-1` created its consumer group via `ensure_pod_consumer_group(redis, stream_key, "ws-pod-restarted-1", start_id="$")`, consumed events, and later crashed. After `> 1h` idle, `cleanup_orphaned_consumer_groups(redis)` destroyed `ws-pod-restarted-1`.
- **When:** The pod restarts and calls `ensure_pod_consumer_group(redis, stream_key, "ws-pod-restarted-1", start_id="$")`, then new events are published via `XADD` and read via `XREADGROUP`.
- **Expected Result:**
  - First `ensure_pod_consumer_group` call after cleanup returns `True` (newly recreated via `XGROUP CREATE ... MKSTREAM`).
  - Calling `ensure_pod_consumer_group` a second time is idempotent and returns `False` (`BUSYGROUP` handled cleanly).
  - Subsequent `XREADGROUP` calls succeed and deliver new `XADD` events in order with zero `NOGROUP` errors.

### Scenario 4: Distributed Cron Lock & Multi-Stream Error Isolation
- **Given:**
  - Two worker replicas run `run_group_cleanup_loop(...)` concurrently against Redis, where `arq:cron:ws_group_cleanup:lock` is already held (`SET NX EX`) by `other-worker`.
  - Another sweep encounters a non-stream (`WRONGTYPE`) key or simulated `XINFO GROUPS` error on one stream alongside valid tenant streams.
- **Expected Result:**
  - The replica that fails to acquire `arq:cron:ws_group_cleanup:lock` skips the sweep, leaving stale groups untouched for the lock holder.
  - `WRONGTYPE` / `no such key` errors are ignored cleanly (`errors == 0`), and transient `XINFO` errors on one stream increment `errors` without aborting cleanup on other tenant streams.

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Pytest Integration Test(s) |
| --- | --- | --- |
| Orphaned group cleanup (`>1h` idle) | Scenario 1 | `test_integration_orphaned_group_cleanup_and_structured_logs`, `test_live_redis_orphaned_group_cleanup_and_logs` |
| Active pod & durable group preservation | Scenario 2 | `test_integration_live_pod_safety_and_protected_groups`, `test_live_redis_live_pod_and_protected_group_safety` |
| Structured log output | Scenario 1 | `test_integration_orphaned_group_cleanup_and_structured_logs`, `test_live_redis_orphaned_group_cleanup_and_logs` |
| Post-cleanup pod restart recovery | Scenario 3 | `test_integration_pod_restart_recreates_group_and_consumes_events`, `test_live_redis_pod_restart_recreates_group_and_reads_new_events` |
| Distributed lock & error isolation | Scenario 4 | `test_integration_distributed_lock_and_wrongtype_isolation`, `test_live_redis_wrongtype_and_distributed_lock` |
