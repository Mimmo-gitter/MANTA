# US-80: Mobile Live Alert Feed, `last_seq` Replay & `REPLAY_GAP` Recovery Scenarios

**Task:** `SCRUM-556` (`TASK-311-3`: Create test scenarios & Kotlin unit/Compose tests for live feed, `last_seq` replay & `REPLAY_GAP` recovery)  
**Parent Story:** `SCRUM-511` (`STORY-311` — `US-80`: Mobile Real-Time Alert Stream & Recovery)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Modules:** [`AlertFeedModels.kt`](../../../mobile/app/src/main/java/com/manta/mobile/features/alerts/AlertFeedModels.kt), [`AlertStreamManager.kt`](../../../mobile/app/src/main/java/com/manta/mobile/features/alerts/AlertStreamManager.kt), [`AlertsScreen.kt`](../../../mobile/app/src/main/java/com/manta/mobile/features/alerts/AlertsScreen.kt)  
**Authoritative Test Suites:** [`AlertStreamManagerTest.kt`](../../../mobile/app/src/test/java/com/manta/mobile/features/alerts/AlertStreamManagerTest.kt), [`AlertsScreenTest.kt`](../../../mobile/app/src/test/java/com/manta/mobile/features/alerts/AlertsScreenTest.kt)

---

## 1. Objective & Scope

Validate that the MANTA Android client's live alert feed (`AlertStreamManager` + `AlertsScreen`):
1. Streams **live WebSocket alerts** (`type == "event"`) for the authenticated tenant, advancing `lastSeq` monotonically (`<ms>-<n>`).
2. Reconnects with **`?last_seq=<lastSeq>`**, receives missed events in order, and **deduplicates** any already-processed sequence IDs.
3. Handles **`REPLAY_GAP`** by calling `/api/v1/projects/{id}/dashboard-state`, replacing stale alerts with the authoritative snapshot (`active_risks`) for **zero state drift**, resetting `lastSeq` to `snapshot.last_seq`, and sending `{"type": "resume", "last_seq": "<snapshot.last_seq>"}`.
4. Enforces **foreign-tenant alert filtering**, dropping any WebSocket `event` whose `tenant_id` does not match the active session's `tenantId` without mutating UI alerts or advancing `lastSeq`.

---

## 2. QA Verification Scenarios

### Scenario 1: Live Alert Streaming & Compose UI Rendering
- **Given:** An authenticated user in `tenant-a` viewing `AlertsScreen` with an active WebSocket connection.
- **When:** The backend pushes `deployment.failed` (`seq = 1764700001000-0`) and `risk.detected` (`STALE_PR`, `seq = 1764700002000-0`).
- **Expected Result:**
  - `AlertStreamManager.uiState` transitions to `StreamConnectionStatus.Connected`, appends both alerts, and updates `lastSeq` to `"1764700002000-0"`.
  - `AlertsScreen` displays `"LIVE"`, the `last_seq` indicator, and both alert cards with severity badges while preserving the FCM banner.

### Scenario 2: `last_seq` Reconnect Replay & Deduplication
- **Given:** The mobile client has processed `S1` (`1764700001000-0`) and the WebSocket drops.
- **When:** `AlertStreamManager.reconnect()` opens a new WebSocket and receives duplicate `S1` followed by missed events `S2` and `S3`.
- **Expected Result:**
  - The reconnect request URL includes `?last_seq=1764700001000-0`.
  - Duplicate `S1` is ignored; `S2` and `S3` are appended in order (`lastSeq` becomes `S3`), with zero duplicate alert cards.

### Scenario 3: `REPLAY_GAP` `/dashboard-state` Fallback Resync (Zero State Drift)
- **Given:** `AlertsScreen` displays stale alert `"Old Stale Alert"` (`seq = 1764700000100-0`) and receives `{"type": "REPLAY_GAP", "code": "REPLAY_GAP", "action": "RESYNC_DASHBOARD_STATE"}`.
- **When:** `AlertStreamManager` handles `REPLAY_GAP`.
- **Expected Result:**
  - `DashboardStateFetcher` queries `/api/v1/projects/{id}/dashboard-state` and returns `last_seq = "1764700005000-0"` with authoritative `active_risks`.
  - Stale alerts are replaced by the snapshot's active risks (zero state drift), `lastSeq` resets to `"1764700005000-0"`, and the client sends `{"type": "resume", "last_seq": "1764700005000-0"}` over the WebSocket.

### Scenario 4: Foreign-Tenant Alert Filtering
- **Given:** Active session is bound to `tenant-a`.
- **When:** A WebSocket `event` frame arrives with `tenant_id = "tenant-b"`.
- **Expected Result:**
  - The foreign-tenant frame is dropped immediately; `alerts` remains unchanged and `lastSeq` does not advance.

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Kotlin Test(s) |
| --- | --- | --- |
| Live WS updates & Compose UI rendering | Scenario 1 | `AlertStreamManagerTest.liveWsEvents_appendInOrder_andAdvanceLastSeq`, `AlertsScreenTest.alertsScreen_rendersLiveStreamEvents_andConnectionStatus` |
| `last_seq` reconnect replay & deduplication | Scenario 2 | `AlertStreamManagerTest.reconnect_passesLastSeqQueryParam_replaysMissedEventsInOrder_andDeduplicates` |
| `REPLAY_GAP` `/dashboard-state` fallback resync | Scenario 3 | `AlertStreamManagerTest.replayGap_fetchesDashboardState_replacesStaleAlerts_andSendsResumeCursor`, `AlertsScreenTest.alertsScreen_updatesAfterReplayGapRecovery_withZeroStaleAlerts` |
| Foreign-tenant alert filtering | Scenario 4 | `AlertStreamManagerTest.foreignTenantAlert_isFilteredOut_andDoesNotAdvanceLastSeq` |
