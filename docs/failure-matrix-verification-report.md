# Failure-Matrix Chaos Verification Report (TASK-422-2 / SCRUM-675)

**Parent Story:** `SCRUM-673` (`STORY-422` — `US-65`: Failure-Injection Chaos Suite)  
**Task:** `TASK-422-2` (`SCRUM-675`)  
**Suite:** [`backend/tests/chaos/test_failure_matrix_9_rows.py`](../backend/tests/chaos/test_failure_matrix_9_rows.py)  
**Executed:** 2026-12-11  
**Command:** `python -m pytest tests/chaos -v` (run from `backend/` with `manta_valkey` on `localhost:6379`)

---

## Executive Summary

- **Total Test Items:** 10 (9 failure-matrix rows + 1 completeness check)
- **Passed:** 10 / 10 (`100%`)
- **Failed:** 0
- **Duration:** `13.89s`
- **Lost Events / Duplicate Writes:** `0` lost events, `0` duplicate writes across all 9 failure-injection scenarios.

---

## 9-Row Failure-Injection Verification Matrix

| Row | Failure Mode | Test Case | Status | Recovery & Invariant Observed |
| :-: | --- | --- | :---: | --- |
| **1** | PostgreSQL unavailable during webhook ingestion | `test_row_01_postgres_unavailable_webhook_fails_closed` | **PASS** | Fails closed with HTTP `503` + `Retry-After: 30`; zero silent `202`s; recovers cleanly to HTTP `202` when DB returns. |
| **2** | API/enqueue crash after staging | `test_row_02_enqueue_crash_stranded_staged_sweeper_recovery` | **PASS** | `workers.recovery_sweeper.sweep_once` claims stranded `staged` events, enqueues FIFO, and CAS prevents double execution. |
| **3** | Worker crash mid-job (`LMOVE` in-flight) | `test_row_03_worker_crash_in_flight_recovery` | **PASS** | `recover_in_flight_jobs` restores in-flight jobs to queue head for another worker with zero loss and preserved order. |
| **4** | Real Redis outage during Outbox Relay | `test_row_04_live_redis_outage_outbox_accumulates_and_replays` | **PASS** | Live TCP proxy outage accumulates unpublished `outbox_events` (`published_at IS NULL`); on recovery, `OutboxRelayWorker` replays all rows to live Redis stream and `OutboxStreamConsumer` processes + deduplicates idempotently. |
| **5** | Split-brain / duplicate worker execution | `test_row_05_split_brain_duplicate_worker_fencing` | **PASS** | Monotonic Redis Lua + DB fencing tokens reject stale worker writes with `StaleFencingTokenError` (0 duplicate writes). |
| **6** | Transient/poison worker failures | `test_row_06_transient_failure_backoff_and_dlq_quarantine` | **PASS** | Exponential backoff `[2, 4, 8, 16, 32]` in `QUEUE_DELAYED`, due promotion via `promote_due_retries`, and `dead_letter_events` quarantine at max attempts. |
| **7** | Out-of-order webhooks & post-XADD relay crash | `test_row_07_out_of_order_webhooks_and_relay_crash_dedup` | **PASS** | SQL version/terminal/changelog guards drop stale PR/Jira events (`dropped_stale_event_total`); consumer Tier-2 dedup guarantees exactly-once execution. |
| **8** | WebSocket replay gap & Sandbox isolation/timeout | `test_row_08_ws_replay_gap_and_sandbox_isolation_timeout` | **PASS** | `REPLAY_GAP` triggered after `>5000` events; Ephemeral Sandbox enforces digest pinning, secret blocking, and `SIGKILL` (`SANDBOX_TIMEOUT`). |
| **9** | Upstream GitHub/Jira outage (503/429) & US-50 backfill | `test_row_09_provider_outage_backoff_and_us50_reconciliation_backfill` | **PASS** | Bounded retry backoff raises `ProviderOutageError` without advancing cursors; on recovery, US-50 reconciliation enqueues `reconciliation.backfill` to live Redis and `dispatch_worker_job` repairs missed PRs & issues idempotently. |
| **—** | Matrix registry completeness | `test_failure_matrix_completeness_all_9_rows_registered` | **PASS** | All 9 rows registered in `FAILURE_MATRIX_ROWS`. |

---

## Reproducibility

```powershell
docker compose -f backend/docker-compose.yml up -d valkey
cd backend
python -m pytest tests/chaos -v
```
