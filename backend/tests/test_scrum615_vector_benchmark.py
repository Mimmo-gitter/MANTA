"""SCRUM-615 (TASK-406-1 / US-53): Vector search HNSW vs exact flat-scan benchmark tests."""

from __future__ import annotations

import json
import math
import random

import pytest

from scripts.benchmark_vector_search import (
    build_clustered_unit_vectors,
    compute_percentile,
    compute_recall_at_k,
    format_json_report,
    format_markdown_report,
    l2_normalize,
    run_vector_benchmark,
)


def test_vector_math_percentiles_recall_and_normalization() -> None:
    """Verify L2 normalization, percentiles, and Recall@5 calculation."""
    normed = l2_normalize([3.0, 4.0])
    assert math.isclose(math.sqrt(sum(x * x for x in normed)), 1.0, rel_tol=1e-6)

    rng = random.Random(123)
    vecs = build_clustered_unit_vectors(12, 384, rng=rng, num_clusters=4)
    assert len(vecs) == 12
    assert all(len(v) == 384 for v in vecs)
    assert all(math.isclose(math.sqrt(sum(x * x for x in v)), 1.0, rel_tol=1e-5) for v in vecs)

    assert compute_percentile([10.0, 20.0, 30.0, 40.0, 50.0], 50.0) == 30.0
    assert compute_recall_at_k(["a", "b", "c", "d", "e"], ["a", "b", "x", "d", "e"], 5) == 0.8


@pytest.mark.asyncio
async def test_live_vector_benchmark_runs_both_dimensions_and_emits_reports() -> None:
    """Run live Postgres pgvector HNSW vs exact benchmark on 384d & 1536d and validate report."""
    report = await run_vector_benchmark(
        num_vectors=200,
        num_queries=10,
        top_k=5,
        dimensions=[384, 1536],
        ef_search=64,
        batch_size=100,
        seed=7,
    )

    assert report.num_vectors == 200
    assert report.num_queries == 10
    assert len(report.results) == 2

    by_dim = {r.dimension: r for r in report.results}
    assert set(by_dim.keys()) == {384, 1536}
    for dim in (384, 1536):
        res = by_dim[dim]
        assert res.recall_at_k >= 0.8
        assert res.hnsw_index_used is True
        assert res.exact_seq_scan_used is True
        assert res.hnsw_scanned_partitions == [report.partition_name]
        assert res.exact_scanned_partitions == [report.partition_name]
        assert res.hnsw.p50_ms <= res.hnsw.p95_ms <= res.hnsw.p99_ms
        assert res.exact.p50_ms <= res.exact.p95_ms <= res.exact.p99_ms

    parsed_json = json.loads(format_json_report(report))
    assert parsed_json["partition_name"] == report.partition_name
    assert len(parsed_json["results"]) == 2

    md = format_markdown_report(report)
    assert "| `384d` |" in md
    assert "| `1536d` |" in md
    assert "Recall@5" in md
