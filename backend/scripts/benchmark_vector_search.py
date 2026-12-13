"""SCRUM-615 (TASK-406-1 / US-53): 10,000-vector partitioned HNSW vs exact flat-scan benchmark."""

from __future__ import annotations

import argparse
import asyncio
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import random
import re
import sys
import time
from typing import Any, Iterable
import uuid

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import asyncpg  # noqa: E402

from app.config import settings  # noqa: E402


def _strip_asyncpg_driver(url: str) -> str:
    return url.replace("postgresql+asyncpg://", "postgresql://", 1)


def resolve_app_database_url(explicit_url: str | None = None) -> str:
    """Resolve runtime `eng_app_user` connection URL for RLS-enforced benchmark queries."""
    if explicit_url:
        return _strip_asyncpg_driver(explicit_url)
    return _strip_asyncpg_driver(os.getenv("DATABASE_URL") or settings.DATABASE_URL)


def resolve_admin_database_url(explicit_url: str | None = None) -> str:
    """Resolve administrative PostgreSQL URL for provisioning/seeding/teardown."""
    if explicit_url:
        return _strip_asyncpg_driver(explicit_url)
    env_url = os.getenv("MIGRATION_DATABASE_URL") or getattr(
        settings, "MIGRATION_DATABASE_URL", None
    )
    if env_url:
        return _strip_asyncpg_driver(env_url)
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", resolve_app_database_url())


def compute_percentile(values: list[float], percentile: float) -> float:
    """Linear-interpolated percentile (0-100) matching numpy's default method."""
    if not values:
        return 0.0
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    rank = (percentile / 100.0) * (len(ordered) - 1)
    low = int(math.floor(rank))
    high = int(math.ceil(rank))
    if low == high:
        return float(ordered[low])
    frac = rank - low
    return float(ordered[low] + (ordered[high] - ordered[low]) * frac)


def compute_recall_at_k(exact_ids: list[str], approx_ids: list[str], k: int) -> float:
    """Compute Recall@k for a single query comparing approximate hits against exact top-k."""
    if k <= 0:
        raise ValueError("k must be positive")
    truth = set(exact_ids[:k])
    if not truth:
        return 0.0
    hits = set(approx_ids[:k]) & truth
    return len(hits) / float(len(truth))


def l2_normalize(vec: list[float]) -> list[float]:
    """Return unit-length L2-normalized vector."""
    norm = math.sqrt(sum(v * v for v in vec))
    if norm <= 0.0:
        out = [0.0] * len(vec)
        if out:
            out[0] = 1.0
        return out
    inv = 1.0 / norm
    return [v * inv for v in vec]


def format_pgvector(vec: Iterable[float]) -> str:
    """Serialize vector coordinates into compact pgvector literal string."""
    return "[" + ",".join(f"{x:.6f}" for x in vec) + "]"


def build_clustered_unit_vectors(
    count: int,
    dim: int,
    *,
    rng: random.Random,
    num_clusters: int = 32,
    noise_scale: float = 0.25,
) -> list[list[float]]:
    """Generate deterministic L2-normalized vectors distributed across semantic clusters."""
    coord_sigma = noise_scale / math.sqrt(max(1, dim))
    centers = [
        l2_normalize([rng.gauss(0.0, 1.0) for _ in range(dim)])
        for _ in range(max(1, min(num_clusters, count)))
    ]
    vectors: list[list[float]] = []
    for idx in range(count):
        base = centers[idx % len(centers)]
        raw = [b + rng.gauss(0.0, coord_sigma) for b in base]
        vectors.append(l2_normalize(raw))
    return vectors


def build_query_vectors(
    corpus_vectors: list[list[float]],
    num_queries: int,
    *,
    rng: random.Random,
    noise_scale: float = 0.12,
) -> list[list[float]]:
    """Generate query vectors perturbed near corpus anchors so nearest neighbors are well-defined."""
    if not corpus_vectors:
        return []
    dim = len(corpus_vectors[0])
    coord_sigma = noise_scale / math.sqrt(max(1, dim))
    queries: list[list[float]] = []
    for _ in range(num_queries):
        anchor = corpus_vectors[rng.randrange(len(corpus_vectors))]
        queries.append(l2_normalize([x + rng.gauss(0.0, coord_sigma) for x in anchor]))
    return queries


