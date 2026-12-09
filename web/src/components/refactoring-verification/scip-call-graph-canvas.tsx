"use client";

import { useEffect, useMemo } from "react";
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
import { AlertTriangle, GitBranch, Loader2, Maximize2 } from "lucide-react";

import { buildScipFlowElements } from "@/lib/scip-flow-layout";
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

  return (
    <div
      data-testid="scip-graph-node"
      data-symbol-id={symbol.id}
      className={cn(
        "min-w-[218px] max-w-[252px] cursor-pointer rounded-xl border bg-[#191e2b] px-3 py-2.5 shadow-lg transition-colors",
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
            "inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.04em]",
            kindStyle.badgeClass,
          )}
        >
          {kindStyle.label}
        </span>

        <div className="flex items-center gap-1.5">
          {isExpanding ? (
            <span
              className="inline-flex items-center gap-1 font-mono text-[9px] text-[#39d5e0]"
              aria-label="Expanding symbol neighbors"
            >
              <Loader2 className="size-2.5 animate-spin" aria-hidden="true" />
              <span>Loading</span>
            </span>
          ) : isExpanded ? (
            <span
              title="Neighbors loaded"
              className="inline-flex items-center gap-1 rounded border border-[#103c32] bg-[#103c32]/80 px-1 py-0.2 font-mono text-[8.5px] font-semibold uppercase text-[#00e599]"
            >
              <span className="size-1 rounded-full bg-[#00e599]" aria-hidden="true" />
              <span>Expanded</span>
            </span>
          ) : null}

          {role === "target" ? (
            <span
              className={cn(
                "font-mono text-[9px] font-semibold uppercase",
                isStale ? "text-[#f4bd58]" : "text-[#00e599]",
              )}
            >
              {isStale ? "STALE TARGET" : "TARGET"}
            </span>
          ) : (
            <span className="font-mono text-[9px] text-[#929bad]">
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
        className="mt-0.5 truncate font-mono text-[10px] text-[#929bad]"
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
  const { fitView } = useReactFlow();

  const { nodes, edges } = useMemo(() => {
    const built = buildScipFlowElements(graph, {
      focusSymbolId,
      selectedSymbolId,
      expandedNodeIds,
      expandingNodeIds,
    });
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
    return { nodes: built.nodes, edges: markedEdges };
  }, [graph, focusSymbolId, selectedSymbolId, expandedNodeIds, expandingNodeIds]);

  useEffect(() => {
    if (nodes.length === 0) return;
    const raf = window.requestAnimationFrame(() => {
      void fitView({ padding: 0.2, duration: 220 });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [fitViewKey, fitView, nodes.length]);

  if (nodes.length === 0) {
    return (
      <div
        className={cn(
          "flex h-full min-h-[380px] flex-col items-center justify-center rounded-xl border border-dashed border-[#292e3d] bg-[#0e121e] p-6 text-center",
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
      data-testid="scip-call-graph-canvas"
      className={cn(
        "relative h-full min-h-[440px] w-full overflow-hidden rounded-xl border border-[#292e3d] bg-[#0e121e]",
        className,
      )}
    >
      <ReactFlow
        className="manta-scip-flow h-full w-full"
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        fitView
        fitViewOptions={{ padding: 0.2 }}
        minZoom={0.25}
        maxZoom={1.75}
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
          pannable
          zoomable
          nodeColor={(node) => {
            const data = (node as ScipFlowNode).data;
            if (data?.isStale) return "#f4bd58";
            return data?.isSelected ? "#00e599" : data?.kindStyle?.accentHex ?? "#475569";
          }}
        />
        <Panel position="top-left">
          <div className="flex items-center gap-2.5 rounded-lg border border-[#292e3d] bg-[#111522]/95 px-3 py-1.5 font-mono text-[11px] text-[#cbd5e1] shadow-md backdrop-blur-sm">
            {graph.freshness === "STALE" && (
              <AlertTriangle className="h-3.5 w-3.5 text-[#f4bd58]" aria-hidden="true" />
            )}
            <span data-testid="scip-graph-stats">
              {nodes.length} nodes · {edges.length} edges · {graph.lookup_ms.toFixed(1)}ms
            </span>
            <button
              type="button"
              onClick={() => void fitView({ padding: 0.2, duration: 220 })}
              data-testid="scip-graph-fit-view-button"
              title="Fit graph to view"
              className="inline-flex items-center gap-1 rounded border border-[#252d3d] bg-[#191e2b] px-2 py-0.5 text-[10px] font-medium text-[#e2e8f0] transition-colors hover:border-[#00e599]/50 hover:text-[#00e599]"
            >
              <Maximize2 className="size-2.5" aria-hidden="true" />
              <span>Fit</span>
            </button>
          </div>
        </Panel>
      </ReactFlow>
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
