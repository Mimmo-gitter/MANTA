# Bug Report: `/risks-alerts` Page Is Unimplemented (`PlaceholderPage` / "Coming Soon") — Blocking `TASK-308-2` (`SCRUM-547`)

**Task:** `SCRUM-547` (`TASK-308-2`: Write scenarios & Playwright E2E spec verifying live `/risks-alerts` updates without reload & tenant isolation)  
**Parent Story:** `SCRUM-508` (`STORY-308` — `US-36`: Live Risks & Alerts Feed)  
**Severity:** High (Feature / UI & API Missing — Blocks `TASK-308-2` Acceptance Criteria)  
**Reported By:** QA Automation (Matvii Yeromenko)  
**Date:** 2026-12-06  

---

## 1. Summary

Navigating to `/risks-alerts` renders a static `PlaceholderPage` (`"Coming Soon"`) instead of the live Risks & Alerts feed, WebSocket real-time update listener, severity/project filters, and alert acknowledgment UI. Consequently, both tests in [`web/e2e/risks-alerts-live.spec.ts`](../../../web/e2e/risks-alerts-live.spec.ts) fail.

---

## 2. Environment & Reproduction

- **Branch:** `feature/SCRUM-547_scenarios_&_Playwright_E2E_spec_verifying_live_risks-alerts_updates`
- **Frontend Server:** Next.js dev server (`http://localhost:3000`)
- **Command Run:**
  ```powershell
  cd web; npx playwright test e2e/risks-alerts-live.spec.ts --reporter=list
  ```

---

## 3. Observed Results (`2 failed`)

1. **Test 1 (`1. Renders live /risks-alerts feed (not Coming soon), receives WebSocket updates without reload, and blocks cross-tenant events`) — FAILED (`4.5s`):**
   - `expect(page.getByText(/Coming soon/i)).not.toBeVisible()` failed because `/risks-alerts` renders two `"Coming soon"` elements:
     - `<span ...>Coming Soon</span>`
     - `<p ...>Early-warning signals, delivery bottlenecks, and automated SLA risk notifications. Coming soon.</p>`
2. **Test 2 (`2. Filters alerts by severity/project and acknowledges an alert without reload`) — FAILED (`7.6s`):**
   - `expect(page.getByRole("button", { name: /acknowledge/i }).first()).toBeVisible()` timed out (`element(s) not found`).

---

## 4. Root Cause Analysis

1. **Frontend (`web/src/app/(portal)/risks-alerts/page.tsx`):**
   - Lines 1–12 still render `<PlaceholderPage title="Risks & Alerts" section="WORKSPACE" ... description="Early-warning signals, delivery bottlenecks, and automated SLA risk notifications. Coming soon." />`.
   - There is no live WebSocket subscription, no `active_risks` feed rendering, no severity/project filter controls, and no alert acknowledgment UI.
2. **Backend (`backend/app/`):**
   - While `backend/app/projects/dashboard_state.py` exposes `active_risks` in `/api/v1/projects/{id}/dashboard-state` and `backend/app/blockers/service.py` creates `RiskAlert` rows, no dedicated `/api/v1/risks` or alert-acknowledgment REST endpoint exists yet.

---

## 5. Expected Behavior (Acceptance Criteria)

- `/risks-alerts` renders the live Risks & Alerts feed without `"Coming Soon"` placeholders.
- Incoming WebSocket risk/alert events for the active `tenant_id` append/update in the UI **without page reload**.
- Foreign-tenant (`tenant_id !== activeTenantId`) WebSocket frames are ignored/rejected with **zero cross-tenant event leakage**.
- Users can filter alerts by severity and project and acknowledge `OPEN` alerts (`OPEN` → `ACKNOWLEDGED`) without reload.

---

## 6. Recommended Next Steps

1. Implement the `/risks-alerts` live feed UI, severity/project filters, WebSocket consumer (with strict `tenant_id` filtering), and acknowledge action in `web/src/app/(portal)/risks-alerts/page.tsx` (and backend acknowledge endpoint if not yet implemented).
2. Re-run `npx playwright test e2e/risks-alerts-live.spec.ts --reporter=list` to verify `TASK-308-2`.
