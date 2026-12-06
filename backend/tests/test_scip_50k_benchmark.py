"""SCRUM-520 / SCRUM-584 (TASK-320-3): 50,000-symbol synthetic SCIP RAM lookup benchmark (<1.5 ms median)."""

from __future__ import annotations

import statistics
import time

import pytest

from app.refactoring.scip_codec import (
    ScipCallEdge,
    ScipSymbolRecord,
    encode_scip_index,
)
from app.refactoring.symbol_graph import InMemorySymbolGraph


def _build_50k_symbol_graph() -> tuple[InMemorySymbolGraph, list[ScipSymbolRecord]]:
    num_symbols = 50_000
    symbols = [
        ScipSymbolRecord(
            symbol=f"scip-python manta bench50k deadbeef `pkg.mod{i // 250}`/fn_{i}().",
            display_name=f"fn_{i}",
            file_path=f"pkg/mod{i // 250}.py",
            line=(i % 250) + 1,
            kind="function",
        )
        for i in range(num_symbols)
    ]
    edges = [
        ScipCallEdge(
            caller=symbols[i].symbol,
            callee=symbols[i % 100].symbol,
        )
        for i in range(100, num_symbols)
    ]
    raw_bytes = encode_scip_index(symbols, edges)
    graph = InMemorySymbolGraph.from_protobuf_bytes(raw_bytes, commit_sha="deadbeef")
    return graph, symbols


@pytest.mark.parametrize("run_idx", [1, 2, 3])
def test_50k_symbol_synthetic_caller_lookup_median_under_1_5ms(run_idx: int) -> None:
    """Assert 50,000-symbol RAM graph caller lookups consistently achieve < 1.5 ms median."""
    graph, symbols = _build_50k_symbol_graph()
    assert graph.symbol_count == 50_000

    # Warm up CPU cache before timing
    _ = graph.get_callers(symbols[0].symbol, limit=50)

    latencies_ms: list[float] = []
    for i in range(200):
        target = symbols[i % 100].symbol
        t0 = time.perf_counter_ns()
        callers = graph.get_callers(target, limit=50)
        elapsed_ms = (time.perf_counter_ns() - t0) / 1_000_000.0
        assert len(callers) == 50
        latencies_ms.append(elapsed_ms)

    median_ms = statistics.median(latencies_ms)
    assert median_ms < 1.5, (
        f"Run {run_idx}: expected median caller lookup < 1.5 ms, got {median_ms:.4f} ms"
    )