def _collect_plan_relations(plan_node: dict[str, Any]) -> set[str]:
    rels: set[str] = set()
    rel = plan_node.get("Relation Name")
    if isinstance(rel, str):
        rels.add(rel)
    for child in plan_node.get("Plans", []) or []:
        if isinstance(child, dict):
            rels.update(_collect_plan_relations(child))
    return rels


def _collect_plan_node_types(plan_node: dict[str, Any]) -> list[str]:
    types: list[str] = []
    nt = plan_node.get("Node Type")
    if isinstance(nt, str):
        types.append(nt)
    for child in plan_node.get("Plans", []) or []:
        if isinstance(child, dict):
            types.extend(_collect_plan_node_types(child))
    return types


@dataclass(frozen=True)
class LatencyStats:
    p50_ms: float
    p95_ms: float
    p99_ms: float
    mean_ms: float


@dataclass(frozen=True)
class DimensionBenchmarkResult:
    dimension: int
    column: str
    num_vectors: int
    num_queries: int
    top_k: int
    ef_search: int
    recall_at_k: float
    hnsw: LatencyStats
    exact: LatencyStats
    speedup_p50: float
    speedup_p95: float
    hnsw_index_used: bool
    exact_seq_scan_used: bool
    hnsw_scanned_partitions: list[str]
    exact_scanned_partitions: list[str]


@dataclass(frozen=True)
class BenchmarkReport:
    generated_at: str
    tenant_id: str
    partition_name: str
    num_vectors: int
    num_queries: int
    top_k: int
    ef_search: int
    seed: int
    seed_duration_s: float
    results: list[DimensionBenchmarkResult]


def _summarize_latencies(latencies_ms: list[float]) -> LatencyStats:
    mean_val = sum(latencies_ms) / float(len(latencies_ms)) if latencies_ms else 0.0
    return LatencyStats(
        p50_ms=round(compute_percentile(latencies_ms, 50.0), 3),
        p95_ms=round(compute_percentile(latencies_ms, 95.0), 3),
        p99_ms=round(compute_percentile(latencies_ms, 99.0), 3),
        mean_ms=round(mean_val, 3),
    )


