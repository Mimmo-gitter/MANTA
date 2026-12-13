import type {
  ScipCallerLookupResponse,
  ScipFlowEdge,
  ScipFlowNode,
  ScipGraphEdge,
  ScipGraphNode,
  ScipGraphResponse,
  ScipSymbolKindStyle,
  ScipSymbolRole,
} from "@/types/scip-graph";

const COLUMN_WIDTH_PX = 300;
const ROW_HEIGHT_PX = 128;
const ORIGIN_X_PX = 40;
const CENTER_Y_PX = 220;

const DEFAULT_KIND_STYLE: ScipSymbolKindStyle = {
  label: "SYMBOL",
  accentHex: "#94a3b8",
  badgeClass: "border-slate-500/40 bg-slate-500/15 text-slate-300",
  borderClass: "border-[#1f2937]",
};

/** Uniform SRS 3.7 obsidian/mint visual tokens mapped by SCIP symbol kind. */
export const SCIP_SYMBOL_KIND_TOKENS: Record<string, ScipSymbolKindStyle> = {
  function: {
    label: "FUNCTION",
    accentHex: "#38bdf8",
    badgeClass: "border-sky-400/40 bg-sky-400/15 text-sky-300",
    borderClass: "border-sky-400/35",
  },
  method: {
    label: "METHOD",
    accentHex: "#00e599",
    badgeClass: "border-[#00e599]/40 bg-[#00e599]/15 text-[#00e599]",
    borderClass: "border-[#00e599]/40",
  },
  class: {
    label: "CLASS",
    accentHex: "#a78bfa",
    badgeClass: "border-violet-400/40 bg-violet-400/15 text-violet-300",
    borderClass: "border-violet-400/35",
  },
  interface: {
    label: "INTERFACE",
    accentHex: "#34d399",
    badgeClass: "border-emerald-400/40 bg-emerald-400/15 text-emerald-300",
    borderClass: "border-emerald-400/35",
  },
  type: {
    label: "TYPE",
    accentHex: "#fbbf24",
    badgeClass: "border-amber-400/40 bg-amber-400/15 text-amber-300",
    borderClass: "border-amber-400/35",
  },
  struct: {
    label: "STRUCT",
    accentHex: "#fb923c",
    badgeClass: "border-orange-400/40 bg-orange-400/15 text-orange-300",
    borderClass: "border-orange-400/35",
  },
};

export interface BuildScipFlowOptions {
  focusSymbolId?: string | null;
  selectedSymbolId?: string | null;
  expandedNodeIds?: ReadonlySet<string>;
  expandingNodeIds?: ReadonlySet<string>;
}

export interface ScipGraphMergeResult {
  graph: ScipGraphResponse;
  addedNodesCount: number;
  addedEdgesCount: number;
}

export interface BuildScipFlowResult {
  nodes: ScipFlowNode[];
  edges: ScipFlowEdge[];
  selectedNodeId: string | null;
}

/** Resolve token styles for any raw SCIP symbol kind string with safe fallback. */
export function resolveSymbolKindStyle(kind: string): ScipSymbolKindStyle {
  const normalized = kind.trim().toLowerCase();
  return SCIP_SYMBOL_KIND_TOKENS[normalized] ?? DEFAULT_KIND_STYLE;
}

function pickPrimaryNodeId(
  nodes: ScipGraphNode[],
  incoming: Map<string, string[]>,
  outgoing: Map<string, string[]>,
  preferredId?: string | null,
): string | null {
  if (nodes.length === 0) return null;
  if (preferredId && nodes.some((node) => node.id === preferredId)) {
    return preferredId;
  }

  let bestNode = nodes[0];
  let bestDegree = -1;
  for (const node of nodes) {
    const degree = (incoming.get(node.id)?.length ?? 0) + (outgoing.get(node.id)?.length ?? 0);
    if (degree > bestDegree || (degree === bestDegree && node.id < bestNode.id)) {
      bestDegree = degree;
      bestNode = node;
    }
  }
  return bestNode.id;
}

