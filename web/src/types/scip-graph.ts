import type { Edge, Node } from "@xyflow/react";

export type ScipGraphFreshness = "FRESH" | "STALE" | "MISSING";

export interface ScipGraphNode {
  id: string;
  display_name: string;
  file_path: string;
  line: number;
  kind: string;
  enclosing_symbol: string;
}

export interface ScipGraphEdge {
  source: string;
  target: string;
  relation: string;
}

export interface ScipGraphResponse {
  project_id: string;
  repository_id: string | null;
  commit_sha: string | null;
  freshness: ScipGraphFreshness;
  symbols_count: number;
  nodes: ScipGraphNode[];
  edges: ScipGraphEdge[];
  lookup_ms: number;
}

export interface ScipCallerLookupResponse {
  repository_id: string;
  commit_sha: string;
  target_symbol: string;
  node: ScipGraphNode | null;
  callers: ScipGraphNode[];
  callees: ScipGraphNode[];
  lookup_ms: number;
}

export interface ScipGraphQueryParams {
  repository_id?: string;
  root_symbol?: string;
  depth?: number;
  limit?: number;
}

export interface ScipCallerLookupParams {
  symbol: string;
  depth?: number;
  limit?: number;
}

export type ScipSymbolRole = "target" | "caller" | "callee" | "neutral";

export interface ScipSymbolKindStyle {
  label: string;
  accentHex: string;
  badgeClass: string;
  borderClass: string;
}

export interface ScipFlowNodeData extends Record<string, unknown> {
  symbol: ScipGraphNode;
  role: ScipSymbolRole;
  isSelected: boolean;
  isStale: boolean;
  isExpanded?: boolean;
  isExpanding?: boolean;
  kindStyle: ScipSymbolKindStyle;
  incomingCount: number;
  outgoingCount: number;
}

export type ScipFlowNode = Node<ScipFlowNodeData, "scipSymbol">;
export type ScipFlowEdge = Edge<{ relation: string; isHighlighted: boolean }>;
