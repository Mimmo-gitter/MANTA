"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  Copy,
  Crosshair,
  GitBranch,
  Loader2,
  X,
} from "lucide-react";
import { resolveSymbolKindStyle } from "@/lib/scip-flow-layout";
import { cn } from "@/lib/utils";
import type {
  ScipCallerLookupResponse,
  ScipGraphNode,
  ScipGraphResponse,
} from "@/types/scip-graph";

interface ScipSymbolMetadataDrawerProps {
  symbol: ScipGraphNode;
  graph: ScipGraphResponse;
  lookupResult?: ScipCallerLookupResponse | null;
  isExpanded: boolean;
  isExpanding: boolean;
  isFocusRoot: boolean;
  onFocusAsRoot: (symbolId: string) => void;
  onExpandNeighbors: (symbolId: string) => void;
  onSelectNeighbor: (symbolId: string) => void;
  onClose: () => void;
}

export function ScipSymbolMetadataDrawer({
  symbol,
  graph,
  lookupResult,
  isExpanded,
  isExpanding,
  isFocusRoot,
  onFocusAsRoot,
  onExpandNeighbors,
  onSelectNeighbor,
  onClose,
}: ScipSymbolMetadataDrawerProps) {
  const [copiedId, setCopiedId] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const kindStyle = resolveSymbolKindStyle(symbol.kind);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const { callers, callees } = useMemo(() => {
    const nodeById = new Map<string, ScipGraphNode>();
    for (const n of graph.nodes) {
      nodeById.set(n.id, n);
    }

    const callerMap = new Map<string, ScipGraphNode>();
    const calleeMap = new Map<string, ScipGraphNode>();

    for (const edge of graph.edges) {
      if (edge.target === symbol.id) {
        const callerNode = nodeById.get(edge.source);
        if (callerNode) callerMap.set(callerNode.id, callerNode);
      }
      if (edge.source === symbol.id) {
        const calleeNode = nodeById.get(edge.target);
        if (calleeNode) calleeMap.set(calleeNode.id, calleeNode);
      }
    }

    if (lookupResult?.node?.id === symbol.id) {
      for (const caller of lookupResult.callers) {
        callerMap.set(caller.id, caller);
      }
      for (const callee of lookupResult.callees) {
        calleeMap.set(callee.id, callee);
      }
    }

    const sortByName = (a: ScipGraphNode, b: ScipGraphNode) =>
      a.display_name.localeCompare(b.display_name);

    return {
      callers: Array.from(callerMap.values()).sort(sortByName),
      callees: Array.from(calleeMap.values()).sort(sortByName),
    };
  }, [graph.edges, graph.nodes, lookupResult, symbol.id]);

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(symbol.id);
      setCopiedId(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setCopiedId(false), 1600);
    } catch {
      setCopiedId(false);
    }
  };

  return (
    <aside
      aria-label="Symbol metadata drawer"
      data-testid="scip-symbol-drawer"
      className="flex max-h-[420px] w-full shrink-0 flex-col overflow-hidden border-t border-[#292e3d] bg-[#111522] lg:h-full lg:max-h-none lg:w-[300px] lg:border-l lg:border-t-0 xl:w-[340px]"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2.5 border-b border-[#292e3d] bg-[#1d2230] px-4 py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                "inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.04em]",
                kindStyle.badgeClass,
              )}
            >
              {kindStyle.label}
            </span>
            {isExpanding ? (
              <span className="inline-flex items-center gap-1 font-mono text-[0.6875rem] text-[#39d5e0]">
                <Loader2 className="size-2.5 animate-spin" aria-hidden="true" />
                <span>Expanding neighbors...</span>
              </span>
            ) : isExpanded ? (
              <span className="rounded border border-[#103c32] bg-[#103c32] px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase text-[#00e599]">
                Neighbors Expanded
              </span>
            ) : (
              <span className="font-mono text-[0.6875rem] text-[#929bad]">
                1-hop ready
              </span>
            )}
          </div>
          <h3
            data-testid="scip-symbol-drawer-name"
            className="mt-2 truncate font-mono text-sm font-semibold text-[#e2e8f0]"
            title={symbol.display_name}
          >
            {symbol.display_name}
          </h3>
        </div>

        <button
          type="button"
          onClick={onClose}
          data-testid="scip-symbol-drawer-close"
          aria-label="Close symbol metadata"
          className="flex size-7 shrink-0 items-center justify-center rounded-md border border-[#293651] bg-[#111522] text-[#929bad] transition-colors hover:border-[#64748b]/60 hover:text-white"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {/* Metadata Card */}
        <dl className="space-y-2.5 rounded-lg border border-[#252d3d] bg-[#0e121e] p-3 text-[0.6875rem]">
          <div>
            <dt className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#929bad]">
              Location
            </dt>
            <dd
              data-testid="scip-symbol-drawer-location"
              className="mt-0.5 break-all font-mono text-[#cbd5e1]"
            >
              {symbol.file_path}:{symbol.line}
            </dd>
          </div>

          <div>
            <dt className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#929bad]">
              Enclosing Scope
            </dt>
            <dd className="mt-0.5 truncate font-mono text-[#36d5df]" title={symbol.enclosing_symbol}>
              {symbol.enclosing_symbol || "Module scope"}
            </dd>
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <dt className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#929bad]">
                SCIP Symbol ID
              </dt>
              <button
                type="button"
                onClick={() => void handleCopyId()}
                className="inline-flex items-center gap-1 rounded border border-[#252d3d] bg-[#191e2b] px-1.5 py-0.5 font-mono text-[0.6875rem] text-[#cbd5e1] transition-colors hover:border-[#00e599]/50 hover:text-[#00e599]"
              >
                {copiedId ? (
                  <>
                    <Check className="size-2.5" aria-hidden="true" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="size-2.5" aria-hidden="true" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
            <dd
              data-testid="scip-symbol-drawer-id"
              className="mt-0.5 break-all font-mono text-[0.6875rem] text-[#929bad]"
            >
              {symbol.id}
            </dd>
          </div>
        </dl>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isFocusRoot}
            onClick={() => onFocusAsRoot(symbol.id)}
            data-testid="scip-symbol-focus-root-btn"
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#16d99b] px-3 py-1.5 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Crosshair className="size-3.5" aria-hidden="true" />
            <span>{isFocusRoot ? "Root Symbol" : "Focus as Root"}</span>
          </button>

          <button
            type="button"
            disabled={isExpanding}
            onClick={() => onExpandNeighbors(symbol.id)}
            data-testid="scip-symbol-expand-btn"
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3 py-1.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/55 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            <GitBranch className="size-3.5" aria-hidden="true" />
            <span>{isExpanding ? "Loading..." : "Expand"}</span>
          </button>
        </div>

        {/* Callers List */}
        <div>
          <h4 className="mb-1.5 flex items-center gap-1.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#929bad]">
            <ArrowDownLeft className="size-3 text-[#39d5e0]" aria-hidden="true" />
            <span>Callers ({callers.length})</span>
          </h4>
          {callers.length === 0 ? (
            <p className="rounded-lg border border-[#252d3d]/60 bg-[#0e121e] px-3 py-2 font-mono text-[0.6875rem] text-[#69778f]">
              No callers in current slice
            </p>
          ) : (
            <ul className="space-y-1">
              {callers.map((caller) => (
                <li key={caller.id}>
                  <button
                    type="button"
                    data-testid="scip-drawer-caller-item"
                    onClick={() => onSelectNeighbor(caller.id)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-[#252d3d] bg-[#191e2b] px-2.5 py-1.5 text-left transition-colors hover:border-[#39d5e0]/50 hover:bg-[#202636]"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-[0.6875rem] font-medium text-[#e2e8f0]">
                        {caller.display_name}
                      </p>
                      <p className="truncate font-mono text-[0.6875rem] text-[#929bad]">
                        {caller.file_path}:{caller.line}
                      </p>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Callees List */}
        <div>
          <h4 className="mb-1.5 flex items-center gap-1.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#929bad]">
            <ArrowUpRight className="size-3 text-[#00e599]" aria-hidden="true" />
            <span>Callees ({callees.length})</span>
          </h4>
          {callees.length === 0 ? (
            <p className="rounded-lg border border-[#252d3d]/60 bg-[#0e121e] px-3 py-2 font-mono text-[0.6875rem] text-[#69778f]">
              No callees in current slice
            </p>
          ) : (
            <ul className="space-y-1">
              {callees.map((callee) => (
                <li key={callee.id}>
                  <button
                    type="button"
                    data-testid="scip-drawer-callee-item"
                    onClick={() => onSelectNeighbor(callee.id)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-[#252d3d] bg-[#191e2b] px-2.5 py-1.5 text-left transition-colors hover:border-[#00e599]/50 hover:bg-[#202636]"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-[0.6875rem] font-medium text-[#e2e8f0]">
                        {callee.display_name}
                      </p>
                      <p className="truncate font-mono text-[0.6875rem] text-[#929bad]">
                        {callee.file_path}:{callee.line}
                      </p>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </aside>
  );
}
