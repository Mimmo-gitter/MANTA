# Bug Report: SCIP Call Graph Explorer 403 UX & Backend ABAC Test Bypass Findings (`SCRUM-624` / `TASK-408-2`)

**Task:** `SCRUM-624` (`TASK-408-2`: Write Playwright E2E & unit tests verifying symbol selection, interactive neighbor expansion & ABAC access)  
**Parent Story:** `SCRUM-621` (`STORY-408` — `US-55`)  
**Severity:** Low / Medium (UX Error Heading on 403 & Existing Test Suite ABAC Bypass)  
**Reported By:** QA Automation (Matvii Yeromenko)  
**Date:** 2026-12-10

---

## 1. Summary

During live Playwright E2E verification and backend ABAC test authoring for `TASK-408-2`, **two minor issues** were identified:

1. **[LOW] `ScipCallGraphExplorer` (`scip-call-graph-explorer.tsx`) displays generic `"Failed to load SCIP call graph"` heading on `HTTP 403` ABAC denial.**
2. **[MEDIUM] Existing `backend/tests/test_scip_indexing_and_graph.py` globally enables `bypass_project_abac`, masking project-membership ABAC regressions.**

---

## 2. Detailed Findings

### Issue 1 (Low): Generic Error Heading on `HTTP 403` in `ScipCallGraphExplorer`

- **Location:** [`web/src/components/refactoring-verification/scip-call-graph-explorer.tsx`](../../../web/src/components/refactoring-verification/scip-call-graph-explorer.tsx#L762-L788)
- **Observed Behavior (verified on live `http://localhost:3000` via Playwright):**
  - When `/api/v1/refactoring/projects/{id}/scip-graph` returns `HTTP 403` (`"Access denied: user is not a member of this project."`), `scip-explorer-error` blocks graph rendering cleanly, but its `<h3>` heading only checks `scipGraphQuery.error.status === 404` and therefore displays `"Failed to load SCIP call graph"` instead of `"Access denied"` (and still shows a `Retry` button for a deterministic `403`).
- **Recommended Fix:**
  - Add a `scipGraphQuery.error.status === 403` branch in `scip-call-graph-explorer.tsx` showing `"Access denied to project SCIP graph"` and hiding the `Retry` button on `403`.

### Issue 2 (Medium): `test_scip_indexing_and_graph.py` Globally Bypasses `is_project_member`

- **Location:** [`backend/tests/test_scip_indexing_and_graph.py`](../test_scip_indexing_and_graph.py#L43)
- **Root Cause:**
  - `pytestmark = pytest.mark.usefixtures("bypass_project_abac")` patches `app.projects.access.is_project_member` to always return `True`, so project-level ABAC denial (`403 Forbidden` for non-member `DEVELOPER` users) was never exercised in that suite.
- **Resolution in `TASK-408-2`:**
  - Added [`backend/tests/test_scip_graph_abac.py`](../test_scip_graph_abac.py) without `bypass_project_abac` to verify `200 OK` for project members, `403 Forbidden` for non-member `DEVELOPER`s, `403 Forbidden` for `SCRUM_MASTER`, and `200 OK` for `TENANT_ADMIN`.