async def _measure_dimension(
    app_conn: asyncpg.Connection,
    *,
    tenant_id: uuid.UUID,
    dim: int,
    query_vectors: list[list[float]],
    top_k: int,
    ef_search: int,
    num_vectors: int,
) -> DimensionBenchmarkResult:
    col_name = f"embedding_{dim}"
    sql_search = f"""
        SELECT id::text
        FROM public.anonymized_adrs
        WHERE tenant_id = $1
          AND status = 'approved'
          AND sanitization_verified IS TRUE
          AND {col_name} IS NOT NULL
        ORDER BY {col_name} <=> $2::vector
        LIMIT $3
    """
    sql_explain = f"EXPLAIN (FORMAT JSON) {sql_search}"

    exact_hits: list[list[str]] = []
    exact_latencies_ms: list[float] = []
    hnsw_hits: list[list[str]] = []
    hnsw_latencies_ms: list[float] = []

    q_literals = [format_pgvector(qv) for qv in query_vectors]

    # 1. Exact flat-scan pass (force indexscan & bitmapscan off)
    async with app_conn.transaction():
        await app_conn.execute(
            "SELECT set_config('app.current_tenant_id', $1, true)", str(tenant_id)
        )
        await app_conn.execute("SET LOCAL enable_indexscan = off")
        await app_conn.execute("SET LOCAL enable_bitmapscan = off")
        await app_conn.execute("SET LOCAL enable_seqscan = on")

        explain_raw = await app_conn.fetchval(sql_explain, tenant_id, q_literals[0], top_k)
        exact_plan = (json.loads(explain_raw) if isinstance(explain_raw, str) else explain_raw)[0][
            "Plan"
        ]
        exact_parts = sorted(_collect_plan_relations(exact_plan))
        exact_nodes = _collect_plan_node_types(exact_plan)
        exact_seq_used = any("Seq Scan" in node for node in exact_nodes)

        # Warmup query before timing
        await app_conn.fetch(sql_search, tenant_id, q_literals[0], top_k)
        for ql in q_literals:
            t0 = time.perf_counter()
            rows = await app_conn.fetch(sql_search, tenant_id, ql, top_k)
            exact_latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            exact_hits.append([r["id"] for r in rows])

    # 2. HNSW partitioned index-scan pass
    async with app_conn.transaction():
        await app_conn.execute(
            "SELECT set_config('app.current_tenant_id', $1, true)", str(tenant_id)
        )
        await app_conn.execute("SET LOCAL enable_indexscan = on")
        await app_conn.execute("SET LOCAL enable_bitmapscan = on")
        await app_conn.execute(f"SET LOCAL hnsw.ef_search = {int(ef_search)}")
        if num_vectors < 1000:
            # Ensure Postgres uses HNSW index even on tiny test-scale corpora
            await app_conn.execute("SET LOCAL enable_seqscan = off")

        explain_raw = await app_conn.fetchval(sql_explain, tenant_id, q_literals[0], top_k)
        hnsw_plan = (json.loads(explain_raw) if isinstance(explain_raw, str) else explain_raw)[0][
            "Plan"
        ]
        hnsw_parts = sorted(_collect_plan_relations(hnsw_plan))
        hnsw_nodes = _collect_plan_node_types(hnsw_plan)
        hnsw_index_used = any("Index Scan" in node for node in hnsw_nodes)

        # Warmup pass
        for ql in q_literals[: min(3, len(q_literals))]:
            await app_conn.fetch(sql_search, tenant_id, ql, top_k)

        for ql in q_literals:
            t0 = time.perf_counter()
            rows = await app_conn.fetch(sql_search, tenant_id, ql, top_k)
            hnsw_latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            hnsw_hits.append([r["id"] for r in rows])

    recalls = [
        compute_recall_at_k(exact_ids, approx_ids, top_k)
        for exact_ids, approx_ids in zip(exact_hits, hnsw_hits)
    ]
    avg_recall = sum(recalls) / float(len(recalls)) if recalls else 0.0
    hnsw_stats = _summarize_latencies(hnsw_latencies_ms)
    exact_stats = _summarize_latencies(exact_latencies_ms)
    speedup_p50 = round(exact_stats.p50_ms / hnsw_stats.p50_ms, 2) if hnsw_stats.p50_ms > 0 else 0.0
    speedup_p95 = round(exact_stats.p95_ms / hnsw_stats.p95_ms, 2) if hnsw_stats.p95_ms > 0 else 0.0

    return DimensionBenchmarkResult(
        dimension=dim,
        column=col_name,
        num_vectors=num_vectors,
        num_queries=len(query_vectors),
        top_k=top_k,
        ef_search=ef_search,
        recall_at_k=round(avg_recall, 4),
        hnsw=hnsw_stats,
        exact=exact_stats,
        speedup_p50=speedup_p50,
        speedup_p95=speedup_p95,
        hnsw_index_used=hnsw_index_used,
        exact_seq_scan_used=exact_seq_used,
        hnsw_scanned_partitions=hnsw_parts,
        exact_scanned_partitions=exact_parts,
    )


