# US-69: `/dashboard-state` Schema Contract, Stream `last_seq`, Tenant RLS & `project_members` ABAC Scenarios

**Task:** `SCRUM-534` (`TASK-304-4`: Write scenarios & pytest tests for `/dashboard-state` contract, stream `last_seq`, RLS & `project_members` ABAC)  
**Parent Story:** `SCRUM-504` (`STORY-304` — `US-69`: Authoritative Dashboard State Snapshot & Project-Level ABAC)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Modules:** [`backend/app/projects/dashboard_state.py`](../../app/projects/dashboard_state.py), [`backend/app/projects/access.py`](../../app/projects/access.py), [`backend/app/projects/router.py`](../../app/projects/router.py)  
**Authoritative Pytest Suites:** [`backend/tests/test_dashboard_state_contract_rls_abac.py`](../test_dashboard_state_contract_rls_abac.py), [`backend/tests/test_project_member_abac.py`](../test_project_member_abac.py)

---

## 1. Objective & Scope

Validate that `GET /api/v1/projects/{id}/dashboard-state`:
1. Enforces the **`DashboardStateResponse` schema contract** (`project_id`, `generated_at`, `dora` 30-day aggregates, `active_risks` filtered to `OPEN`/`ACKNOWLEDGED` and ordered newest-first up to `100` rows, and `last_seq`).
2. Reads **`last_seq`** from the tenant's Redis Stream (`tenant_stream:{tenant_id}`) **before** querying the PostgreSQL snapshot, returning `"0-0"` for an empty stream, the newest stream ID when populated, and `HTTP 503` when Redis is unavailable.
3. Enforces **PostgreSQL Row-Level Security (RLS) tenant boundaries**, returning `0` rows (`HTTP 404 Project not found`) when a caller (including `TENANT_ADMIN` or portfolio roles) requests a project belonging to another tenant.
4. Enforces **`project_members` ABAC (`HTTP 403`)**, rejecting unassigned project-scoped users (`DEVELOPER`, `SCRUM_MASTER`, `PROJECT_MANAGER`, `SOLUTION_ARCHITECT`) before any project existence check or snapshot read, while allowing assigned members and tenant-wide roles (`TENANT_ADMIN`, `DELIVERY_DIRECTOR`, `TOP_MANAGEMENT`).

---

## 2. QA Verification Scenarios

### Scenario 1: `dashboard-state` Schema Contract & Active Risks Filtering
- **Given:** An authenticated project member in Tenant A for Project P, with `OPEN`, `ACKNOWLEDGED`, and `RESOLVED` risk rows in PostgreSQL, 30-day DORA metrics, and events in `tenant_stream:{tenant_a}`.
- **When:** `GET /api/v1/projects/{project_id}/dashboard-state` is requested.
- **Expected Result:**
  - `HTTP 200 OK` matching `DashboardStateResponse`:
    - `project_id` equals `{project_id}`
    - `generated_at` is an ISO-8601 UTC timestamp
    - `dora` has `window == "30d"`, `authoritative_deployment_signal`, `aggregates`, `notes`, and `trend`
    - `active_risks` contains only `OPEN` and `ACKNOWLEDGED` risks (no `RESOLVED` risks), ordered by `created_at DESC` (limit `100`), each matching `DashboardRisk`
    - `last_seq` equals the newest entry ID in `tenant_stream:{tenant_a}`

### Scenario 2: Stream `last_seq` Ordering, Empty Stream & Redis Outage
- **Given:** A valid tenant and project.
- **When:**
  1. `tenant_stream:{tenant_id}` is empty (`XREVRANGE` returns `[]`).
  2. `tenant_stream:{tenant_id}` contains entries (e.g., `1710000042000-3`).
  3. Redis raises `ConnectionError` / `TimeoutError`.
- **Expected Result:**
  1. `last_seq` is `"0-0"`.
  2. `last_seq` is `"1710000042000-3"`, and `get_stream_last_seq` executes **before** `get_project_dora_metrics` and `list_active_risks`.
  3. Endpoint returns `HTTP 503 Service Unavailable` (`detail="Event stream unavailable"`).

### Scenario 3: Cross-Tenant `0`-Row / `HTTP 404` RLS Isolation
- **Given:** Tenant A owns `project_a` (with active risks) and Tenant B has an authenticated `TENANT_ADMIN` (who has tenant-wide access across Tenant B).
- **When:** Tenant B's `TENANT_ADMIN` requests `GET /api/v1/projects/{project_a}/dashboard-state`.
- **Expected Result:**
  - Under `get_tenant_db_context(tenant_b)` (`app.current_tenant_id = tenant_b`), PostgreSQL RLS yields `0` rows for `project_a` and `0` rows for `risks`.
  - Endpoint returns `HTTP 404 Not Found` (`detail="Project not found"`), leaking zero DORA metrics, risks, or Tenant A stream state.

### Scenario 4: `project_members` ABAC `HTTP 403` Enforcement
- **Given:** A user with a project-scoped role (e.g. `DEVELOPER`, `SCRUM_MASTER`, `PROJECT_MANAGER`, `SOLUTION_ARCHITECT`) who has **no** active row in `project_members` for `project_id`.
- **When:** The unassigned user calls `GET /api/v1/projects/{project_id}/dashboard-state` (whether `project_id` exists in the tenant or not).
- **Expected Result:**
  - `assert_project_access` denies access with `HTTP 403 Forbidden` (`detail="You do not have permission to access this resource."`).
  - Downstream `get_dashboard_state_response` is **never** invoked (preventing project ID probing via `404` vs `403`).
  - Conversely, once the user is assigned in `project_members` (with `is_active=True`), or when called by `TENANT_ADMIN` / `DELIVERY_DIRECTOR` / `TOP_MANAGEMENT`, access is granted (`HTTP 200`).

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Pytest Verification |
| --- | --- | --- |
| `dashboard-state` output schema contract & stream `last_seq` | Scenario 1, 2 | `test_dashboard_state_http_schema_contract_and_active_risks_filtering`, `test_dashboard_state_empty_stream_and_redis_outage_503`, `test_dashboard_state_reads_last_seq_before_database_snapshot` |
| Cross-tenant `0`-row / `404` RLS isolation | Scenario 3 | `test_cross_tenant_dashboard_state_returns_0_rows_404_for_tenant_admin`, `test_live_pg_dashboard_state_rls_and_project_members_abac` |
| Unassigned user `HTTP 403` rejection (`project_members` ABAC) | Scenario 4 | `test_unassigned_user_403_even_for_nonexistent_project_and_tenant_wide_roles_200`, `test_unassigned_user_gets_403_on_all_project_endpoints`, `test_live_pg_dashboard_state_rls_and_project_members_abac` |
