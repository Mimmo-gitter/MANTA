# US-36: Live `/risks-alerts` WebSocket Updates, Filtering, Acknowledgment & Tenant Isolation Scenarios

**Task:** `SCRUM-547` (`TASK-308-2`: Write scenarios & Playwright E2E spec verifying live `/risks-alerts` updates without reload & tenant isolation)  
**Parent Story:** `SCRUM-508` (`STORY-308` — `US-36`: Live Risks & Alerts Feed)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Module:** [`web/src/app/(portal)/risks-alerts/page.tsx`](../../../web/src/app/(portal)/risks-alerts/page.tsx)  
**Authoritative Playwright Suite:** [`web/e2e/risks-alerts-live.spec.ts`](../../../web/e2e/risks-alerts-live.spec.ts)

---

## 1. Objective & Scope

Validate that `/risks-alerts`:
1. Renders a live Risks & Alerts feed (not a `"Coming soon"` placeholder).
2. Receives real-time WebSocket updates and renders new risk alerts **without page reload**.
3. Supports filtering by **severity** (`CRITICAL`, `HIGH`, `MEDIUM`, `LOW`) and **project**.
4. Supports **alert acknowledgment** (`OPEN` → `ACKNOWLEDGED`) with immediate UI state update.
5. Enforces **tenant boundary isolation** with zero cross-tenant event leakage.

---

## 2. QA Verification Scenarios

### Scenario 1: Live WebSocket Feed Updates Without Reload
- **Given:** An authenticated user on `/risks-alerts` with an active WebSocket connection (`/api/v1/ws/...`).
- **When:** A new `RISK_ALERT` / `STALE_PR` / `INCIDENT_SPIKE` event for the user's `tenant_id` is pushed over the WebSocket.
- **Expected Result:**
  - The new alert card/row appears in the feed **without** reloading the page.
  - Severity badge, project name, and timestamp render accurately.

### Scenario 2: Severity & Project Filtering
- **Given:** Multiple active alerts across different severities (`CRITICAL`, `MEDIUM`) and projects (`Core Payments`, `Order Platform`).
- **When:** The user selects severity `CRITICAL` or project `Core Payments`.
- **Expected Result:**
  - Only matching alerts remain visible.

### Scenario 3: Alert Acknowledgment
- **Given:** An `OPEN` alert visible on `/risks-alerts`.
- **When:** The user clicks the **Acknowledge** action on that alert.
- **Expected Result:**
  - An acknowledgment API request is dispatched and the alert transitions to `ACKNOWLEDGED` without page reload.

### Scenario 4: Tenant Boundary Isolation
- **Given:** A user authenticated in `Tenant A`.
- **When:** A WebSocket frame or API payload contains an alert belonging to `Tenant B` (`tenant_id !== Tenant A`).
- **Expected Result:**
  - The foreign-tenant alert is ignored/rejected and **never** rendered in the `/risks-alerts` feed.
