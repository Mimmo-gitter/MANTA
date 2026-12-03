# US-35: WebSocket 3-Event Ordered Replay & Trimmed-Buffer `REPLAY_GAP` Resync Scenarios

**Task:** `SCRUM-537` (`TASK-305-3`: Write scenarios & pytest/Playwright tests for 3-event ordered replay & trimmed-buffer `REPLAY_GAP` resync)  
**Parent Story:** `SCRUM-505` (`STORY-305` — `US-35`: Resilient Real-Time Dashboard Streaming & Replay)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Modules:** [`backend/app/ws/gateway.py`](../../app/ws/gateway.py), [`backend/app/ws/router.py`](../../app/ws/router.py), [`web/src/hooks/use-dashboard-stream.ts`](../../../web/src/hooks/use-dashboard-stream.ts)  
**Authoritative Test Suites:** [`backend/tests/test_websocket_replay_and_gap.py`](../test_websocket_replay_and_gap.py), [`web/e2e/dashboard-stream.spec.ts`](../../../web/e2e/dashboard-stream.spec.ts)

---

## 1. Objective & Scope

Validate that MANTA's real-time WebSocket stream (`/api/v1/ws/tenants/{tenant_id}/stream`) and dashboard client hook (`useDashboardStream`):
1. Perform **ordered 3-event replay on reconnect** when a client reconnects with `?last_seq=S1` (or `Last-Event-ID` / in-band `resume`) and missed events `S2, S3, S4` are still inside the 5,000-event Redis Stream replay buffer (`tenant_stream:{tenant_id}`).
2. Deduplicate already-processed sequence IDs on the frontend without triggering duplicate API refetches or UI flicker.
3. Emit **`REPLAY_GAP`** (`reason="sequence_evicted"`, `action="RESYNC_DASHBOARD_STATE"`, `resync_endpoint="/api/v1/projects/{project_id}/dashboard-state"`) immediately when the requested `last_seq=S0` has been trimmed from the 5,000-event `MAXLEN` buffer.
4. Achieve **zero state drift across `REPLAY_GAP` recovery**: the frontend fetches `/api/v1/projects/{id}/dashboard-state` to replace stale UI state with the authoritative snapshot, resets its resume cursor to `snapshot.last_seq`, sends `{"type": "resume", "last_seq": snapshot.last_seq}`, and applies subsequent live/replayed events cleanly.

---

## 2. QA Verification Scenarios

### Scenario 1: 3-Event Ordered Replay on Reconnect (`last_seq=S1 -> S2, S3, S4`)
- **Given:** Tenant A's stream contains `S1, S2, S3, S4` within the 5,000-event replay buffer. A dashboard client processed `S1`, disconnected (`1011`), and reconnects with `?last_seq=S1`.
- **When:** The WebSocket gateway plans replay via `XRANGE tenant_stream:{tenant_id} S1 + COUNT 5002`.
- **Expected Result:**
  - Backend delivers `[S2, S3, S4]` in exact monotonic order (`ordinal` `1, 2, 3`), excluding `S1`, then transitions seamlessly to live events and `ping`/`pong`.
  - Frontend updates its monotonic cursor to `S4` (subsequent reconnect sends `?last_seq=S4`), ignores any duplicate `S1` frame, and renders the updated dashboard state.

### Scenario 2: Trimmed-Buffer `REPLAY_GAP` Emission (`S0` Evicted)
- **Given:** Tenant A's stream has published `5,005` events with `MAXLEN = 5000`, so `S0` (and the first 5 entries) have been trimmed.
- **When:** A client reconnects with `?last_seq=S0`.
- **Expected Result:**
  - Gateway detects that the anchor `S0` is absent from `tenant_stream:{tenant_a}` (`earliest_available_seq > S0`).
  - Gateway immediately emits a single `REPLAY_GAP` frame with `code="REPLAY_GAP"`, `reason="sequence_evicted"`, `requested_last_seq=S0`, `earliest_available_seq`, `latest_seq`, `buffer_size=5000`, `action="RESYNC_DASHBOARD_STATE"`, and `resync_endpoint="/api/v1/projects/{project_id}/dashboard-state"`.
  - The WebSocket connection remains open and ready for an in-band `resume` frame.

### Scenario 3: Zero State Drift Across `REPLAY_GAP` Fallback Resync (E2E)
- **Given:** The `/sprint-wip` dashboard initially loaded stale WIP metrics (`Developer Alpha: 1`) and receives `REPLAY_GAP` (`reason="sequence_evicted"`).
- **When:** `useDashboardStream` handles `REPLAY_GAP`.
- **Expected Result:**
  - Frontend immediately calls `GET /api/v1/projects/{project_id}/dashboard-state`, receiving `last_seq = SNAPSHOT_SEQ`.
  - Frontend invalidates cached queries so the UI updates to the authoritative post-gap state (`Developer Alpha: 3`), eliminating stale state drift.
  - Frontend sends `{"type": "resume", "last_seq": SNAPSHOT_SEQ}` over the open WebSocket and processes subsequent post-snapshot events (`seq > SNAPSHOT_SEQ`) without reverting state.

### Scenario 4: Replay Buffer Boundary & Security Guards
- **Given:** Malformed `last_seq` values (empty, `-`, `>`, negative, non-numeric), cross-tenant `last_seq` tokens, or concurrent live handover during `XRANGE`.
- **Expected Result:**
  - Invalid `last_seq` emits `REPLAY_GAP` (`reason="invalid_last_seq"`).
  - Cross-tenant WebSocket subscriptions are rejected pre-accept.
  - Concurrent `XRANGE` + live fanout handover produces zero gaps and zero duplicate deliveries.

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Test(s) |
| --- | --- | --- |
| Ordered 3-event replay on reconnect from `last_seq` | Scenario 1 | Pytest: `test_ws_reconnect_with_valid_last_seq_replays_3_missed_events_in_order`, `test_ws_reconnect_supports_last_event_id_header_and_in_band_resume`<br>Playwright: `replays 3 missed events in order on reconnect from last_seq without duplicates` |
| Trimmed-buffer `REPLAY_GAP` emission & fallback resync | Scenario 2 | Pytest: `test_ws_reconnect_with_evicted_last_seq_emits_replay_gap_immediately`, `test_live_valkey_stream_replay_and_trimmed_replay_gap` |
| Zero state drift across `REPLAY_GAP` recovery | Scenario 3 | Playwright: `automatically resyncs dashboard state after REPLAY_GAP with zero state drift` |
| Replay boundary & security guards | Scenario 4 | Pytest: `test_ws_reconnect_invalid_and_cross_tenant_last_seq_guards`, `test_gateway_exact_5000_buffer_boundary_and_limit_exceeded`, `test_gateway_concurrent_live_handover_zero_gaps_zero_duplicates_and_sibling_isolation` |
