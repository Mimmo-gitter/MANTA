# US-50: Periodic Provider Reconciliation (GitHub & Jira 6-Hour Backfill) Scenarios

**Task:** `SCRUM-606` (`TASK-403-2`: Write scenarios & pytest tests simulating deleted PR/Jira issue and verifying reconciliation backfill & repair logs)  
**Parent Story:** `SCRUM-604` (`STORY-403` — `US-50`: Periodic Provider Reconciliation)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.50 SP (`1h` / `60m`)  
**Target Modules:** [`backend/app/reconciliation/providers.py`](../../app/reconciliation/providers.py), [`backend/app/reconciliation/service.py`](../../app/reconciliation/service.py), [`backend/app/reconciliation/router.py`](../../app/reconciliation/router.py), [`backend/workers/reconciler.py`](../../workers/reconciler.py), [`backend/workers/worker.py`](../../workers/worker.py)  
**Authoritative Test Suite:** [`backend/tests/test_reconciliation.py`](../test_reconciliation.py)

---

## 1. Objective & Scope

Validate that the 6-hour scheduled and manually-triggered provider reconciliation pipeline:
1. **GitHub PR Discrepancy Detection & Backfill:** Paginates recent PRs (`state=all`, UTC cutoff normalization) with encrypted tenant credentials, detects locally missing PRs (missed `opened` webhook) and state-drifted PRs (missed `closed`/`merged`/`reopened` webhook without ever downgrading terminal `MERGED`), and restores them idempotently via `handle_pull_request`.
2. **Jira Issue Discrepancy Detection & Backfill:** Paginates recent Jira issues via `/rest/api/3/search/jql` (`nextPageToken`, handling omitted `isLast`), iterates across **all** active Jira integrations for a tenant, detects locally missing issues, and restores them idempotently via `handle_jira_event`.
3. **Resilient Outage Handling:** Retries transient `5xx`, `429`, GitHub `403` rate-limit, and network/timeout errors using bounded exponential backoff (`1s`, `2s`, `4s`, `8s`, `16s`, capped at `30s`, honoring `Retry-After` and jitter), fails fast on non-retryable `4xx`, and preserves local PostgreSQL state when a provider stays down.
4. **Queue & Inline Backfill Execution:** Supports both inline savepoint execution and deterministic `reconciliation.backfill` Valkey/Redis queue jobs (with automatic inline fallback if Redis is unavailable), emitting auditable `RECONCILIATION_REPAIR` logs.
5. **Scheduling, RBAC & Multi-Tenant RLS Isolation:** Runs via `SECURITY DEFINER` `list_active_tenants` sweep, ARQ 6-hour cron (`00:00`, `06:00`, `12:00`, `18:00 UTC`), distributed Redis `SET NX EX` lock (`arq:cron:provider_reconciliation:lock`), and `POST /api/v1/reconciliation/run` (`202 Accepted` for `TENANT_ADMIN`, `403 Forbidden` for unauthorized roles).

---

## 2. QA Verification Scenarios

### Scenario 1: Locally Deleted GitHub PR Restoration & Idempotency
- **Given:** A linked GitHub repository ingested PR `#2` (open) and PR `#7` (merged), and PR `#2` is subsequently deleted from PostgreSQL `pull_requests` to simulate a missed webhook.
- **When:** `reconcile_tenant()` or `reconcile_github_repository()` runs against the GitHub REST API returning PR `#2` and PR `#7`.
- **Expected Result:**
  - `prs_missing == 1`, `prs_restored == 1`.
  - PR `#2` is restored in PostgreSQL via `handle_pull_request` with accurate branch, title, state, and author pseudonym.
  - `app.reconciliation` logs `RECONCILIATION_REPAIR provider=github tenant=... entity=org/repo#2 outcome=restored`.
  - Re-running reconciliation immediately produces `prs_missing == 0`, `prs_restored == 0`, and `repairs == []`.

### Scenario 2: Locally Deleted Jira Issue Restoration & AC Preservation
- **Given:** A tenant with an active Jira integration ingested `MANTA-1` and `MANTA-2` (including Acceptance Criteria), and `MANTA-2` is deleted from PostgreSQL `issues`.
- **When:** `reconcile_tenant()` / `reconcile_jira()` runs against Jira `/rest/api/3/search/jql`.
- **Expected Result:**
  - `issues_missing == 1`, `issues_restored == 1`.
  - `MANTA-2` and its `AcceptanceCriteriaVersion` are restored in PostgreSQL via `handle_jira_event`.
  - `RECONCILIATION_REPAIR provider=jira tenant=... entity=MANTA-2 outcome=restored` is logged.
  - A second run produces `issues_missing == 0` and `repairs == []`.

