import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildScipFlowElements,
  mergeScipCallerLookupIntoGraph,
  resolveSymbolKindStyle,
  SCIP_SYMBOL_KIND_TOKENS,
  searchScipSymbols,
} from "@/lib/scip-flow-layout";
import type { ScipCallerLookupResponse, ScipGraphResponse } from "@/types/scip-graph";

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

  it("assigns bidirectional columns cleanly when expanding neighbors on non-focus nodes", () => {
    const expandedGraph: ScipGraphResponse = {
      ...SAMPLE_GRAPH,
      nodes: [
        ...SAMPLE_GRAPH.nodes,
        {
          id: "sym:upstream-caller",
          display_name: "postWebhookRoute()",
          file_path: "src/routes/index.ts",
          line: 12,
          kind: "function",
          enclosing_symbol: "routes",
        },
        {
          id: "sym:caller-sibling-callee",
          display_name: "verifyWebhookHmac()",
          file_path: "src/lib/hmac.ts",
          line: 8,
          kind: "function",
          enclosing_symbol: "security",
        },
      ],
      edges: [
        ...SAMPLE_GRAPH.edges,
        { source: "sym:upstream-caller", target: "sym:caller", relation: "CALLS" },
        { source: "sym:caller", target: "sym:caller-sibling-callee", relation: "CALLS" },
      ],
    };

    const result = buildScipFlowElements(expandedGraph, {
      focusSymbolId: "sym:target",
      selectedSymbolId: "sym:caller",
      expandedNodeIds: new Set(["sym:caller"]),
    });

    const byId = new Map(result.nodes.map((node) => [node.id, node]));
    const upstream = byId.get("sym:upstream-caller");
    const caller = byId.get("sym:caller");
    const siblingCallee = byId.get("sym:caller-sibling-callee");
    const target = byId.get("sym:target");

    assert.ok(upstream && caller && siblingCallee && target);
    assert.ok(upstream.position.x < caller.position.x);
    assert.equal(siblingCallee.position.x, target.position.x);
    assert.equal(caller.data.isExpanded, true);
    assert.equal(caller.data.isSelected, true);
  });

  it("idempotently merges caller/callee lookups and preserves existing edge relations", () => {
    const lookup: ScipCallerLookupResponse = {
      repository_id: "repo-payments-api",
      commit_sha: "8f31c0d9",
      target_symbol: "sym:callee-b",
      lookup_ms: 0.72,
      node: SAMPLE_GRAPH.nodes[3],
      callers: [SAMPLE_GRAPH.nodes[0]],
      callees: [
        {
          id: "sym:db-insert",
          display_name: "insertLedgerRow()",
          file_path: "src/db/ledger.ts",
          line: 91,
          kind: "function",
          enclosing_symbol: "ledgerRepo",
        },
      ],
    };

    const firstMerge = mergeScipCallerLookupIntoGraph(SAMPLE_GRAPH, lookup);
    assert.equal(firstMerge.addedNodesCount, 1);
    assert.equal(firstMerge.addedEdgesCount, 1);
    assert.equal(firstMerge.graph.lookup_ms, 0.72);
    // Existing INSTANTIATES relation between sym:target -> sym:callee-b should stay intact
    const existingEdge = firstMerge.graph.edges.find(
      (e) => e.source === "sym:target" && e.target === "sym:callee-b",
    );
    assert.equal(existingEdge?.relation, "INSTANTIATES");

    // Second merge is strictly idempotent
    const secondMerge = mergeScipCallerLookupIntoGraph(firstMerge.graph, lookup);
    assert.equal(secondMerge.addedNodesCount, 0);
    assert.equal(secondMerge.addedEdgesCount, 0);
    assert.equal(secondMerge.graph.nodes.length, firstMerge.graph.nodes.length);

    // Unresolved lookup (node === null) is a safe no-op
    const noopMerge = mergeScipCallerLookupIntoGraph(firstMerge.graph, {
      ...lookup,
      node: null,
      callers: [],
      callees: [],
    });
    assert.equal(noopMerge.addedNodesCount, 0);
    assert.equal(noopMerge.addedEdgesCount, 0);
  });

  it("ranks SCIP symbol autocomplete matches cleanly", () => {
    const nodes = [
      ...SAMPLE_GRAPH.nodes,
      {
        id: "sym:pay-helper",
        display_name: "payment()",
        file_path: "src/services/helper.ts",
        line: 5,
        kind: "function",
        enclosing_symbol: "helper",
      },
    ];

    const matches = searchScipSymbols(nodes, "payment()", 5);
    assert.equal(matches[0].id, "sym:pay-helper");

    const pathMatches = searchScipSymbols(nodes, "redis-lock.ts", 5);
    assert.equal(pathMatches.length, 1);
    assert.equal(pathMatches[0].id, "sym:callee-a");
  });
});
