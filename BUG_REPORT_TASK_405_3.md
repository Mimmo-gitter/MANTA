# Bug Report — TASK-405-3 (SCRUM-613 / SCRUM-610)

**Date:** 2026-12-11  
**Branch:** `feature/SCRUM-603_Fix_vacuous_CD_CVE_verification_test`  
**Context:** Discovered while implementing and running pytest & Playwright E2E specs for Global ADR publishing (`TASK-405-3`).

---

## Bug 1: `/adr-governance/[adrId]/diff` bypasses `ADRGlobalPublishModal` confirmation workflow

- **Severity:** High (Security / Governance Bypass)
- **Location:** `web/src/app/(portal)/adr-governance/[adrId]/diff/page.tsx`
- **Observed Behavior:**
  - When a `SOLUTION_ARCHITECT` opens `/adr-governance/[adrId]/diff` for an `approved`, `sanitization_verified=true` ADR and clicks **`Publish as GLOBAL`**, the page immediately fires `POST /api/v1/adrs/{id}/publish-global` without opening `ADRGlobalPublishModal` (skipping the Presidio/sanitization checklist and mandatory human confirmation checkbox).
  - By contrast, `/adr-governance` (`page.tsx`) and `/adr-governance/approved` (`approved/page.tsx`) open `ADRGlobalPublishModal` via `ADRReviewDrawer` and require checking the confirmation checkbox before calling `POST /api/v1/adrs/{id}/publish-global`.
- **Expected Behavior:**
  - Clicking **`Publish as GLOBAL`** on `/adr-governance/[adrId]/diff` should open `ADRGlobalPublishModal` and require explicit human confirmation before sending `POST /api/v1/adrs/{id}/publish-global`.

---

## Bug 2: Debug `console.log` left in `ADRReviewDrawer`

- **Severity:** Low
- **Location:** `web/src/components/adr-governance/adr-review-drawer.tsx` (lines 165–171)
- **Observed Behavior:**
  - Production component logs `console.log("[GLOBAL ADR PUBLISH DEBUG]", { canPublishGlobal, status, sanitization_verified, visibility, canPerformGlobalPublish })` on every render.
- **Expected Behavior:**
  - Remove debug `console.log` from `ADRReviewDrawer`.

---

## Bug 3: `StarletteDeprecationWarning` for `HTTP_422_UNPROCESSABLE_ENTITY`

- **Severity:** Low
- **Location:** `backend/app/adr/service.py` (line 578)
- **Observed Behavior:**
  - Running `pytest tests/test_task_405_3_global_adr_publishing.py -q` emits 5 warnings:
    `StarletteDeprecationWarning: 'HTTP_422_UNPROCESSABLE_ENTITY' is deprecated. Use 'HTTP_422_UNPROCESSABLE_CONTENT' instead.`
- **Expected Behavior:**
  - Replace `status.HTTP_422_UNPROCESSABLE_ENTITY` with `status.HTTP_422_UNPROCESSABLE_CONTENT`.