### Scenario 3: GitHub PR State Drift & Multi-Integration Jira Support
- **Given:** Local `pull_requests` still holds PR `#10` as `OPEN` while GitHub reports it `MERGED`, PR `#11` as `CLOSED` while GitHub reports `OPEN`, and PR `#12` already `MERGED` locally; additionally, a tenant has two active Jira integrations (`proj-a` and `proj-b`).
- **When:** `reconcile_tenant()` executes.
- **Expected Result:**
  - `find_drifted_pull_requests` flags `#10` (`closed` + `merged=True`) and `#11` (`reopened`), while ignoring terminal `#12`.
  - Both active Jira integrations are queried and reconciled (no `.limit(1)` truncation).
  - Non-UTC `updated_since` timestamps normalize to UTC for GitHub cutoff comparison, and Jira pagination continues when `nextPageToken` is present without `isLast`.

### Scenario 4: Provider Outage Exponential Backoff & DB State Preservation
- **Given:** GitHub or Jira returns `503` / `500` / `429` (with `Retry-After`) or `404`.
- **When:** `request_with_backoff()` and `reconcile_tenant()` execute.
- **Expected Result:**
  - `5xx`/`429`/GitHub `403` rate-limit responses retry with exponential delays (`1s -> 2s -> 4s ...`, capped at `30s`) up to `max_attempts`, raising `ProviderOutageError` on exhaustion.
  - Non-rate-limited `4xx` responses (e.g. `404`) fail fast on attempt 1 with `ProviderRequestError`.
  - `result.outages` records the provider outage without raising an exception or deleting/corrupting existing PostgreSQL rows.

### Scenario 5: Valkey/Redis `reconciliation.backfill` Queue & Fallback
- **Given:** Missing PR and Jira issue detected with `enqueue_backfill=True`.
- **When:** Enqueued into Valkey/Redis `arq:queue:default` and consumed by `dispatch_worker_job()` -> `process_reconciliation_backfill_job()`.
- **Expected Result:**
  - Deterministic `job_id` (UUIDv5) envelopes with `job_type == "reconciliation.backfill"` are pushed to `arq:queue:default`.
  - `dispatch_worker_job()` restores both records in PostgreSQL under tenant RLS and emits `RECONCILIATION_REPAIR`.
  - If Redis `rpush` raises an error during enqueue, reconciliation falls back to inline savepoint execution so no repair is lost.

### Scenario 6: Manual Trigger RBAC, 6-Hour Cron & Distributed Lock
- **Given:** A `TENANT_ADMIN` and a `DEVELOPER` call `POST /api/v1/reconciliation/run`; two worker replicas run `run_reconciliation_loop()`.
- **Expected Result:**
  - `TENANT_ADMIN` receives `202 Accepted` with `job_id` and `status="queued"` (`503` if Redis is unavailable); `DEVELOPER` receives `403 Forbidden`.
  - `WorkerSettings.cron_jobs` schedules `provider_reconciliation_6h` at hours `{0, 6, 12, 18}`.
  - Only the replica that acquires `arq:cron:provider_reconciliation:lock` (`SET NX EX 3600`) executes `run_reconciliation_cron()`.

### Scenario 7: Multi-Tenant `SECURITY DEFINER` Sweep & RLS Isolation
- **Given:** Two active tenants (`Tenant A` and `Tenant B`) in PostgreSQL under `FORCE ROW LEVEL SECURITY`, each with deleted records in `Tenant A` and active records in `Tenant B`.
- **When:** `run_reconciliation_cron()` sweeps via `list_active_tenants`.
- **Expected Result:**
  - `Tenant A` records are restored exclusively inside `Tenant A`; `Tenant B` remains isolated and unmodified.
  - One tenant failing never aborts reconciliation for the remaining tenants.

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Pytest Test(s) |
| --- | --- | --- |
| Deleted GitHub PR detected, backfilled & logged | Scenario 1 | `test_deleted_github_pr_is_backfilled_and_repair_logged`, `test_live_db_reconcile_restores_deleted_pr_and_jira_issue` |
| Deleted Jira issue detected, backfilled & logged | Scenario 2 | `test_deleted_jira_issue_is_backfilled_and_repair_logged`, `test_live_db_reconcile_restores_deleted_pr_and_jira_issue` |
| PR state drift, UTC cutoff, Jira pagination & multi-Jira | Scenario 3 | `test_drifted_pr_states_detected_and_merged_preserved`, `test_jira_pagination_continues_when_is_last_omitted`, `test_reconcile_tenant_queries_all_active_jira_integrations` |
| Bounded exponential backoff & outage safety | Scenario 4 | `test_outage_is_retried_with_exponential_delays_then_raises`, `test_github_outage_is_reported_not_raised`, `test_live_db_outage_preserves_existing_records` |
| Idempotent queued backfill & Redis outage fallback | Scenario 5 | `test_live_redis_reconciliation_backfill_queue_roundtrip`, `test_enqueue_failure_falls_back_to_inline_repair` |
| Manual trigger RBAC, 6h cron & Redis lock | Scenario 6 | `test_manual_reconciliation_trigger_rbac_and_enqueue`, `test_reconciliation_loop_respects_redis_lock`, `test_next_run_is_on_six_hour_boundary` |
| Multi-tenant sweep & RLS isolation | Scenario 7 | `test_cron_isolates_tenant_failures`, `test_live_db_rls_isolation_across_tenants` |
