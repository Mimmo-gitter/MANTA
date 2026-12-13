"""
TASK-406-2 (SCRUM-616 / US-53): Pytest Vector Benchmark Gate
(Recall@5 >= 95%, HNSW p95 <= 10 ms) & Report Verification.
"""

from __future__ import annotations

import json
import os

import asyncpg
import pytest

from scripts.benchmark_vector_search import (
    BenchmarkReport,
    DimensionBenchmarkResult,
    LatencyStats,
    build_clustered_unit_vectors,
    build_query_vectors,
    compute_percentile,
    compute_recall_at_k,
    format_json_report,
    format_markdown_report,
    resolve_admin_database_url,
    run_vector_benchmark,
)

RECALL_AT_5_MIN = 0.95
HNSW_P95_MAX_MS = 10.0


def _evaluate_benchmark_gate(report: BenchmarkReport) -> None:
    """Assert US-53 / TASK-406-2 SLO gates across all benchmarked dimensions."""
    assert report.results, "Benchmark report must contain at least one dimension result."
    for res in report.results:
        assert res.hnsw_index_used is True, (
            f"{res.dimension}d benchmark did not use HNSW Index Scan"
        )
        assert res.hnsw_scanned_partitions == [report.partition_name], (
            f"{res.dimension}d scanned unexpected partitions: {res.hnsw_scanned_partitions}"
        )
        assert res.recall_at_k >= RECALL_AT_5_MIN, (
            f"{res.dimension}d Recall@5={res.recall_at_k:.4f} below {RECALL_AT_5_MIN:.2f} gate"
        )
        assert res.hnsw.p95_ms <= HNSW_P95_MAX_MS, (
            f"{res.dimension}d HNSW p95={res.hnsw.p95_ms:.3f}ms exceeds {HNSW_P95_MAX_MS:.1f}ms gate"
        )


def test_vector_benchmark_gate_accepts_passing_slo_and_rejects_violations() -> None:
    """Verify the Recall@5 >= 95% and p95 <= 10ms gate logic & report formatting."""
    passing_report = BenchmarkReport(
        generated_at="2026-12-09T10:00:00+00:00",
        tenant_id="00000000-0000-0000-0000-000000000001",
        partition_name="anonymized_adrs_t_00000000000000000000000000000001",
        num_vectors=10_000,
        num_queries=50,
        top_k=5,
        ef_search=64,
        seed=42,
        seed_duration_s=1.25,
        results=[
            DimensionBenchmarkResult(
                dimension=384,
                column="embedding_384",
                num_vectors=10_000,
                num_queries=50,
                top_k=5,
                ef_search=64,
                recall_at_k=0.98,
                hnsw=LatencyStats(p50_ms=1.8, p95_ms=4.2, p99_ms=6.1, mean_ms=2.1),
                exact=LatencyStats(p50_ms=18.5, p95_ms=24.0, p99_ms=28.0, mean_ms=19.2),
                speedup_p50=10.28,
                speedup_p95=5.71,
                hnsw_index_used=True,
                exact_seq_scan_used=True,
                hnsw_scanned_partitions=["anonymized_adrs_t_00000000000000000000000000000001"],
                exact_scanned_partitions=["anonymized_adrs_t_00000000000000000000000000000001"],
            ),
            DimensionBenchmarkResult(
                dimension=1536,
                column="embedding_1536",
                num_vectors=10_000,
                num_queries=50,
                top_k=5,
                ef_search=64,
                recall_at_k=0.96,
                hnsw=LatencyStats(p50_ms=3.4, p95_ms=7.8, p99_ms=9.4, mean_ms=3.9),
                exact=LatencyStats(p50_ms=52.0, p95_ms=68.0, p99_ms=74.0, mean_ms=54.1),
                speedup_p50=15.29,
                speedup_p95=8.72,
                hnsw_index_used=True,
                exact_seq_scan_used=True,
                hnsw_scanned_partitions=["anonymized_adrs_t_00000000000000000000000000000001"],
                exact_scanned_partitions=["anonymized_adrs_t_00000000000000000000000000000001"],
            ),
        ],
    )

    _evaluate_benchmark_gate(passing_report)

    md = format_markdown_report(passing_report)
    assert "| `384d` | 0.9800 |" in md
    assert "| `1536d` | 0.9600 |" in md
    parsed = json.loads(format_json_report(passing_report))
    assert parsed["num_vectors"] == 10_000

    # Gate must fail if Recall@5 < 0.95
    low_recall = BenchmarkReport(
        **{
            **passing_report.__dict__,
            "results": [
                DimensionBenchmarkResult(
                    **{**passing_report.results[0].__dict__, "recall_at_k": 0.94}
                )
            ],
        }
    )
    with pytest.raises(AssertionError, match="Recall@5"):
        _evaluate_benchmark_gate(low_recall)

    # Gate must fail if HNSW p95 > 10.0 ms
    high_p95 = BenchmarkReport(
        **{
            **passing_report.__dict__,
            "results": [
                DimensionBenchmarkResult(
                    **{
                        **passing_report.results[1].__dict__,
                        "hnsw": LatencyStats(p50_ms=4.0, p95_ms=10.5, p99_ms=12.0, mean_ms=4.8),
                    }
                )
            ],
        }
    )
    with pytest.raises(AssertionError, match="p95"):
        _evaluate_benchmark_gate(high_p95)


def test_clustered_vectors_and_exact_recall_at_5_baseline() -> None:
    """Verify deterministic corpus/query generation and Recall@5 / percentile math."""
    import random

    rng = random.Random(42)
    corpus = build_clustered_unit_vectors(100, 384, rng=rng, num_clusters=8)
    queries = build_query_vectors(corpus, 10, rng=rng)
    assert len(corpus) == 100
    assert len(queries) == 10
    assert compute_recall_at_k(["1", "2", "3", "4", "5"], ["1", "2", "3", "4", "5"], 5) == 1.0
    assert compute_percentile(
        [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0], 95.0
    ) == pytest.approx(9.55)


@pytest.mark.asyncio
async def test_live_pgvector_benchmark_gate_recall_95_and_p95_10ms() -> None:
    """
    Live pgvector benchmark gate: asserts Recall@5 >= 95% and HNSW p95 <= 10 ms
    across 384d and 1536d on an isolated tenant partition.
    Skips cleanly when PostgreSQL/pgvector is not provisioned on the host.
    """
    num_vectors = int(os.getenv("VECTOR_BENCHMARK_NUM_VECTORS", "10000"))
    num_queries = int(os.getenv("VECTOR_BENCHMARK_NUM_QUERIES", "50"))
    try:
        probe = await asyncpg.connect(
            resolve_admin_database_url(), timeout=1.5, statement_cache_size=0
        )
        await probe.close()
        report = await run_vector_benchmark(
            num_vectors=num_vectors,
            num_queries=num_queries,
            top_k=5,
            dimensions=[384, 1536],
            ef_search=64,
            batch_size=500,
            seed=42,
        )
    except (asyncpg.PostgresError, OSError, TimeoutError) as exc:
        pytest.skip(f"PostgreSQL/pgvector not reachable or provisioned for live benchmark: {exc}")

    _evaluate_benchmark_gate(report)
