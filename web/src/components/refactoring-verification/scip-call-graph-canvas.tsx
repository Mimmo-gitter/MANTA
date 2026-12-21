"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import { AlertTriangle, Crosshair, GitBranch, Loader2, Maximize2 } from "lucide-react";

import {
  buildScipFlowElements,
  computeScipFocusClusterNodeIds,
} from "@/lib/scip-flow-layout";
import { cn } from "@/lib/utils";
import type { ScipFlowEdge, ScipFlowNode, ScipGraphResponse } from "@/types/scip-graph";

function ScipSymbolNode({ data }: NodeProps<ScipFlowNode>) {
  const {
    symbol,
    role,
    isSelected,
    isStale,
    isExpanded,
    isExpanding,
    kindStyle,
    incomingCount,
    outgoingCount,
  } = data;
  const isDimmed = Boolean((data as Record<string, unknown>).isDimmed);

  return (
    <div
      data-testid="scip-graph-node"
      data-symbol-id={symbol.id}
      className={cn(
        "min-w-[218px] max-w-[252px] cursor-pointer rounded-xl border bg-[#191e2b] px-3 py-2.5 shadow-lg transition-[opacity,border-color,background-color]",
        isDimmed && "opacity-40 hover:opacity-100",
        isSelected
          ? isStale
            ? "border-[#f4bd58] bg-[#382d20]/50 shadow-[0_0_0_1px_rgba(244,189,88,0.45)]"
            : "border-[#00e599] bg-[#103c32]/45 shadow-[0_0_0_1px_rgba(0,229,153,0.45)]"
          : "border-[#292e3d] hover:border-[#39d5e0]/55 hover:bg-[#202636]",
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2 !w-2 !border-[#0e121e] !bg-[#39d5e0]"
      />

      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span
          className={cn(
            "inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.04em]",
            kindStyle.badgeClass,
          )}
        >
          {kindStyle.label}
        </span>

        <div className="flex items-center gap-1.5">
          {isExpanding ? (
            <span
              className="inline-flex items-center gap-1 font-mono text-[0.6875rem] text-[#39d5e0]"
              aria-label="Expanding symbol neighbors"
            >
              <Loader2 className="size-2.5 animate-spin" aria-hidden="true" />
              <span>Loading</span>
            </span>
          ) : isExpanded ? (
            <span
              title="Neighbors loaded"
              className="inline-flex items-center gap-1 rounded border border-[#103c32] bg-[#103c32]/80 px-1 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase text-[#00e599]"
            >
              <span className="size-1 rounded-full bg-[#00e599]" aria-hidden="true" />
              <span>Expanded</span>
            </span>
          ) : null}

          {role === "target" ? (
            <span
              className={cn(
                "font-mono text-[0.6875rem] font-semibold uppercase",
                isStale ? "text-[#f4bd58]" : "text-[#00e599]",
              )}
            >
              {isStale ? "STALE TARGET" : "TARGET"}
            </span>
          ) : (
            <span className="font-mono text-[0.6875rem] text-[#929bad]">
              {incomingCount} in · {outgoingCount} out
            </span>
          )}
        </div>
      </div>

      <p
        className="truncate font-mono text-xs font-semibold text-[#e2e8f0]"
        title={symbol.display_name}
      >
        {symbol.display_name}
      </p>
      <p
        className="mt-0.5 truncate font-mono text-[0.6875rem] text-[#929bad]"
        title={`${symbol.file_path}:${symbol.line}`}
      >
        {symbol.file_path}:{symbol.line}
      </p>

      <Handle
        type="source"
        position={Position.Right}
        className="!h-2 !w-2 !border-[#0e121e] !bg-[#00e599]"
      />
    </div>
  );
}

const NODE_TYPES: NodeTypes = {
  scipSymbol: ScipSymbolNode,
};

export interface ScipCallGraphCanvasProps {
  graph: ScipGraphResponse;
  focusSymbolId?: string | null;
  selectedSymbolId?: string | null;
  expandedNodeIds?: ReadonlySet<string>;
  expandingNodeIds?: ReadonlySet<string>;
  fitViewKey?: string;
  onSelectSymbol?: (symbolId: string) => void;
  onNodeSelect?: (symbolId: string) => void;
  className?: string;
}

function ScipCallGraphCanvasInner({
  graph,
  focusSymbolId,
  selectedSymbolId,
  expandedNodeIds,
  expandingNodeIds,
  fitViewKey,
  onSelectSymbol,
  onNodeSelect,
  className,
}: ScipCallGraphCanvasProps) {
  const { fitView, getViewport, setCenter, viewportInitialized } = useReactFlow();
  const canvasContainerRef = useRef<HTMLDivElement | null>(null);

  const { nodes, edges, focusClusterNodeIds, selectedClusterNodeIds } = useMemo(() => {
    const built = buildScipFlowElements(graph, {
      focusSymbolId,
      selectedSymbolId,
      expandedNodeIds,
      expandingNodeIds,
    });
    const clusterIds = computeScipFocusClusterNodeIds(graph, focusSymbolId);

    const activeSelectedId = selectedSymbolId && graph.nodes.some((n) => n.id === selectedSymbolId)
      ? selectedSymbolId
      : null;
    const selectedCluster = activeSelectedId
      ? computeScipFocusClusterNodeIds(graph, activeSelectedId)
      : clusterIds;
    const shouldDim = Boolean(activeSelectedId) && graph.nodes.length > 6;
    const relatedIds = new Set<string>();
    if (shouldDim && activeSelectedId) {
      relatedIds.add(activeSelectedId);
      for (const edge of built.edges) {
        if (edge.source === activeSelectedId) relatedIds.add(edge.target);
        if (edge.target === activeSelectedId) relatedIds.add(edge.source);
      }
    }

    const decoratedNodes: ScipFlowNode[] = shouldDim
      ? built.nodes.map((node) => ({
          ...node,
          data: {
            ...node.data,
            isDimmed: !relatedIds.has(node.id),
          },
        }))
      : built.nodes;

    const isStale = graph.freshness === "STALE";
    const markedEdges: ScipFlowEdge[] = built.edges.map((edge) => ({
      ...edge,
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: isStale
          ? "#f4bd58"
          : edge.data?.isHighlighted
            ? "#00e599"
            : "#475569",
      },
    }));
    return {
      nodes: decoratedNodes,
      edges: markedEdges,
      focusClusterNodeIds: Array.from(clusterIds),
      selectedClusterNodeIds: Array.from(selectedCluster),
    };
  }, [graph, focusSymbolId, selectedSymbolId, expandedNodeIds, expandingNodeIds]);

  const focusClusterNodeIdsRef = useRef<string[]>(focusClusterNodeIds);
  focusClusterNodeIdsRef.current = focusClusterNodeIds;
  const lastAutoFitKeyRef = useRef<string | null>(null);
  const nodePositionsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const anchorFitKeyRef = useRef<string | null>(null);

  const handleFitFocus = useCallback(() => {
    const targetIds = selectedClusterNodeIds.map((id) => ({ id }));
    if (targetIds.length > 0) {
      void fitView({ nodes: targetIds, padding: 0.25, duration: 220 });
    } else {
      void fitView({ padding: 0.2, duration: 220 });
    }
  }, [fitView, selectedClusterNodeIds]);

  const handleFitAll = useCallback(() => {
    void fitView({ padding: 0.2, duration: 220 });
  }, [fitView]);

  useEffect(() => {
    if (nodes.length === 0) {
      lastAutoFitKeyRef.current = null;
      return;
    }
    if (!viewportInitialized) {
      return;
    }
    const normalizedKey = fitViewKey ?? "__default__";
    if (lastAutoFitKeyRef.current === normalizedKey) {
      return;
    }

    let cancelled = false;
    const clusterIds = focusClusterNodeIdsRef.current;
    const raf = window.requestAnimationFrame(() => {
      if (cancelled || lastAutoFitKeyRef.current === normalizedKey) {
        return;
      }
      const isFirstFit = lastAutoFitKeyRef.current === null;
      lastAutoFitKeyRef.current = normalizedKey;
      const duration = isFirstFit ? 0 : 220;

      if (nodes.length > 25 && clusterIds.length > 0 && clusterIds.length < nodes.length) {
        void fitView({
          nodes: clusterIds.map((id) => ({ id })),
          padding: 0.25,
          duration,
        });
      } else {
        void fitView({ padding: 0.2, duration });
      }
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
    };
  }, [fitViewKey, fitView, nodes.length, viewportInitialized]);

  useEffect(() => {
    const normalizedKey = fitViewKey ?? "__default__";
    const nextPositions = new Map<string, { x: number; y: number }>();
    for (const node of nodes) {
      nextPositions.set(node.id, node.position);
    }

    const raf = window.requestAnimationFrame(() => {
      if (
        lastAutoFitKeyRef.current === normalizedKey &&
        anchorFitKeyRef.current === normalizedKey &&
        selectedSymbolId &&
        nextPositions.has(selectedSymbolId)
      ) {
        const nodeCountGrew = nextPositions.size > nodePositionsRef.current.size;
        if (nodes.length <= 25 && nodeCountGrew) {
          void fitView({ padding: 0.2, duration: 180 });
        } else {
          const nextPos = nextPositions.get(selectedSymbolId)!;
          const prevPos = nodePositionsRef.current.get(selectedSymbolId);
          const moved = prevPos ? Math.hypot(nextPos.x - prevPos.x, nextPos.y - prevPos.y) > 40 : false;
          const cx = nextPos.x + 126;
          const cy = nextPos.y + 46;
          const vp = getViewport();
          const sx = cx * vp.zoom + vp.x;
          const sy = cy * vp.zoom + vp.y;
          const canvasEl = canvasContainerRef.current;
          const outOfBounds = Boolean(
            canvasEl &&
              canvasEl.clientWidth > 0 &&
              canvasEl.clientHeight > 0 &&
              (sx < 40 || sx > canvasEl.clientWidth - 40 || sy < 40 || sy > canvasEl.clientHeight - 40),
          );

          if (moved || outOfBounds) {
            void setCenter(cx, cy, { zoom: vp.zoom, duration: 180 });
          }
        }
      }

      nodePositionsRef.current = nextPositions;
      anchorFitKeyRef.current = normalizedKey;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [nodes, selectedSymbolId, fitViewKey, fitView, getViewport, setCenter]);

  if (nodes.length === 0) {
    return (
      <div
        className={cn(
          "flex h-full min-h-[280px] flex-col items-center justify-center rounded-xl border border-dashed border-[#292e3d] bg-[#0e121e] p-6 text-center",
          className,
        )}
      >
        <GitBranch className="mb-2 h-6 w-6 text-[#929bad]" />
        <p className="font-mono text-xs font-semibold uppercase tracking-[0.04em] text-[#e2e8f0]">
          No SCIP Call Graph Nodes Available
        </p>
        <p className="mt-1 max-w-md text-xs text-[#929bad]">
          Select a repository with a SCIP index or look up a symbol to explore its call graph.
        </p>
      </div>
    );
  }

  return (
    <div
      ref={canvasContainerRef}
      data-testid="scip-call-graph-canvas"
      className={cn(
        "relative h-full min-h-[340px] w-full overflow-hidden rounded-xl border border-[#292e3d] bg-[#0e121e]",
        className,
      )}
    >
      <div className="absolute inset-0">
        <ReactFlow
          className="manta-scip-flow h-full w-full"
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          fitViewOptions={{ padding: 0.2 }}
          minZoom={0.15}
          maxZoom={1.75}
          nodesDraggable={false}
          nodesConnectable={false}
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, node) => {
            onNodeSelect?.(node.id);
            onSelectSymbol?.(node.id);
          }}
        >
          <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#252d3d" />
          <Controls showInteractive={false} />
          <MiniMap
            className="hidden md:block"
            pannable
            zoomable
            nodeColor={(node) => {
              const data = (node as ScipFlowNode).data;
              if (data?.isStale) return "#f4bd58";
              return data?.isSelected ? "#00e599" : data?.kindStyle?.accentHex ?? "#475569";
            }}
          />
          <Panel position="top-left">
            <div className="flex max-w-[calc(100vw-4.5rem)] flex-wrap items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#111522]/95 px-2.5 py-1.5 font-mono text-[0.6875rem] text-[#cbd5e1] shadow-md backdrop-blur-sm sm:gap-2 sm:px-3">
              {graph.freshness === "STALE" && (
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#f4bd58]" aria-hidden="true" />
              )}
              <span data-testid="scip-graph-stats">
                {nodes.length} nodes · {edges.length} edges · {(graph.lookup_ms ?? 0).toFixed(1)}ms
              </span>
              {selectedClusterNodeIds.length > 0 && selectedClusterNodeIds.length < nodes.length && (
                <button
                  type="button"
                  onClick={handleFitFocus}
                  data-testid="scip-graph-focus-cluster-button"
                  title="Focus connected cluster"
                  className="inline-flex items-center gap-1 rounded border border-[#103c32] bg-[#103c32]/70 px-2 py-0.5 text-[0.6875rem] font-medium text-[#00e599] transition-colors hover:bg-[#144a3d]"
                >
                  <Crosshair className="size-2.5" aria-hidden="true" />
                  <span>Focus</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleFitAll}
                data-testid="scip-graph-fit-view-button"
                title="Fit entire graph to view"
                className="inline-flex items-center gap-1 rounded border border-[#252d3d] bg-[#191e2b] px-2 py-0.5 text-[0.6875rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#00e599]/50 hover:text-[#00e599]"
              >
                <Maximize2 className="size-2.5" aria-hidden="true" />
                <span>Fit All</span>
              </button>
            </div>
          </Panel>
        </ReactFlow>
      </div>
    </div>
  );
}

/**
 * Reusable obsidian/mint `@xyflow/react` canvas shell for MANTA SCIP call-graph exploration.
 */
export function ScipCallGraphCanvas(props: ScipCallGraphCanvasProps) {
  return (
    <ReactFlowProvider>
      <ScipCallGraphCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
