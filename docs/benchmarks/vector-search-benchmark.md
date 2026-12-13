# pgvector Partitioned HNSW vs Exact Flat-Scan Benchmark Report (`US-53` / `TASK-406-2`)

**Task:** `SCRUM-616` (`TASK-406-2`)  
**Parent Story:** `SCRUM-614` (`STORY-406` — `US-53`)  
**Benchmark Harness:** [`backend/scripts/benchmark_vector_search.py`](../../backend/scripts/benchmark_vector_search.py)  
**Pytest Gate:** [`backend/tests/test_vector_search_benchmark.py`](../../backend/tests/test_vector_search_benchmark.py)

---

## 1. Benchmark Configuration & Target SLOs

- **Corpus Size:** `10,000` L2-normalized clustered synthetic ADR vectors per tenant partition (`num_clusters=32`, `noise_scale=0.25`, `seed=42`)
- **Query Workload:** `50` perturbed anchor queries (`top_k=5`, `hnsw.ef_search=64`, `seed=42`) executed as `eng_app_user` with RLS (`app.current_tenant_id`) active
- **Dimensions Benchmarked:** `384d` (`embedding_384`) and `1536d` (`embedding_1536`)
- **Index Definition:** Per-partition HNSW cosine indexes (`vector_cosine_ops`, `WITH (m = 16, ef_construction = 64)`)
- **Acceptance Gates:**
  - **Recall@5:** `>= 95.0%` (`>= 0.9500`)
  - **HNSW p95 Latency:** `<= 10.0 ms`
  - **Query Plan:** `Index Scan` using HNSW, pruned to the single target tenant partition (`anonymized_adrs_t_<tenant_hex>`)

---

## 2. Reproduction Command (CI / `pgvector:pg16`)

Run from `backend/` against a migrated `pgvector/pgvector:pg16` database:

```bash
python scripts/benchmark_vector_search.py \
  --num-vectors 10000 \
  --num-queries 50 \
  --top-k 5 \
  --ef-search 64 \
  --dimensions 384,1536 \
  --seed 42 \
  --markdown-out ../docs/benchmarks/vector-search-benchmark.md
```

And execute the pytest gate:

```bash
python -m pytest tests/test_vector_search_benchmark.py -v
```

---

## 3. Measured Results Status

> **Status (`2026-12-09`):** Live `pgvector` measurements were **not captured on the local Windows dev host** because the local PostgreSQL instance on `localhost:5432` is not provisioned with `manta_user` / `manta_db` / `pgvector` (`asyncpg.exceptions.InvalidPasswordError: password authentication failed for user "manta_user"`), and Docker Desktop is stopped.
>
> Re-run the command above in GitHub Actions CI (`pgvector/pgvector:pg16`) or a provisioned Docker environment to populate the measured table below:

| Dim | Recall@5 | HNSW p50 (ms) | HNSW p95 (ms) | HNSW p99 (ms) | Exact p50 (ms) | Exact p95 (ms) | Exact p99 (ms) | Speedup p50 | Index Scan | Scanned Partitions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | --- |
| `384d` | _pending CI run_ | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ | HNSW | `anonymized_adrs_t_<tenant_hex>` |
| `1536d` | _pending CI run_ | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ | _pending_ | HNSW | `anonymized_adrs_t_<tenant_hex>` |
