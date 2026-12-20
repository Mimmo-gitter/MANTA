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
const ORIGIN_Y_PX = 40;
const NODE_EST_WIDTH_PX = 252;
const NODE_EST_HEIGHT_PX = 92;
const COMPONENT_GAP_X_PX = 120;
const COMPONENT_GAP_Y_PX = 96;
const SHELF_MAX_WIDTH_PX = 2400;
const ISOLATED_GRID_COLUMNS = 5;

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

function findConnectedComponents(
  nodes: ScipGraphNode[],
  incoming: Map<string, string[]>,
  outgoing: Map<string, string[]>,
): ScipGraphNode[][] {
  const nodeById = new Map<string, ScipGraphNode>(nodes.map((n) => [n.id, n]));
  const visited = new Set<string>();
  const components: ScipGraphNode[][] = [];

  for (const node of [...nodes].sort((a, b) => a.id.localeCompare(b.id))) {
    if (visited.has(node.id)) continue;
    const queue: string[] = [node.id];
    visited.add(node.id);
    const component: ScipGraphNode[] = [];

    while (queue.length > 0) {
      const currentId = queue.shift() as string;
      const currentNode = nodeById.get(currentId);
      if (currentNode) component.push(currentNode);

      const neighbors = [
        ...(incoming.get(currentId) ?? []),
        ...(outgoing.get(currentId) ?? []),
      ];
      for (const neighborId of neighbors) {
        if (!visited.has(neighborId) && nodeById.has(neighborId)) {
          visited.add(neighborId);
          queue.push(neighborId);
        }
      }
    }

    components.push(component);
  }

  return components;
}

interface PositionedComponent {
  width: number;
  height: number;
  items: Array<{
    symbol: ScipGraphNode;
    layer: number;
    role: ScipSymbolRole;
    localX: number;
    localY: number;
  }>;
}

function layoutConnectedComponent(
  componentNodes: ScipGraphNode[],
  rootId: string,
  isFocusComponent: boolean,
  incoming: Map<string, string[]>,
  outgoing: Map<string, string[]>,
): PositionedComponent {
  const layers = assignColumnLayers(componentNodes, rootId, incoming, outgoing);
  const minLayer = Math.min(...layers.values());
  const maxLayer = Math.max(...layers.values());
  const groupedByLayer = new Map<number, ScipGraphNode[]>();

  for (const node of [...componentNodes].sort((a, b) => a.id.localeCompare(b.id))) {
    const layer = layers.get(node.id) ?? 0;
    const bucket = groupedByLayer.get(layer) ?? [];
    bucket.push(node);
    groupedByLayer.set(layer, bucket);
  }

  let maxBucketSize = 1;
  for (const bucket of groupedByLayer.values()) {
    if (bucket.length > maxBucketSize) {
      maxBucketSize = bucket.length;
    }
  }

  const maxSpanY = (maxBucketSize - 1) * ROW_HEIGHT_PX;
  const items: PositionedComponent["items"] = [];

  for (const [layer, bucket] of groupedByLayer.entries()) {
    const columnIndex = layer - minLayer;
    const totalHeight = (bucket.length - 1) * ROW_HEIGHT_PX;
    const startY = (maxSpanY - totalHeight) / 2;

    bucket.forEach((symbol, rowIndex) => {
      const role: ScipSymbolRole =
        isFocusComponent && symbol.id === rootId
          ? "target"
          : layer < 0
            ? "caller"
            : layer > 0
              ? "callee"
              : "neutral";

      items.push({
        symbol,
        layer,
        role,
        localX: columnIndex * COLUMN_WIDTH_PX,
        localY: Math.round(startY + rowIndex * ROW_HEIGHT_PX),
      });
    });
  }

  return {
    width: (maxLayer - minLayer) * COLUMN_WIDTH_PX + NODE_EST_WIDTH_PX,
    height: maxSpanY + NODE_EST_HEIGHT_PX,
    items,
  };
}

/**
 * Compute node IDs belonging to the undirected connected component containing the focus symbol
 * (or the highest-degree primary node when no focus symbol is provided).
 */
export function computeScipFocusClusterNodeIds(
  graph: ScipGraphResponse,
  focusSymbolId?: string | null,
): Set<string> {
  if (graph.nodes.length === 0) return new Set();
  const nodeIds = new Set(graph.nodes.map((node) => node.id));
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  for (const node of graph.nodes) {
    incoming.set(node.id, []);
    outgoing.set(node.id, []);
  }
  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) continue;
    outgoing.get(edge.source)?.push(edge.target);
    incoming.get(edge.target)?.push(edge.source);
  }
  const focusId = pickPrimaryNodeId(graph.nodes, incoming, outgoing, focusSymbolId);
  if (!focusId) return new Set();

  const components = findConnectedComponents(graph.nodes, incoming, outgoing);
  const focusComp = components.find((comp) => comp.some((n) => n.id === focusId));
  return new Set((focusComp ?? []).map((n) => n.id));
}

