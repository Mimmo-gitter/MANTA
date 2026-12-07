import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildScipFlowElements,
  resolveSymbolKindStyle,
  SCIP_SYMBOL_KIND_TOKENS,
} from "@/lib/scip-flow-layout";
import type { ScipGraphResponse } from "@/types/scip-graph";

const SAMPLE_GRAPH: ScipGraphResponse = {
  project_id: "proj-core-payments",
  repository_id: "repo-payments-api",
  commit_sha: "8f31c0d9",
  freshness: "FRESH",
  symbols_count: 4,
  lookup_ms: 0.9,
  nodes: [
    {
      id: "sym:target",
      display_name: "processPayment()",
      file_path: "src/services/payment.ts",
      line: 84,
      kind: "method",
      enclosing_symbol: "PaymentService",
    },
    {
      id: "sym:caller",
      display_name: "handleCheckoutWebhook()",
      file_path: "src/routes/webhooks.ts",
      line: 42,
      kind: "function",
      enclosing_symbol: "webhooks",
    },
    {
      id: "sym:callee-a",
      display_name: "acquireRedisLock()",
      file_path: "src/lib/redis-lock.ts",
      line: 19,
      kind: "function",
      enclosing_symbol: "redisLock",
    },
    {
      id: "sym:callee-b",
      display_name: "LedgerEntryWriter",
      file_path: "src/ledger/writer.ts",
      line: 53,
      kind: "class",
      enclosing_symbol: "ledger",
    },
  ],
  edges: [
    { source: "sym:caller", target: "sym:target", relation: "CALLS" },
    { source: "sym:target", target: "sym:callee-a", relation: "CALLS" },
    { source: "sym:target", target: "sym:callee-b", relation: "INSTANTIATES" },
    { source: "sym:target", target: "sym:callee-b", relation: "INSTANTIATES" },
  ],
};

describe("scip-flow-layout", () => {
  it("resolves SCIP symbol kind tokens uniformly with fallback for unknown kinds", () => {
    assert.equal(resolveSymbolKindStyle("METHOD").label, SCIP_SYMBOL_KIND_TOKENS.method.label);
    assert.equal(resolveSymbolKindStyle(" class ").accentHex, "#a78bfa");
    assert.equal(resolveSymbolKindStyle("unknown_kind").label, "SYMBOL");
  });

  it("maps caller -> target -> callee into left-to-right non-overlapping coordinates", () => {
    const result = buildScipFlowElements(SAMPLE_GRAPH, {
      focusSymbolId: "sym:target",
      selectedSymbolId: "sym:target",
    });

    assert.equal(result.selectedNodeId, "sym:target");
    assert.equal(result.nodes.length, 4);
    assert.equal(result.edges.length, 3);

    const byId = new Map(result.nodes.map((node) => [node.id, node]));
    const caller = byId.get("sym:caller");
    const target = byId.get("sym:target");
    const calleeA = byId.get("sym:callee-a");
    const calleeB = byId.get("sym:callee-b");

    assert.ok(caller && target && calleeA && calleeB);
    assert.ok(caller.position.x < target.position.x);
    assert.ok(target.position.x < calleeA.position.x);
    assert.equal(calleeA.position.x, calleeB.position.x);
    assert.notEqual(calleeA.position.y, calleeB.position.y);

    assert.equal(target.data.role, "target");
    assert.equal(target.data.isSelected, true);
    assert.equal(target.data.incomingCount, 1);
    assert.equal(target.data.outgoingCount, 2);
    assert.equal(caller.data.role, "caller");
    assert.equal(calleeA.data.role, "callee");
  });

  it("propagates STALE freshness flag and ignores dangling edges", () => {
    const staleGraph: ScipGraphResponse = {
      ...SAMPLE_GRAPH,
      freshness: "STALE",
      edges: [
        ...SAMPLE_GRAPH.edges,
        { source: "sym:target", target: "sym:missing", relation: "CALLS" },
      ],
    };

    const result = buildScipFlowElements(staleGraph, { focusSymbolId: "sym:target" });
    assert.equal(result.nodes.every((node) => node.data.isStale === true), true);
    assert.equal(result.edges.length, 3);
    assert.equal(result.edges.every((edge) => edge.animated === false), true);
  });

  it("handles empty SCIP graph payloads safely", () => {
    const empty: ScipGraphResponse = {
      project_id: "proj-empty",
      repository_id: null,
      commit_sha: null,
      freshness: "MISSING",
      symbols_count: 0,
      nodes: [],
      edges: [],
      lookup_ms: 0,
    };

    const result = buildScipFlowElements(empty);
    assert.deepEqual(result, { nodes: [], edges: [], selectedNodeId: null });
  });
});
