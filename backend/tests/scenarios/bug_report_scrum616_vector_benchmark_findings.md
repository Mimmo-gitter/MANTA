# Bug Report: Vector Search Benchmark Gate & HNSW `ef_search` Findings (`SCRUM-616` / `TASK-406-2`)

**Task:** `SCRUM-616` (`TASK-406-2`: Write pytest vector benchmark gate (`Recall@5 >= 95%`, `p95 <= 10ms`) & archive report in `docs/benchmarks/`)  
**Parent Story:** `SCRUM-614` (`STORY-406` — `US-53`)  
**Severity:** Medium (Production `ef_search` Alignment & Test Threshold / Environment Gaps) — **Problem 1 RESOLVED in `e85dbec` (PR #243)**  
**Reported By:** QA Automation (Matvii Yeromenko)  
**Date:** 2026-12-09

---

## 1. Summary

During implementation and verification of `TASK-406-2` (`SCRUM-616`), auditing [`backend/scripts/benchmark_vector_search.py`](../../scripts/benchmark_vector_search.py), [`backend/tests/test_scrum615_vector_benchmark.py`](../test_scrum615_vector_benchmark.py), and [`backend/app/search/service.py`](../../app/search/service.py) surfaced **three problems**:

1. **[MEDIUM] Production `search_tenant_adrs()` (`backend/app/search/service.py`) does not set `hnsw.ef_search = 64`.**
2. **[MEDIUM] Existing `test_scrum615_vector_benchmark.py` checks `recall_at_k >= 0.8` (80%), omits the `p95 <= 10 ms` gate, and fails ungracefully when `manta_db` is not provisioned locally.**
3. **[ENV] Local Windows PostgreSQL (`localhost:5432`) lacks `manta_user` / `manta_db` (`InvalidPasswordError`), preventing live `pgvector` benchmark execution locally.**

---

## 2. Detailed Findings

### Problem 1 (Medium): Production Search Service Does Not Configure `hnsw.ef_search`

- **Location:** [`backend/app/search/service.py`](../../app/search/service.py#L71-L160) vs [`backend/scripts/benchmark_vector_search.py`](../../scripts/benchmark_vector_search.py#L271)
- **Root Cause:**
  - `benchmark_vector_search.py` explicitly executes `SET LOCAL hnsw.ef_search = 64` before running HNSW queries.
  - `backend/app/search/service.py` never executes `SET LOCAL hnsw.ef_search = 64`, falling back to `pgvector`'s default `hnsw.ef_search = 40`.
- **Impact:**
  - Production ADR semantic search may achieve lower `Recall@5` than the benchmarked `ef_search=64` configuration, especially on `1536d` vectors.
- **Recommended Fix:**
  - Execute `await session.execute(text("SET LOCAL hnsw.ef_search = 64"))` inside `get_tenant_db_context(...)` in `search_tenant_adrs()`.

### Problem 2 (Medium): `test_scrum615_vector_benchmark.py` Uses Looser Threshold (`0.8`) and No `p95` / DB-Skip Guard

- **Location:** [`backend/tests/test_scrum615_vector_benchmark.py`](../test_scrum615_vector_benchmark.py#L37-L65)
- **Root Cause:**
  - Line 58 asserts `assert res.recall_at_k >= 0.8` instead of `0.95`, and does not assert `res.hnsw.p95_ms <= 10.0`.
  - `test_live_vector_benchmark_runs_both_dimensions_and_emits_reports` does not catch `asyncpg.PostgresError` / `OSError` to `pytest.skip(...)` when run on a host without `manta_db`, causing a hard failure (`InvalidPasswordError`) locally.
- **Resolution in `TASK-406-2`:**
  - The new [`backend/tests/test_vector_search_benchmark.py`](../test_vector_search_benchmark.py) enforces `Recall@5 >= 0.95` and `HNSW p95 <= 10.0 ms` and skips cleanly when `pgvector` is unreachable/unprovisioned locally.

### Problem 3 (Environment): Local PostgreSQL (`localhost:5432`) Not Provisioned for `manta_db`

- **Command Run:** `python -m pytest backend/tests/test_scrum615_vector_benchmark.py -v`
- **Observed Error:**
  - `asyncpg.exceptions.InvalidPasswordError: password authentication failed for user "manta_user"`
- **Impact:**
  - Live `pgvector` benchmark numbers in [`docs/benchmarks/vector-search-benchmark.md`](../../../docs/benchmarks/vector-search-benchmark.md) are marked pending CI (`pgvector/pgvector:pg16`) execution rather than fabricated locally.

---

## 3. Resolution (`e85dbec` / PR #243)

- **Problem 1 Fixed:** [`backend/app/search/service.py`](../../app/search/service.py) now sets `hnsw.ef_search = 64` (`e85dbec`, PR #243 from `fix/SCRUM-615-616-hnsw-ef-search-and-noise-scaling`), and [`backend/scripts/benchmark_vector_search.py`](../../scripts/benchmark_vector_search.py) scales benchmark noise by `1 / sqrt(dim)`.