/**
 * Convert a backend `ScipGraphResponse` into deterministic, zero-overlap `@xyflow/react` nodes and edges
 * using a 2D shelf layout grouped by undirected connected components.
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

  const isStale = graph.freshness === "STALE";
  const flowNodes: ScipFlowNode[] = [];

  const pushFlowNode = (
    symbol: ScipGraphNode,
    role: ScipSymbolRole,
    x: number,
    y: number,
  ) => {
    flowNodes.push({
      id: symbol.id,
      type: "scipSymbol",
      position: { x, y },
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
  };

  const components = findConnectedComponents(graph.nodes, incoming, outgoing);
  const multiNodeComponents: ScipGraphNode[][] = [];
  const isolatedNodes: ScipGraphNode[] = [];
  let focusComponent: ScipGraphNode[] | null = null;

  for (const component of components) {
    const containsFocus = component.some((node) => node.id === focusId);
    if (containsFocus && (component.length > 1 || options.focusSymbolId)) {
      focusComponent = component;
    } else if (component.length > 1) {
      multiNodeComponents.push(component);
    } else {
      isolatedNodes.push(component[0]);
    }
  }

  let nextShelfY = ORIGIN_Y_PX;
  let maxShelfWidth = SHELF_MAX_WIDTH_PX;

  if (focusComponent) {
    const focusLayout = layoutConnectedComponent(
      focusComponent,
      focusId,
      true,
      incoming,
      outgoing,
    );
    for (const item of focusLayout.items) {
      pushFlowNode(
        item.symbol,
        item.role,
        ORIGIN_X_PX + item.localX,
        ORIGIN_Y_PX + item.localY,
      );
    }
    nextShelfY = ORIGIN_Y_PX + focusLayout.height + COMPONENT_GAP_Y_PX;
    maxShelfWidth = Math.max(SHELF_MAX_WIDTH_PX, focusLayout.width);
  }

  if (multiNodeComponents.length > 0) {
    multiNodeComponents.sort((a, b) => {
      if (b.length !== a.length) return b.length - a.length;
      const aRoot = pickPrimaryNodeId(a, incoming, outgoing) ?? "";
      const bRoot = pickPrimaryNodeId(b, incoming, outgoing) ?? "";
      return aRoot.localeCompare(bRoot);
    });

    let shelfX = ORIGIN_X_PX;
    let shelfY = nextShelfY;
    let shelfRowHeight = 0;

    for (const component of multiNodeComponents) {
      const compRootId =
        pickPrimaryNodeId(component, incoming, outgoing) ?? component[0].id;
      const compLayout = layoutConnectedComponent(
        component,
        compRootId,
        false,
        incoming,
        outgoing,
      );

      if (
        shelfX > ORIGIN_X_PX &&
        shelfX + compLayout.width > ORIGIN_X_PX + maxShelfWidth
      ) {
        shelfX = ORIGIN_X_PX;
        shelfY += shelfRowHeight + COMPONENT_GAP_Y_PX;
        shelfRowHeight = 0;
      }

      for (const item of compLayout.items) {
        pushFlowNode(
          item.symbol,
          item.role,
          shelfX + item.localX,
          shelfY + item.localY,
        );
      }

      shelfX += compLayout.width + COMPONENT_GAP_X_PX;
      shelfRowHeight = Math.max(shelfRowHeight, compLayout.height);
    }

    nextShelfY = shelfY + shelfRowHeight + COMPONENT_GAP_Y_PX;
  }

  if (isolatedNodes.length > 0) {
    isolatedNodes.sort((a, b) => a.id.localeCompare(b.id));
    isolatedNodes.forEach((symbol, index) => {
      const col = index % ISOLATED_GRID_COLUMNS;
      const row = Math.floor(index / ISOLATED_GRID_COLUMNS);
      const role: ScipSymbolRole = symbol.id === focusId ? "target" : "neutral";
      pushFlowNode(
        symbol,
        role,
        ORIGIN_X_PX + col * COLUMN_WIDTH_PX,
        nextShelfY + row * ROW_HEIGHT_PX,
      );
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

  const edgeKeys = new Set<string>();
  const connectedPairs = new Set<string>();
  const nextEdges: ScipGraphEdge[] = [];
  for (const edge of graph.edges) {
    const key = `${edge.source}__${edge.relation}__${edge.target}`;
    if (!edgeKeys.has(key)) {
      edgeKeys.add(key);
      connectedPairs.add(`${edge.source}__${edge.target}`);
      nextEdges.push(edge);
    }
  }

  let addedEdgesCount = 0;
  const targetId = lookup.node.id;
  for (const caller of lookup.callers) {
    const pairKey = `${caller.id}__${targetId}`;
    const edgeKey = `${caller.id}__calls__${targetId}`;
    if (!edgeKeys.has(edgeKey) && !connectedPairs.has(pairKey)) {
      edgeKeys.add(edgeKey);
      connectedPairs.add(pairKey);
      nextEdges.push({ source: caller.id, target: targetId, relation: "calls" });
      addedEdgesCount += 1;
    }
  }
  for (const callee of lookup.callees) {
    const pairKey = `${targetId}__${callee.id}`;
    const edgeKey = `${targetId}__calls__${callee.id}`;
    if (!edgeKeys.has(edgeKey) && !connectedPairs.has(pairKey)) {
      edgeKeys.add(edgeKey);
      connectedPairs.add(pairKey);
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