async def run_vector_benchmark(
    *,
    num_vectors: int = 10_000,
    num_queries: int = 50,
    top_k: int = 5,
    dimensions: list[int] | None = None,
    ef_search: int = 64,
    batch_size: int = 500,
    seed: int = 42,
    admin_url: str | None = None,
    app_url: str | None = None,
    keep_tenant: bool = False,
) -> BenchmarkReport:
    """Provision an isolated tenant partition, seed synthetic vectors, and benchmark HNSW vs exact."""
    dims = dimensions or [384, 1536]
    for d in dims:
        if d not in (384, 1536):
            raise ValueError(f"Unsupported embedding dimension {d}; expected 384 or 1536")

    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    part_name = f"anonymized_adrs_t_{tenant_id.hex}"
    rng = random.Random(seed)
    resolved_admin_url = resolve_admin_database_url(admin_url)
    resolved_app_url = resolve_app_database_url(app_url)

    corpus_by_dim = {dim: build_clustered_unit_vectors(num_vectors, dim, rng=rng) for dim in dims}
    queries_by_dim = {
        dim: build_query_vectors(corpus_by_dim[dim], num_queries, rng=rng) for dim in dims
    }

    admin_conn = await asyncpg.connect(resolved_admin_url, statement_cache_size=0)
    app_conn: asyncpg.Connection | None = None
    try:
        suffix = tenant_id.hex[:8]
        user_id = await admin_conn.fetchval(
            """
            SELECT user_id FROM public.provision_tenant(
                p_name => $1,
                p_slug => $2,
                p_admin_email => $3,
                p_admin_name => $4,
                p_tenant_id => $5
            )
            """,
            f"Vector Bench {suffix}",
            f"vec-bench-{suffix}",
            f"bench-{suffix}@manta.local",
            f"Bench Admin {suffix}",
            tenant_id,
        )
        await admin_conn.execute(
            """
            INSERT INTO public.projects (
                id, tenant_id, created_by, name, slug,
                tier_sla_hours, authoritative_cd_signal, lead_time_first_commit_strategy,
                wip_limit_per_dev, pr_stale_threshold_hours, is_active, created_at, updated_at
            )
            VALUES (
                $1, $2, $3, $4, $5,
                48, 'github_deployments_api', 'feature_branch_root',
                3, 48, TRUE, now(), now()
            )
            """,
            project_id,
            tenant_id,
            user_id,
            f"Bench Project {suffix}",
            f"bench-proj-{suffix}",
        )

        # Seed synthetic normalized vectors into the isolated tenant partition
        t_seed_start = time.perf_counter()
        insert_sql = """
            INSERT INTO public.anonymized_adrs (
                tenant_id, id, project_id, title, decision_summary, architecture_pattern,
                visibility, status, sanitization_verified, approved_at, created_at, updated_at,
                embedding_384, embedding_1536
            ) VALUES (
                $1, $2, $3, $4, $5, $6,
                'TENANT_PRIVATE', 'approved', TRUE, $7, $7, $7,
                $8::vector, $9::vector
            )
        """
        now_utc = datetime.now(timezone.utc)
        vecs_384 = corpus_by_dim.get(384)
        vecs_1536 = corpus_by_dim.get(1536)

        for start in range(0, num_vectors, batch_size):
            end = min(start + batch_size, num_vectors)
            batch_rows = []
            for idx in range(start, end):
                v384 = format_pgvector(vecs_384[idx]) if vecs_384 is not None else None
                v1536 = format_pgvector(vecs_1536[idx]) if vecs_1536 is not None else None
                batch_rows.append(
                    (
                        tenant_id,
                        uuid.uuid4(),
                        project_id,
                        f"Synthetic Benchmark ADR #{idx}",
                        f"Synthetic normalized vector payload #{idx}",
                        f"pattern_{idx % 8}",
                        now_utc,
                        v384,
                        v1536,
                    )
                )
            await admin_conn.executemany(insert_sql, batch_rows)

        await admin_conn.execute(f"ANALYZE public.{part_name}")
        seed_duration_s = round(time.perf_counter() - t_seed_start, 3)

        app_conn = await asyncpg.connect(resolved_app_url, statement_cache_size=0)
        results: list[DimensionBenchmarkResult] = []
        for dim in dims:
            res = await _measure_dimension(
                app_conn,
                tenant_id=tenant_id,
                dim=dim,
                query_vectors=queries_by_dim[dim],
                top_k=top_k,
                ef_search=ef_search,
                num_vectors=num_vectors,
            )
            results.append(res)

        return BenchmarkReport(
            generated_at=datetime.now(timezone.utc).isoformat(),
            tenant_id=str(tenant_id),
            partition_name=part_name,
            num_vectors=num_vectors,
            num_queries=num_queries,
            top_k=top_k,
            ef_search=ef_search,
            seed=seed,
            seed_duration_s=seed_duration_s,
            results=results,
        )
    finally:
        if app_conn is not None:
            await app_conn.close()
        if not keep_tenant:
            await admin_conn.execute(
                "DELETE FROM public.anonymized_adrs WHERE tenant_id = $1", tenant_id
            )
            await admin_conn.execute("DELETE FROM public.projects WHERE tenant_id = $1", tenant_id)
            await admin_conn.execute(
                "DELETE FROM public.user_roles WHERE tenant_id = $1", tenant_id
            )
            await admin_conn.execute("DELETE FROM public.users WHERE tenant_id = $1", tenant_id)
            await admin_conn.execute("DELETE FROM public.tenants WHERE id = $1", tenant_id)
            await admin_conn.execute(f"DROP TABLE IF EXISTS public.{part_name}")
        await admin_conn.close()