function assignColumnLayers(
  nodes: ScipGraphNode[],
  focusId: string,
  incoming: Map<string, string[]>,
  outgoing: Map<string, string[]>,
): Map<string, number> {
  const layers = new Map<string, number>([[focusId, 0]]);
  const queue: string[] = [focusId];

  // Deterministic bidirectional BFS outward from the focal symbol: callers left, callees right.
  while (queue.length > 0) {
    const currentId = queue.shift() as string;
    const currentLayer = layers.get(currentId) ?? 0;

    for (const callerId of incoming.get(currentId) ?? []) {
      if (!layers.has(callerId)) {
        layers.set(callerId, currentLayer - 1);
        queue.push(callerId);
      }
    }

    for (const calleeId of outgoing.get(currentId) ?? []) {
      if (!layers.has(calleeId)) {
        layers.set(calleeId, currentLayer + 1);
        queue.push(calleeId);
      }
    }
  }

  for (const node of nodes) {
    if (!layers.has(node.id)) {
      layers.set(node.id, 0);
    }
  }
  return layers;
}

/**
 * Convert a backend `ScipGraphResponse` into deterministic, zero-overlap `@xyflow/react` nodes and edges.
 */
export function buildScipFlowElements(
  graph: ScipGraphResponse,
  options: BuildScipFlowOptions = {},
): BuildScipFlowResult {
  if (graph.nodes.length === 0) {
    return { nodes: [], edges: [], selectedNodeId: null };
  }

  const nodeIds = new Set(graph.nodes.map((node) => node.id));
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();

  for (const node of graph.nodes) {
    incoming.set(node.id, []);
    outgoing.set(node.id, []);
  }

  const seenEdgeIds = new Set<string>();
  const uniqueEdges: typeof graph.edges = [];
  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    const edgeId = `${edge.source}__${edge.relation}__${edge.target}`;
    if (seenEdgeIds.has(edgeId)) continue;
    seenEdgeIds.add(edgeId);
    uniqueEdges.push(edge);
    outgoing.get(edge.source)?.push(edge.target);
    incoming.get(edge.target)?.push(edge.source);
  }

  for (const list of incoming.values()) list.sort();
  for (const list of outgoing.values()) list.sort();

  const focusId = pickPrimaryNodeId(graph.nodes, incoming, outgoing, options.focusSymbolId);
  const selectedId =
    options.selectedSymbolId && nodeIds.has(options.selectedSymbolId)
      ? options.selectedSymbolId
      : focusId;

  if (!focusId) {
    return { nodes: [], edges: [], selectedNodeId: null };
  }

  const layers = assignColumnLayers(graph.nodes, focusId, incoming, outgoing);
  const minLayer = Math.min(...layers.values());
  const groupedByLayer = new Map<number, ScipGraphNode[]>();

  for (const node of [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id))) {
    const layer = layers.get(node.id) ?? 0;
    const bucket = groupedByLayer.get(layer) ?? [];
    bucket.push(node);
    groupedByLayer.set(layer, bucket);
  }

  const isStale = graph.freshness === "STALE";
  const flowNodes: ScipFlowNode[] = [];

  for (const [layer, bucket] of groupedByLayer.entries()) {
    const columnIndex = layer - minLayer;
    const totalHeight = (bucket.length - 1) * ROW_HEIGHT_PX;
    const startY = CENTER_Y_PX - totalHeight / 2;

    bucket.forEach((symbol, rowIndex) => {
      const role: ScipSymbolRole =
        symbol.id === focusId
          ? "target"
          : layer < 0
            ? "caller"
            : layer > 0
              ? "callee"
              : "neutral";

      flowNodes.push({
        id: symbol.id,
        type: "scipSymbol",
        position: {
          x: ORIGIN_X_PX + columnIndex * COLUMN_WIDTH_PX,
          y: Math.round(startY + rowIndex * ROW_HEIGHT_PX),
        },
        data: {
          symbol,
          role,
          isSelected: symbol.id === selectedId,
          isStale,
          isExpanded: options.expandedNodeIds?.has(symbol.id) ?? false,
          isExpanding: options.expandingNodeIds?.has(symbol.id) ?? false,
          kindStyle: resolveSymbolKindStyle(symbol.kind),
          incomingCount: incoming.get(symbol.id)?.length ?? 0,
          outgoingCount: outgoing.get(symbol.id)?.length ?? 0,
        },
      });
    });
  }

  const flowEdges: ScipFlowEdge[] = uniqueEdges.map((edge) => {
    const edgeId = `${edge.source}__${edge.relation}__${edge.target}`;
    const isHighlighted = edge.source === selectedId || edge.target === selectedId;
    return {
      id: edgeId,
      source: edge.source,
      target: edge.target,
      type: "smoothstep",
      animated: !isStale && isHighlighted,
      style: {
        stroke: isStale ? "#f59e0b" : isHighlighted ? "#00e599" : "#475569",
        strokeWidth: isHighlighted ? 2 : 1.5,
        opacity: isStale ? 0.65 : isHighlighted ? 1 : 0.75,
      },
      data: {
        relation: edge.relation,
        isHighlighted,
      },
    };
  });

  return { nodes: flowNodes, edges: flowEdges, selectedNodeId: selectedId };
}

