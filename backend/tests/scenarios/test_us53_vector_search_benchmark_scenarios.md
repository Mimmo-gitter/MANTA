# US-53: Vector Search Benchmark Gate (`Recall@5 >= 95%`, `p95 <= 10 ms`) Scenarios

**Task:** `SCRUM-616` (`TASK-406-2`: Write pytest vector benchmark gate (`Recall@5 >= 95%`, `p95 <= 10ms`) & archive report in `docs/benchmarks/`)  
**Parent Story:** `SCRUM-614` (`STORY-406` — `US-53`: 10,000-Vector Partitioned HNSW vs Exact Benchmark)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Modules:** [`backend/scripts/benchmark_vector_search.py`](../../scripts/benchmark_vector_search.py), [`backend/app/search/service.py`](../../app/search/service.py)  
**Authoritative Test Suite:** [`backend/tests/test_vector_search_benchmark.py`](../test_vector_search_benchmark.py)  
**Archived Report:** [`docs/benchmarks/vector-search-benchmark.md`](../../../docs/benchmarks/vector-search-benchmark.md)

---

## 1. Objective & Scope

Validate that MANTA's partitioned `pgvector` HNSW cosine similarity search (`anonymized_adrs`, `embedding_384` and `embedding_1536` with `m=16, ef_construction=64, hnsw.ef_search=64`):
1. **Recall Gate (`Recall@5 >= 95.0%`):** Matches at least 95% of exact flat-scan (`Seq Scan`) top-5 neighbors across 50 clustered queries on a 10,000-vector isolated tenant partition.
2. **Latency Gate (`p95 <= 10.0 ms`):** Achieves 95th-percentile query latency `<= 10.0 ms` under `eng_app_user` RLS enforcement.
3. **Partition Pruning & Index Usage:** `EXPLAIN (FORMAT JSON)` confirms `Index Scan` on the HNSW index and pruning to only the target tenant partition (`anonymized_adrs_t_<tenant_hex>`).
4. **Report Archival:** Generates deterministic JSON and Markdown benchmark reports archived under `docs/benchmarks/vector-search-benchmark.md`.

---

## 2. QA Verification Scenarios

### Scenario 1: 10,000-Vector Partitioned HNSW vs Exact Benchmark Gate (`384d` & `1536d`)
- **Given:** An isolated tenant partition (`anonymized_adrs_t_<tenant_hex>`) seeded with `10,000` L2-normalized clustered vectors for both `embedding_384` and `embedding_1536`, analyzed via `ANALYZE`, and queried as `eng_app_user` with `app.current_tenant_id` set.
- **When:** `run_vector_benchmark(num_vectors=10_000, num_queries=50, top_k=5, dimensions=[384, 1536], ef_search=64, seed=42)` executes.
- **Expected Result:**
  - `EXPLAIN (FORMAT JSON)` confirms `hnsw_index_used == True` and `hnsw_scanned_partitions == [report.partition_name]` for both `384d` and `1536d`.
  - `Recall@5 >= 0.95` (`>= 95.0%`) for both `384d` and `1536d`.
  - `hnsw.p95_ms <= 10.0` ms for both `384d` and `1536d`.

### Scenario 2: SLO Gate Enforcement & Report Serialization
- **Given:** Synthetic `BenchmarkReport` payloads representing passing (`Recall@5 = 0.98 / 0.96`, `p95 = 4.2 / 7.8 ms`) and failing (`Recall@5 = 0.94` or `p95 = 10.5 ms`) runs.
- **When:** `_evaluate_benchmark_gate()`, `format_markdown_report()`, and `format_json_report()` are executed.
- **Expected Result:**
  - Passing reports succeed and serialize cleanly to JSON and Markdown tables.
  - Any `Recall@5 < 0.95`, `p95 > 10.0 ms`, `Seq Scan` fallback (`hnsw_index_used is False`), or unpruned multi-partition scan raises `AssertionError`.

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Pytest Test(s) |
| --- | --- | --- |
| Automated test verifies `Recall@5 >= 95.0%` and `p95 <= 10 ms` | Scenario 1, 2 | `test_live_pgvector_benchmark_gate_recall_95_and_p95_10ms`, `test_vector_benchmark_gate_accepts_passing_slo_and_rejects_violations` |
| Benchmark math & report formatting | Scenario 2 | `test_clustered_vectors_and_exact_recall_at_5_baseline`, `test_vector_benchmark_gate_accepts_passing_slo_and_rejects_violations` |
| Benchmark report committed under `docs/benchmarks/` | Scenario 1 | [`docs/benchmarks/vector-search-benchmark.md`](../../../docs/benchmarks/vector-search-benchmark.md) |
