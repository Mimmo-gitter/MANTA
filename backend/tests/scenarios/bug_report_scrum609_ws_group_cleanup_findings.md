# Bug Report: Redis Streams Consumer Group Cleanup Edge Cases & Gateway Wiring Gaps (`SCRUM-609` / `TASK-404-2`)

**Task:** `SCRUM-609` (`TASK-404-2`: Write scenarios & pytest Redis Streams integration tests for dead-pod cleanup, live-pod safety & pod restart)  
**Parent Story:** `SCRUM-607` (`STORY-404` — `US-75`: Redis Streams Orphaned Consumer Group Cleanup)  
**Related Implementation:** `SCRUM-608` (`TASK-404-1`, [`backend/app/ws/group_cleanup.py`](../../app/ws/group_cleanup.py))  
**Severity:** High (Premature Group Deletion Race on Quiet Streams) / Medium (Gateway Wiring Gap) — **RESOLVED in `04d56ba` (PR #240)**  
**Status:** **FIXED / VERIFIED**  
**Reported By:** QA Automation (Matvii Yeromenko)  
**Date:** 2026-12-09

---

## 1. Summary

During scenario authoring and Redis Streams integration test development for `TASK-404-2`, code audit and protocol verification of [`backend/app/ws/group_cleanup.py`](../../app/ws/group_cleanup.py) and [`backend/app/ws/gateway.py`](../../app/ws/gateway.py) uncovered **two functional bugs** and **two minor operational/boundary issues**:

1. **[HIGH] Premature destruction of freshly created `0`-consumer pod groups (`start_id="$"`) on quiet streams (`last-delivered-id` > 1h old).**
2. **[MEDIUM] `WebSocketGatewayManager` (`backend/app/ws/gateway.py`) does not call `ensure_pod_consumer_group()` or use `XREADGROUP`.**
3. **[LOW] Boundary condition (`>= 1h` vs `> 1h`) and `discover_tenant_stream_keys()` `scan_limit` starvation across patterns.**
4. **[ENV] Local Redis/Valkey (`localhost:6379`) is not running on the Windows dev host; live-Redis tests skip locally and run against `valkey:7-alpine` in CI.**

---

## 2. Detailed Findings

### Bug 1 (High): Freshly Created `0`-Consumer Pod Group (`start_id="$"`) Destroyed Immediately on Quiet Streams

- **Location:** [`backend/app/ws/group_cleanup.py`](../../app/ws/group_cleanup.py#L273-L298) (`evaluate_group_staleness`) and [`ensure_pod_consumer_group`](../../app/ws/group_cleanup.py#L489-L514)
- **Root Cause:**
  1. When a new or restarted pod calls `ensure_pod_consumer_group(redis, stream_key, pod_group, start_id="$")`, Redis executes `XGROUP CREATE <stream_key> <pod_group> $ MKSTREAM`.
  2. If `<stream_key>` already exists and its most recent entry was published `> 1h` ago (e.g., 2 hours ago, `<now - 7200000>-0`), Redis initializes the new group's `last-delivered-id` to that 2-hour-old entry ID (not `"0-0"`).
  3. Before the pod calls `XREADGROUP` (or while it has no active consumers yet), `XINFO CONSUMERS` returns `[]` (`0` consumers).
  4. In `evaluate_group_staleness()` (lines 274–279):
     ```python
     last_delivered_ms = _parse_stream_id_ms(_get_field(group_info, "last-delivered-id"))
     if last_delivered_ms is not None:
         elapsed_ms = max(0, ref_now_ms - last_delivered_ms)
         if elapsed_ms >= idle_threshold_ms:
             return True, "zero_consumers_last_delivered_idle", 0, elapsed_ms
     ```
     `evaluate_group_staleness()` treats `last-delivered-id` as the group's last activity timestamp and **immediately destroys the brand-new group** (`zero_consumers_last_delivered_idle`), bypassing the `ws:group_cleanup:empty_seen:*` 1-hour grace window.
- **Expected Behavior:**
  - A newly created `0`-consumer group should enter the `ws:group_cleanup:empty_seen:*` grace window (or record a creation/first-seen timestamp) so it is not destroyed until it has actually been observed empty/idle for `> 1h`.
- **Recommended Fix:**
  - When `consumers` is empty, always require the `ws:group_cleanup:empty_seen:*` tracking key to exist and exceed `idle_threshold_ms` (or record group creation timestamp in `ensure_pod_consumer_group` / only use `last-delivered-id` as a hint alongside `empty_seen`).

---

### Bug 2 (Medium): `WebSocketGatewayManager` Does Not Wire `ensure_pod_consumer_group()` or `XREADGROUP`

- **Location:** [`backend/app/ws/gateway.py`](../../app/ws/gateway.py#L945-L977) (`pump_tenant_once`)
- **Root Cause:**
  - `WebSocketGatewayManager` reads per-tenant streams using non-destructive `client.xread({stream_key: cursor}, count=self.batch_count, block=effective_block)` with in-memory `self._cursors`.
  - Searching `backend/app/ws/` shows `ensure_pod_consumer_group()` is defined in `app/ws/group_cleanup.py` but is **never called** in `gateway.py` or `router.py`.
- **Impact:**
  - In production, live WebSocket pods do not register per-pod consumer groups in Redis Streams unless an external/future caller invokes `ensure_pod_consumer_group()`.
- **Recommended Fix:**
  - Either integrate `ensure_pod_consumer_group()` into pod/tenant stream subscription startup (if per-pod consumer groups are intended for lag/observability tracking) or document explicitly that `XREAD` is intentional and `ensure_pod_consumer_group()` is provided for consumer-group-based WS workers.

---

### Problem 3 (Low): Minor Threshold Boundary & Multi-Pattern Scan Limit

1. **Exact `1h` Boundary (`>=` vs `>`):**
   - `evaluate_group_staleness()` checks `idle_ms < idle_threshold_ms` (line 260) and `elapsed_ms >= idle_threshold_ms` (lines 277, 294), destroying groups at `idle_ms == 3_600_000` (`>= 1h`) rather than strictly `> 1h`.
2. **Multi-Pattern `scan_limit` Starvation:**
   - In `discover_tenant_stream_keys()` ([lines 194–204](../../app/ws/group_cleanup.py#L194-L204)), `DEFAULT_STREAM_PATTERNS` has two patterns (`"manta:events:tenant:*"`, `"tenant_stream:*"`), and the loop breaks once `len(discovered) >= effective_limit` (`1000`). If `manta:events:tenant:*` has `>= 1000` keys, `tenant_stream:*` is never scanned in that sweep.

---

### Environment Note (Local Windows Host vs CI)

- On the local Windows development host (`2026-12-09`), no Redis/Valkey service is listening on `localhost:6379` (`ConnectionRefusedError: [WinError 1225]`) and the Docker Desktop daemon is stopped.
- Consequently, the 4 `@pytest.mark.asyncio` `live_redis` integration tests in [`backend/tests/test_ws_group_cleanup_integration.py`](../test_ws_group_cleanup_integration.py) skip cleanly when `localhost:6379` is unreachable locally, and execute against `valkey:7-alpine` in GitHub Actions CI (`.github/workflows/ci.yml`).

---

## 3. Resolution (`04d56ba` / PR #240)

All three findings were fixed on `develop` (`04d56ba`, PR #240 from `feature/SCRUM-601-608-626`):
1. **Bug 1 Fixed:** `evaluate_group_staleness()` now always enforces the `ws:group_cleanup:empty_seen:*` grace window when `consumers == []`, and `ensure_pod_consumer_group()` seeds `empty_seen` on creation so fresh `0`-consumer groups on quiet streams (`start_id="$"`) are never destroyed prematurely.
2. **Bug 2 Fixed:** `WebSocketGatewayManager` (`backend/app/ws/gateway.py`) now creates per-pod consumer groups (`ws-pod-{pod_id}`) via `ensure_pod_consumer_group()`, reads via `XREADGROUP`, and recovers cleanly from `NOGROUP`.
3. **Problem 3 Fixed:** `evaluate_group_staleness()` now uses strict `> idle_threshold_ms` (`idle_ms <= idle_threshold_ms` preserved), and `discover_tenant_stream_keys()` round-robins across stream patterns to prevent `scan_limit` starvation.
