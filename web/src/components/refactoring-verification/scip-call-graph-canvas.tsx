"use client";

import { useMemo } from "react";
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
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import { AlertTriangle, GitBranch } from "lucide-react";

import { buildScipFlowElements } from "@/lib/scip-flow-layout";
import { cn } from "@/lib/utils";
import type { ScipFlowEdge, ScipFlowNode, ScipGraphResponse } from "@/types/scip-graph";

function ScipSymbolNode({ data }: NodeProps<ScipFlowNode>) {
  const { symbol, role, isSelected, isStale, kindStyle, incomingCount, outgoingCount } = data;

  return (
    <div
      className={cn(
        "min-w-[215px] max-w-[248px] rounded-lg border bg-[#0b111c] px-3 py-2.5 shadow-lg transition-colors",
        isSelected
          ? isStale
            ? "border-[#f59e0b] bg-[#161005] shadow-[0_0_0_1px_rgba(245,158,11,0.45)]"
            : "border-[#00e599] bg-[#071f18] shadow-[0_0_0_1px_rgba(0,229,153,0.45)]"
          : kindStyle.borderClass,
      )}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2 !w-2 !border-[#070b11] !bg-[#38bdf8]"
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

        {role === "target" ? (
          <span
            className={cn(
              "font-mono text-[9px] font-semibold uppercase",
              isStale ? "text-[#fbbf24]" : "text-[#00e599]",
            )}
          >
            {isStale ? "STALE TARGET" : "TARGET"}
          </span>
        ) : (
          <span className="font-mono text-[9px] text-slate-500">
            {incomingCount} in · {outgoingCount} out
          </span>
        )}
      </div>

      <p className="truncate font-mono text-xs font-semibold text-slate-50" title={symbol.display_name}>
        {symbol.display_name}
      </p>
      <p className="mt-0.5 truncate font-mono text-[10px] text-slate-400" title={`${symbol.file_path}:${symbol.line}`}>
        {symbol.file_path}:{symbol.line}
      </p>

      <Handle
        type="source"
        position={Position.Right}
        className="!h-2 !w-2 !border-[#070b11] !bg-[#00e599]"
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
  onSelectSymbol?: (symbolId: string) => void;
  className?: string;
}

function ScipCallGraphCanvasInner({
  graph,
  focusSymbolId,
  selectedSymbolId,
  onSelectSymbol,
  className,
}: ScipCallGraphCanvasProps) {
  const { nodes, edges } = useMemo(() => {
    const built = buildScipFlowElements(graph, { focusSymbolId, selectedSymbolId });
    const isStale = graph.freshness === "STALE";
    const markedEdges: ScipFlowEdge[] = built.edges.map((edge) => ({
      ...edge,
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: isStale ? "#f59e0b" : edge.data?.isHighlighted ? "#00e599" : "#475569",
      },
    }));
    return { nodes: built.nodes, edges: markedEdges };
  }, [graph, focusSymbolId, selectedSymbolId]);

  if (nodes.length === 0) {
    return (
      <div
        className={cn(
          "flex h-full min-h-[360px] flex-col items-center justify-center rounded-lg border border-dashed border-[#334155] bg-[#070b11] p-6 text-center",
          className,
        )}
      >
        <GitBranch className="mb-2 h-6 w-6 text-slate-500" />
        <p className="font-mono text-xs font-semibold uppercase tracking-[0.04em] text-slate-300">
          No SCIP Call Graph Nodes Available
        </p>
        <p className="mt-1 max-w-md text-xs text-slate-400">
          Select a repository with a fresh SCIP protobuf index or look up a symbol to render its call graph.
        </p>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "relative h-full min-h-[420px] w-full overflow-hidden rounded-lg border border-[#1f2937] bg-[#070b11]",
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
        onNodeClick={(_, node) => onSelectSymbol?.(node.id)}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#1e293b" />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeColor={(node) => {
            const data = (node as ScipFlowNode).data;
            if (data?.isStale) return "#f59e0b";
            return data?.isSelected ? "#00e599" : data?.kindStyle?.accentHex ?? "#475569";
          }}
        />
        <Panel position="top-left">
          <div className="flex items-center gap-2 rounded-md border border-[#1f2937] bg-[#0d1117]/95 px-2.5 py-1.5 font-mono text-[11px] text-slate-300 shadow-md">
            {graph.freshness === "STALE" && (
              <AlertTriangle className="h-3.5 w-3.5 text-[#fbbf24]" />
            )}
            <span>
              {nodes.length} nodes · {edges.length} edges · {graph.lookup_ms.toFixed(1)}ms
            </span>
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