def format_json_report(report: BenchmarkReport) -> str:
    """Serialize benchmark report as formatted JSON."""
    return json.dumps(asdict(report), indent=2)


def format_markdown_report(report: BenchmarkReport) -> str:
    """Render benchmark report as Markdown tables suitable for docs or PR summaries."""
    lines = [
        "# pgvector Partitioned HNSW vs Exact Flat-Scan Benchmark",
        "",
        f"- **Generated At:** `{report.generated_at}`",
        f"- **Tenant Partition:** `{report.partition_name}`",
        f"- **Vectors Seeded:** `{report.num_vectors}` (`{report.seed_duration_s}s`)",
        f"- **Queries Executed:** `{report.num_queries}` (`top_k={report.top_k}`, `hnsw.ef_search={report.ef_search}`, `seed={report.seed}`)",
        "",
        "| Dim | Recall@5 | HNSW p50 (ms) | HNSW p95 (ms) | HNSW p99 (ms) | Exact p50 (ms) | Exact p95 (ms) | Exact p99 (ms) | Speedup p50 | Index Scan | Scanned Partitions |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | --- |",
    ]
    for r in report.results:
        recall_str = f"{r.recall_at_k:.4f}"
        parts_str = ", ".join(r.hnsw_scanned_partitions)
        idx_str = "HNSW" if r.hnsw_index_used else "SeqScan"
        lines.append(
            f"| `{r.dimension}d` | {recall_str} | {r.hnsw.p50_ms:.3f} | {r.hnsw.p95_ms:.3f} | "
            f"{r.hnsw.p99_ms:.3f} | {r.exact.p50_ms:.3f} | {r.exact.p95_ms:.3f} | "
            f"{r.exact.p99_ms:.3f} | {r.speedup_p50:.2f}x | {idx_str} | `{parts_str}` |"
        )
    return "\n".join(lines)


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Benchmark partitioned pgvector HNSW vs exact flat scan for 384d and 1536d."
    )
    parser.add_argument("--num-vectors", type=int, default=10_000)
    parser.add_argument("--num-queries", type=int, default=50)
    parser.add_argument("--top-k", type=int, default=5)
    parser.add_argument("--ef-search", type=int, default=64)
    parser.add_argument("--batch-size", type=int, default=500)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--dimensions", default="384,1536")
    parser.add_argument("--format", choices=("json", "markdown", "both"), default="both")
    parser.add_argument("--json-out", type=Path, default=None)
    parser.add_argument("--markdown-out", type=Path, default=None)
    parser.add_argument("--keep-tenant", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    dims = [int(part.strip()) for part in args.dimensions.split(",") if part.strip()]
    report = asyncio.run(
        run_vector_benchmark(
            num_vectors=args.num_vectors,
            num_queries=args.num_queries,
            top_k=args.top_k,
            dimensions=dims,
            ef_search=args.ef_search,
            batch_size=args.batch_size,
            seed=args.seed,
            keep_tenant=args.keep_tenant,
        )
    )
    json_text = format_json_report(report)
    md_text = format_markdown_report(report)

    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json_text + "\n", encoding="utf-8")
    if args.markdown_out:
        args.markdown_out.parent.mkdir(parents=True, exist_ok=True)
        args.markdown_out.write_text(md_text + "\n", encoding="utf-8")

    if args.format in ("json", "both"):
        print(json_text)
    if args.format == "both":
        print("\n" + md_text)
    elif args.format == "markdown":
        print(md_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
