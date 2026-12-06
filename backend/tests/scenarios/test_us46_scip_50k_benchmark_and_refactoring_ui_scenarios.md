# US-46: SCIP 50,000-Symbol `<1.5 ms` Median Lookup Benchmark & `/refactoring-verification` UI Smoke Test Scenarios

**Task:** `SCRUM-584` (`TASK-320-3`: Write pytest 50k-symbol `<1.5ms` median lookup benchmark & `/refactoring-verification` UI smoke test)  
**Parent Story:** `SCRUM-520` (`STORY-320` — `US-46`: SCIP Code-Graph Indexing & RAM Lookup)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Modules:** [`backend/app/refactoring/scip_codec.py`](../../app/refactoring/scip_codec.py), [`backend/app/refactoring/scip_service.py`](../../app/refactoring/scip_service.py), [`web/src/app/(portal)/refactoring-verification/page.tsx`](../../../web/src/app/(portal)/refactoring-verification/page.tsx)  
**Authoritative Test Suites:** [`backend/tests/test_scip_50k_benchmark.py`](../test_scip_50k_benchmark.py), [`web/e2e/refactoring-verification-smoke.spec.ts`](../../../web/e2e/refactoring-verification-smoke.spec.ts)

---

## 1. Objective & Scope

Validate that MANTA's SCIP in-memory symbol graph and Refactoring & Verification UI meet performance and smoke-test requirements:
1. **50,000-Symbol Synthetic Benchmark:** Encoding 50,000 `ScipSymbolRecord` entries and call edges into SCIP protobuf bytes, loading `InMemorySymbolGraph.from_protobuf_bytes(...)`, and executing repeated `get_callers(...)` lookups consistently achieves **median latency `< 1.5 ms`**.
2. **`/refactoring-verification` UI Smoke Test:** Navigating to `/refactoring-verification` renders the page heading, KPI cards (`total repos`, `fresh`, `symbols`, `RAM graphs`), repository SCIP status matrix (`FRESH`, `STALE`, `MISSING`), and zero horizontal overflow on desktop (`1280x800`).

---

## 2. QA Verification Scenarios

### Scenario 1: 50,000-Symbol Synthetic RAM Graph `< 1.5 ms` Median Caller Lookup Benchmark
- **Given:** A synthetic SCIP protobuf index containing `50,000` `ScipSymbolRecord` nodes and `49,900` `ScipCallEdge` edges loaded via `InMemorySymbolGraph.from_protobuf_bytes(...)`.
- **When:** Warming up the graph and measuring `200` `graph.get_callers(symbol, limit=50)` calls with `time.perf_counter_ns()`.
- **Expected Result:**
  - `graph.symbol_count == 50_000`.
  - Every lookup returns `50` callers.
  - `statistics.median(latencies_ms) < 1.5` ms across repeated runs.

### Scenario 2: `/refactoring-verification` UI Smoke Test
- **Given:** An authenticated `DEVELOPER` session and mocked `/api/v1/refactoring/scip/status` returning `FRESH`, `STALE`, and `MISSING` repositories.
- **When:** Navigating to `/refactoring-verification` at `1280x800`.
- **Expected Result:**
  - Heading `"Refactoring & Verification"` is visible and no `"Coming soon"` placeholder appears.
  - `scip-ram-status-pill` and KPI strip (`scip-kpi-total-repos`, `scip-kpi-fresh-count`, `scip-kpi-symbols-count`, `scip-kpi-ram-count`) render expected values.
  - Zero horizontal overflow (`scrollWidth <= clientWidth`).