/**
 * Idempotently merge a 1-hop `/scip-index/callers` lookup response into the active graph
 * without duplicating existing nodes or directed edges.
 */
export function mergeScipCallerLookupIntoGraph(
  graph: ScipGraphResponse,
  lookup: ScipCallerLookupResponse,
): ScipGraphMergeResult {
  if (!lookup.node) {
    return { graph, addedNodesCount: 0, addedEdgesCount: 0 };
  }

  const nodeMap = new Map<string, ScipGraphNode>();
  for (const node of graph.nodes) {
    nodeMap.set(node.id, node);
  }

  let addedNodesCount = 0;
  const upsertNode = (node: ScipGraphNode) => {
    if (!nodeMap.has(node.id)) {
      nodeMap.set(node.id, node);
      addedNodesCount += 1;
    }
  };

  upsertNode(lookup.node);
  for (const caller of lookup.callers) {
    upsertNode(caller);
  }
  for (const callee of lookup.callees) {
    upsertNode(callee);
  }

  const pairKeys = new Set<string>();
  const nextEdges: ScipGraphEdge[] = [];
  for (const edge of graph.edges) {
    const key = `${edge.source}__${edge.target}`;
    if (!pairKeys.has(key)) {
      pairKeys.add(key);
      nextEdges.push(edge);
    }
  }

  let addedEdgesCount = 0;
  const targetId = lookup.node.id;
  for (const caller of lookup.callers) {
    const key = `${caller.id}__${targetId}`;
    if (!pairKeys.has(key)) {
      pairKeys.add(key);
      nextEdges.push({ source: caller.id, target: targetId, relation: "calls" });
      addedEdgesCount += 1;
    }
  }
  for (const callee of lookup.callees) {
    const key = `${targetId}__${callee.id}`;
    if (!pairKeys.has(key)) {
      pairKeys.add(key);
      nextEdges.push({ source: targetId, target: callee.id, relation: "calls" });
      addedEdgesCount += 1;
    }
  }

  return {
    graph: {
      ...graph,
      nodes: Array.from(nodeMap.values()),
      edges: nextEdges,
      lookup_ms: lookup.lookup_ms,
    },
    addedNodesCount,
    addedEdgesCount,
  };
}

/** Rank SCIP symbols for autocomplete matching: exact > prefix > substring > file/enclosing > full ID. */
export function searchScipSymbols(
  nodes: readonly ScipGraphNode[],
  query: string,
  maxResults = 12,
): ScipGraphNode[] {
  if (nodes.length === 0 || maxResults < 1) return [];

  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return [...nodes]
      .sort((a, b) => a.display_name.localeCompare(b.display_name))
      .slice(0, maxResults);
  }

  const scored: Array<{ rank: number; node: ScipGraphNode }> = [];
  for (const node of nodes) {
    const display = node.display_name.toLowerCase();
    const pathAndScope = `${node.file_path} ${node.enclosing_symbol}`.toLowerCase();
    const fullId = node.id.toLowerCase();

    let rank = -1;
    if (display === normalized) {
      rank = 0;
    } else if (display.startsWith(normalized)) {
      rank = 1;
    } else if (display.includes(normalized)) {
      rank = 2;
    } else if (pathAndScope.includes(normalized)) {
      rank = 3;
    } else if (fullId.includes(normalized)) {
      rank = 4;
    }

    if (rank >= 0) {
      scored.push({ rank, node });
    }
  }

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.node.display_name.localeCompare(b.node.display_name);
  });

  return scored.slice(0, maxResults).map((entry) => entry.node);
}
