# US-55: SCIP Call Graph Symbol Selection, Neighbor Expansion & ABAC Access Scenarios

**Task:** `SCRUM-624` (`TASK-408-2`: Write Playwright E2E & unit tests verifying symbol selection, interactive neighbor expansion & ABAC access)  
**Parent Story:** `SCRUM-621` (`STORY-408` — `US-55`: Interactive SCIP Call Graph Explorer)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.50 SP (`1h` / `60m`)  
**Target Modules:** [`scip-call-graph-explorer.tsx`](../../../web/src/components/refactoring-verification/scip-call-graph-explorer.tsx), [`scip-flow-layout.ts`](../../../web/src/lib/scip-flow-layout.ts), [`router.py`](../../app/refactoring/router.py)  
**Authoritative Test Suites:** [`scip-call-graph-selection-and-abac.spec.ts`](../../../web/e2e/scip-call-graph-selection-and-abac.spec.ts), [`scip-call-graph-selection-and-abac.test.ts`](../../../web/tests/scip-call-graph-selection-and-abac.test.ts), [`test_scip_graph_abac.py`](../test_scip_graph_abac.py)

---

## 1. Objective & Scope

Validate that the SCIP Call Graph Explorer and backend SCIP endpoints:
1. **Symbol Selection & SCIP Edge Accuracy:** Selecting a symbol renders exact SCIP callers/callees nodes, exact React Flow edges (`<source>__<relation>__<target>`), and accurate `Callers` / `Callees` lists in the Symbol Metadata Drawer.
2. **Interactive Neighbor Expansion:** Clicking any graph node fetches 1-hop callers/callees, merges new upstream/downstream nodes and edges into the React Flow canvas without duplicating existing edges, and avoids duplicate API fetches on repeat clicks.
3. **RBAC & ABAC Access Control:** Unauthorized roles (`SCRUM_MASTER`) are denied access to the SCIP Call Graph UI and APIs (`403 Forbidden`), and `DEVELOPER` users who are not project members (`is_project_member == False`) are denied `/scip-graph` and `/scip-index/callers` with `HTTP 403` both in backend FastAPI routes and in the frontend UI.

---

## 2. QA Verification Scenarios

| Scenario | Description | Expected Result | Automated Test(s) |
| --- | --- | --- | --- |
| **Scenario 1** | Symbol selection & exact SCIP edge rendering | Exact nodes (`handleCheckoutWebhook()`, `processPayment()`, `acquireRedisLock()`), exact React Flow edges (`__CALLS__`), and drawer callers/callees | `scip-call-graph-selection-and-abac.spec.ts` #1, `scip-call-graph-selection-and-abac.test.ts` |
| **Scenario 2** | Interactive node-click neighbor expansion | Clicking upstream & downstream nodes expands `verifyWebhookSignature()` and `emitLockWaitMetric()` (`5 nodes · 4 edges`) with zero duplicate fetches | `scip-call-graph-selection-and-abac.spec.ts` #2, `scip-call-graph-selection-and-abac.test.ts` |
| **Scenario 3** | Unauthorized role RBAC denial (`SCRUM_MASTER`) | UI shows `scip-rbac-restricted` (`VIEW_TECH_DEBT_AND_SCIP_GRAPH`), fires 0 SCIP API calls; backend returns `403` | `scip-call-graph-selection-and-abac.spec.ts` #3, `test_scip_graph_abac.py` |
| **Scenario 4** | Unauthorized project ABAC denial (`DEVELOPER` non-member) | Backend returns `403 Forbidden`; UI renders `scip-explorer-error` with access-denied message and 0 graph nodes | `scip-call-graph-selection-and-abac.spec.ts` #4, `test_scip_graph_abac.py` |
