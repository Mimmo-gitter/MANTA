"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  GitBranch,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import {
  FilterDropdown,
  type FilterDropdownOption,
} from "@/components/ui/filter-dropdown";
import { useScipGraphQuery } from "@/hooks/use-scip-indexes";
import { isApiHttpError } from "@/lib/api-client";
import {
  mergeScipCallerLookupIntoGraph,
  resolveSymbolKindStyle,
  searchScipSymbols,
} from "@/lib/scip-flow-layout";
import { formatShortSha, getScipSymbolCallers } from "@/lib/scip-index-api";
import { cn } from "@/lib/utils";
import type {
  ScipCallerLookupResponse,
  ScipGraphNode,
  ScipGraphResponse,
} from "@/types/scip-graph";
import type {
  ScipRepositoryStatusItem,
  TriggerScipIndexResponse,
} from "@/types/scip-index";
import { ScipCallGraphCanvas } from "./scip-call-graph-canvas";
import { ScipFreshnessBadge } from "./scip-freshness-badge";
import { ScipSymbolMetadataDrawer } from "./scip-symbol-metadata-drawer";

interface QueuedJobRef {
  job: TriggerScipIndexResponse;
}

interface ScipCallGraphExplorerProps {
  repositories: readonly ScipRepositoryStatusItem[];
  selectedRepoId: string;
  onSelectRepo: (repoId: string) => void;
  getProjectName: (projectId: string) => string;
  canTrigger: boolean;
  onOpenTriggerModal: (repo: ScipRepositoryStatusItem) => void;
  queuedByRepo: Record<string, QueuedJobRef>;
}

const SLICE_LIMIT = 200;

export function ScipCallGraphExplorer({
  repositories,
  selectedRepoId,
  onSelectRepo,
  getProjectName,
  canTrigger,
  onOpenTriggerModal,
  queuedByRepo,
}: ScipCallGraphExplorerProps) {
  const searchInputId = useId();
  const listboxId = useId();
  const searchContainerRef = useRef<HTMLDivElement>(null);
  const requestGenRef = useRef(0);
  const hydratedSliceKeyRef = useRef<string | null>(null);

  const activeRepo = useMemo(() => {
    if (repositories.length === 0) return null;
    if (selectedRepoId) {
      const exact = repositories.find((r) => r.repository_id === selectedRepoId);
      if (exact) return exact;
    }
    return (
      repositories.find((r) => r.freshness === "FRESH") ??
      repositories.find((r) => r.freshness === "STALE") ??
      repositories[0]
    );
  }, [repositories, selectedRepoId]);

  const [rootSymbol, setRootSymbol] = useState<string | null>(null);
  const [depth, setDepth] = useState<1 | 2 | 3>(1);
  const [activeGraph, setActiveGraph] = useState<ScipGraphResponse | null>(null);
  const [knownSymbols, setKnownSymbols] = useState<Map<string, ScipGraphNode>>(
    () => new Map(),
  );
  const [selectedSymbolId, setSelectedSymbolId] = useState<string | null>(null);
  const [expandedNodeIds, setExpandedNodeIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [expandingNodeIds, setExpandingNodeIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [lookupCache, setLookupCache] = useState<
    Record<string, ScipCallerLookupResponse>
  >({});

  const [searchInput, setSearchInput] = useState("");
  const [searchDropdownOpen, setSearchDropdownOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [expandError, setExpandError] = useState<string | null>(null);
  const [isLookingUpSymbol, setIsLookingUpSymbol] = useState(false);
  const [hideIsolatedOverride, setHideIsolatedOverride] = useState<boolean | null>(null);

  const canQueryGraph = Boolean(
    activeRepo && activeRepo.freshness !== "MISSING",
  );
  const activeRepoId = activeRepo?.repository_id ?? "";
  const activeProjectId = activeRepo?.project_id ?? "";
  const prevRepoIdRef = useRef<string>(activeRepoId);

  // Reset stale graph state whenever activeRepoId changes externally (e.g. URL/project filter)
  useEffect(() => {
    if (prevRepoIdRef.current === activeRepoId) return;
    prevRepoIdRef.current = activeRepoId;
    requestGenRef.current += 1;
    hydratedSliceKeyRef.current = null;
    setRootSymbol(null);
    setActiveGraph(null);
    setKnownSymbols(new Map());
    setSelectedSymbolId(null);
    setExpandedNodeIds(new Set());
    setExpandingNodeIds(new Set());
    setLookupCache({});
    setSearchInput("");
    setSearchDropdownOpen(false);
    setLookupError(null);
    setExpandError(null);
    setHideIsolatedOverride(null);
  }, [activeRepoId]);

  const sliceKey = `${activeRepoId}::${rootSymbol ?? "__default__"}::${depth}`;

  const scipGraphQuery = useScipGraphQuery({
    projectId: activeProjectId,
    repositoryId: activeRepoId,
    rootSymbol,
    depth,
    limit: SLICE_LIMIT,
    enabled: canQueryGraph,
  });

  // Hydrate working graph when a new or cached slice payload arrives
  useEffect(() => {
    const data = scipGraphQuery.data;
    if (!data || !activeRepoId || scipGraphQuery.isPlaceholderData) return;
    if (data.repository_id && data.repository_id !== activeRepoId) return;
    if (hydratedSliceKeyRef.current === sliceKey && activeGraph !== null) return;

    hydratedSliceKeyRef.current = sliceKey;

    let nextGraph = data;
    if (rootSymbol && lookupCache[rootSymbol]) {
      nextGraph = mergeScipCallerLookupIntoGraph(
        nextGraph,
        lookupCache[rootSymbol],
      ).graph;
    }

    setActiveGraph(nextGraph);
    setKnownSymbols((prev) => {
      const merged = new Map(prev);
      for (const node of nextGraph.nodes) {
        merged.set(node.id, node);
      }
      return merged;
    });

    if (rootSymbol) {
      const resolvedRoot =
        nextGraph.nodes.find(
          (n) => n.id === rootSymbol || n.display_name === rootSymbol,
        )?.id ?? null;
      if (resolvedRoot) {
        setSelectedSymbolId(resolvedRoot);
      }
    }
  }, [
    activeGraph,
    activeRepoId,
    lookupCache,
    rootSymbol,
    scipGraphQuery.data,
    scipGraphQuery.dataUpdatedAt,
    scipGraphQuery.isPlaceholderData,
    sliceKey,
  ]);

  // Close autocomplete dropdown on outside click
  useEffect(() => {
    if (!searchDropdownOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!searchContainerRef.current?.contains(event.target as Node)) {
        setSearchDropdownOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [searchDropdownOpen]);

  const repoOptions = useMemo<FilterDropdownOption<string>[]>(
    () =>
      repositories.map((repo) => ({
        value: repo.repository_id,
        label: `${repo.full_name} (${repo.freshness})`,
        triggerText: repo.full_name,
        dotClassName:
          repo.freshness === "FRESH"
            ? "bg-[#00e599]"
            : repo.freshness === "STALE"
              ? "bg-[#f4bd58]"
              : "bg-[#f87171]",
      })),
    [repositories],
  );

  const filteredSymbols = useMemo(
    () =>
      searchScipSymbols(Array.from(knownSymbols.values()), searchInput, 12),
    [knownSymbols, searchInput],
  );

  const resetSliceState = useCallback(
    (nextRoot: string | null, nextSearch?: string) => {
      requestGenRef.current += 1;
      hydratedSliceKeyRef.current = null;
      setRootSymbol(nextRoot);
      setActiveGraph(null);
      setSelectedSymbolId(nextRoot);
      setExpandedNodeIds(new Set());
      setExpandingNodeIds(new Set());
      setLookupError(null);
      setExpandError(null);
      if (nextSearch !== undefined) {
        setSearchInput(nextSearch);
      }
    },
    [],
  );

  const handleRepositoryChange = (nextRepoId: string) => {
    if (nextRepoId === activeRepoId) return;
    prevRepoIdRef.current = nextRepoId;
    requestGenRef.current += 1;
    hydratedSliceKeyRef.current = null;
    setRootSymbol(null);
    setActiveGraph(null);
    setKnownSymbols(new Map());
    setSelectedSymbolId(null);
    setExpandedNodeIds(new Set());
    setExpandingNodeIds(new Set());
    setLookupCache({});
    setSearchInput("");
    setSearchDropdownOpen(false);
    setLookupError(null);
    setExpandError(null);
    setHideIsolatedOverride(null);
    onSelectRepo(nextRepoId);
  };

  const handleDepthChange = (nextDepth: 1 | 2 | 3) => {
    if (nextDepth === depth && rootSymbol !== null) return;
    requestGenRef.current += 1;
    hydratedSliceKeyRef.current = null;
    if (rootSymbol === null && selectedSymbolId) {
      setRootSymbol(selectedSymbolId);
    }
    setDepth(nextDepth);
    setExpandError(null);
  };

  const handleSelectAndExpand = useCallback(
    async (symbolId: string, forceExpand = false) => {
      setSelectedSymbolId(symbolId);
      setExpandError(null);

      if (!activeRepo || activeRepo.freshness === "MISSING") return;
      if (
        !forceExpand &&
        (expandedNodeIds.has(symbolId) || expandingNodeIds.has(symbolId))
      ) {
        return;
      }

      const gen = requestGenRef.current;
      setExpandingNodeIds((prev) => {
        const next = new Set(prev);
        next.add(symbolId);
        return next;
      });

      try {
        const lookup = await getScipSymbolCallers(activeRepo.repository_id, {
          symbol: symbolId,
          depth: 1,
          limit: 100,
        });

        if (requestGenRef.current !== gen) return;

        if (lookup.node) {
          setActiveGraph((prev) =>
            prev ? mergeScipCallerLookupIntoGraph(prev, lookup).graph : prev,
          );
          setKnownSymbols((prev) => {
            const next = new Map(prev);
            if (lookup.node) next.set(lookup.node.id, lookup.node);
            for (const c of lookup.callers) next.set(c.id, c);
            for (const c of lookup.callees) next.set(c.id, c);
            return next;
          });
          setLookupCache((prev) => ({
            ...prev,
            [symbolId]: lookup,
            [lookup.node!.id]: lookup,
          }));
          setExpandedNodeIds((prev) => {
            const next = new Set(prev);
            next.add(symbolId);
            if (lookup.node) next.add(lookup.node.id);
            return next;
          });
        } else {
          setExpandedNodeIds((prev) => {
            const next = new Set(prev);
            next.add(symbolId);
            return next;
          });
        }
      } catch (err: unknown) {
        if (requestGenRef.current !== gen) return;
        setExpandError(
          err instanceof Error
            ? err.message
            : "Failed to expand symbol callers/callees.",
        );
      } finally {
        setExpandingNodeIds((prev) => {
          if (!prev.has(symbolId)) return prev;
          const next = new Set(prev);
          next.delete(symbolId);
          return next;
        });
      }
    },
    [activeRepo, expandedNodeIds, expandingNodeIds],
  );

  const handlePickSymbol = (node: ScipGraphNode) => {
    setSearchDropdownOpen(false);
    setLookupError(null);
    resetSliceState(node.id, node.display_name);
  };

  const handleLookupSubmit = async () => {
    const query = searchInput.trim();
    if (!query || !activeRepo || activeRepo.freshness === "MISSING") return;

    setLookupError(null);
    setSearchDropdownOpen(false);

    const qLower = query.toLowerCase();
    for (const node of knownSymbols.values()) {
      if (
        node.id.toLowerCase() === qLower ||
        node.display_name.toLowerCase() === qLower
      ) {
        if (node.id === rootSymbol && activeGraph !== null) {
          setSelectedSymbolId(node.id);
          setSearchInput(node.display_name);
          return;
        }
        handlePickSymbol(node);
        return;
      }
    }

    const gen = requestGenRef.current;
    setIsLookingUpSymbol(true);
    try {
      const lookup = await getScipSymbolCallers(activeRepo.repository_id, {
        symbol: query,
        depth: 1,
        limit: 100,
      });

      if (requestGenRef.current !== gen) return;

      if (!lookup.node) {
        setLookupError(`Symbol "${query}" not found in SCIP index.`);
        return;
      }

      const resolvedNode = lookup.node;
      const seededBase: ScipGraphResponse = {
        project_id: activeProjectId,
        repository_id: activeRepo.repository_id,
        commit_sha: lookup.commit_sha ?? activeRepo.commit_sha ?? null,
        freshness: activeRepo.freshness,
        symbols_count: activeRepo.symbols_count ?? 0,
        nodes: [],
        edges: [],
        lookup_ms: lookup.lookup_ms ?? 0,
      };
      const seededGraph = mergeScipCallerLookupIntoGraph(
        seededBase,
        lookup,
      ).graph;

      setKnownSymbols((prev) => {
        const next = new Map(prev);
        next.set(resolvedNode.id, resolvedNode);
        for (const c of lookup.callers) next.set(c.id, c);
        for (const c of lookup.callees) next.set(c.id, c);
        return next;
      });
      setLookupCache((prev) => ({
        ...prev,
        [resolvedNode.id]: lookup,
      }));
      hydratedSliceKeyRef.current = null;
      setRootSymbol(resolvedNode.id);
      setActiveGraph(seededGraph);
      setSelectedSymbolId(resolvedNode.id);
      setExpandedNodeIds(new Set([resolvedNode.id]));
      setExpandingNodeIds(new Set());
      setExpandError(null);
      setSearchInput(resolvedNode.display_name);
    } catch (err: unknown) {
      if (requestGenRef.current !== gen) return;
      setLookupError(
        err instanceof Error
          ? err.message
          : `Failed to resolve symbol "${query}".`,
      );
    } finally {
      setIsLookingUpSymbol(false);
    }
  };

  const selectedSymbolNode = useMemo(() => {
    if (!selectedSymbolId) return null;
    return (
      activeGraph?.nodes.find((n) => n.id === selectedSymbolId) ??
      knownSymbols.get(selectedSymbolId) ??
      null
    );
  }, [activeGraph?.nodes, knownSymbols, selectedSymbolId]);

  const effectiveFocusSymbolId = useMemo(() => {
    if (!activeGraph || activeGraph.nodes.length === 0) return null;
    if (rootSymbol) {
      const match = activeGraph.nodes.find(
        (n) => n.id === rootSymbol || n.display_name === rootSymbol,
      );
      if (match) return match.id;
    }
    return null;
  }, [activeGraph, rootSymbol]);

  const { connectedCount, isolatedCount } = useMemo(() => {
    if (!activeGraph || activeGraph.nodes.length === 0) {
      return { connectedCount: 0, isolatedCount: 0 };
    }
    const nodeIds = new Set(activeGraph.nodes.map((n) => n.id));
    const connected = new Set<string>();
    for (const edge of activeGraph.edges) {
      if (nodeIds.has(edge.source) && nodeIds.has(edge.target)) {
        connected.add(edge.source);
        connected.add(edge.target);
      }
    }
    const cCount = connected.size;
    return {
      connectedCount: cCount,
      isolatedCount: activeGraph.nodes.length - cCount,
    };
  }, [activeGraph]);

  const hasBothConnectedAndIsolated = connectedCount > 0 && isolatedCount > 0;
  const hideIsolated =
    hasBothConnectedAndIsolated &&
    (hideIsolatedOverride !== null ? hideIsolatedOverride : true);

  const displayedGraph = useMemo<ScipGraphResponse | null>(() => {
    if (!activeGraph) return null;
    if (!hideIsolated) return activeGraph;

    const nodeIds = new Set(activeGraph.nodes.map((n) => n.id));
    const connected = new Set<string>();
    for (const edge of activeGraph.edges) {
      if (nodeIds.has(edge.source) && nodeIds.has(edge.target)) {
        connected.add(edge.source);
        connected.add(edge.target);
      }
    }
    // Always keep the currently selected or root symbol visible even if isolated
    if (selectedSymbolId) connected.add(selectedSymbolId);
    if (rootSymbol) {
      const rootNode = activeGraph.nodes.find(
        (n) => n.id === rootSymbol || n.display_name === rootSymbol,
      );
      if (rootNode) connected.add(rootNode.id);
    }

    const filteredNodes = activeGraph.nodes.filter((n) => connected.has(n.id));
    const filteredIds = new Set(filteredNodes.map((n) => n.id));
    const filteredEdges = activeGraph.edges.filter(
      (e) => filteredIds.has(e.source) && filteredIds.has(e.target),
    );
    return {
      ...activeGraph,
      nodes: filteredNodes,
      edges: filteredEdges,
    };
  }, [activeGraph, hideIsolated, rootSymbol, selectedSymbolId]);

  const isQueued = activeRepo ? Boolean(queuedByRepo[activeRepo.repository_id]) : false;

  if (!activeRepo) {
    return (
      <section
        aria-label="SCIP Call Graph Explorer"
        data-testid="scip-call-graph-explorer-empty"
        className="flex min-h-[320px] w-full flex-col items-center justify-center rounded-xl border border-[#292e3d] bg-[#111522] px-6 py-12 text-center"
      >
        <GitBranch className="mb-3 h-7 w-7 text-[#69778f]" aria-hidden="true" />
        <h2 className="text-base font-semibold text-[#e2e8f0]">
          No repositories match the active project filter
        </h2>
        <p className="mt-1.5 max-w-md text-xs text-[#8998b0]">
          Select another project or connect a GitHub repository to explore SCIP symbol call graphs.
        </p>
      </section>
    );
  }

  return (
    <section
      aria-label="SCIP Call Graph Explorer"
      data-testid="scip-call-graph-explorer"
      className="w-full overflow-visible rounded-xl border border-[#292e3d] bg-[#111522]"
    >
      {/* Header */}
      <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-3 rounded-t-xl border-b border-[#292e3d] bg-[#1d2230] px-3 py-2.5 sm:px-5">
        <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
          <GitBranch className="h-5 w-5 text-[#00e599]" aria-hidden="true" />
          <h2 className="text-base font-semibold text-[#e2e8f0]">
            Call Graph Explorer
          </h2>
          <ScipFreshnessBadge
            freshness={activeRepo.freshness}
            testId="scip-explorer-repo-freshness"
          />
          {activeRepo.commit_sha && (
            <span className="hidden rounded border border-[#252d3d] bg-[#0e121e] px-2 py-0.5 font-mono text-[0.6875rem] text-[#929bad] sm:inline-flex">
              {formatShortSha(activeRepo.commit_sha)} · {getProjectName(activeRepo.project_id)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {isQueued && (
            <span className="rounded border border-[#16444c] bg-[#12313a] px-2 py-0.5 font-mono text-[0.6875rem] text-[#40dce5]">
              Re-index Queued
            </span>
          )}
          <span className="font-mono text-[0.6875rem] text-[#929bad]">
            {knownSymbols.size > 0 ? `${knownSymbols.size} symbols cached` : "RAM Symbol Graph"}
          </span>
        </div>
      </div>

      {/* Controls Toolbar */}
      <div className="flex flex-col gap-2.5 border-b border-[#292e3d] bg-[#0e121e] px-3 py-3 sm:px-5 lg:flex-row lg:flex-wrap lg:items-center lg:justify-between">
        <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center lg:w-auto lg:flex-1">
          <FilterDropdown
            value={activeRepo.repository_id}
            onChange={handleRepositoryChange}
            options={repoOptions}
            headerLabel="Select Repository"
            triggerLabel={activeRepo.full_name}
            ariaLabel="Select repository for SCIP call graph"
            testId="scip-explorer-repo-select"
            triggerTestId="scip-explorer-repo-trigger"
            popoverTestId="scip-explorer-repo-popover"
            align="left"
            className="w-full sm:w-auto"
            triggerClassName="w-full justify-between sm:w-auto"
            popoverWidthClassName="w-[min(310px,calc(100vw-3rem))]"
            isActive
          />

          {/* Symbol Search Combobox */}
          <div ref={searchContainerRef} className="relative w-full min-w-0 sm:min-w-[220px] sm:flex-1 lg:max-w-[360px]">
            <div className="flex items-center gap-1.5 rounded-lg border border-[#252d3d] bg-[#111522] px-2.5 py-1 focus-within:border-[#00e599]/65">
              <Search className="size-3.5 shrink-0 text-[#929bad]" aria-hidden="true" />
              <label htmlFor={searchInputId} className="sr-only">
                Search or jump to SCIP symbol
              </label>
              <input
                id={searchInputId}
                type="text"
                role="combobox"
                aria-expanded={searchDropdownOpen && filteredSymbols.length > 0}
                aria-controls={listboxId}
                aria-autocomplete="list"
                disabled={!canQueryGraph}
                value={searchInput}
                onFocus={() => {
                  if (canQueryGraph) {
                    setSearchDropdownOpen(true);
                    setHighlightedIdx(0);
                  }
                }}
                onChange={(e) => {
                  setSearchInput(e.target.value);
                  setLookupError(null);
                  setHighlightedIdx(0);
                  if (canQueryGraph) setSearchDropdownOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSearchDropdownOpen(true);
                    setHighlightedIdx((prev) =>
                      filteredSymbols.length === 0
                        ? 0
                        : (prev + 1) % filteredSymbols.length,
                    );
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSearchDropdownOpen(true);
                    setHighlightedIdx((prev) =>
                      filteredSymbols.length === 0
                        ? 0
                        : (prev - 1 + filteredSymbols.length) % filteredSymbols.length,
                    );
                  } else if (e.key === "Escape") {
                    setSearchDropdownOpen(false);
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    const highlighted =
                      searchDropdownOpen && filteredSymbols[highlightedIdx];
                    if (
                      highlighted &&
                      searchInput.trim() &&
                      highlighted.display_name.toLowerCase() !==
                        searchInput.trim().toLowerCase()
                    ) {
                      handlePickSymbol(highlighted);
                    } else {
                      void handleLookupSubmit();
                    }
                  }
                }}
                placeholder="Search symbol or file path..."
                data-testid="scip-symbol-search-input"
                className="min-w-0 flex-1 border-0 border-none bg-transparent p-0 font-mono text-xs text-[#e1e6f0] placeholder:font-sans placeholder:text-[#69778f] shadow-none outline-none ring-0 focus:border-none focus:outline-none focus:ring-0 disabled:opacity-50"
                style={{ border: "none", outline: "none", boxShadow: "none" }}
              />
              {searchInput.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput("");
                    setLookupError(null);
                  }}
                  aria-label="Clear symbol search"
                  className="rounded p-0.5 text-[#929bad] hover:text-white"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                disabled={!canQueryGraph || !searchInput.trim() || isLookingUpSymbol}
                onClick={() => void handleLookupSubmit()}
                data-testid="scip-symbol-lookup-button"
                className="inline-flex h-[24px] shrink-0 items-center gap-1 rounded border border-[#103c32] bg-[#103c32] px-2 font-mono text-[0.6875rem] font-semibold text-[#00e599] transition-colors hover:bg-[#144a3d] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {isLookingUpSymbol ? (
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                ) : (
                  <span>Lookup</span>
                )}
              </button>
            </div>

            {searchDropdownOpen && filteredSymbols.length > 0 && (
              <ul
                id={listboxId}
                role="listbox"
                data-testid="scip-symbol-search-listbox"
                className="absolute left-0 right-0 top-[calc(100%+6px)] z-40 max-h-[280px] overflow-y-auto rounded-xl border border-[#292e3d] bg-[#1d2230] p-1.5 shadow-[0_16px_38px_rgba(0,0,0,0.7)]"
              >
                {filteredSymbols.map((node, idx) => {
                  const style = resolveSymbolKindStyle(node.kind);
                  const isHighlighted = idx === highlightedIdx;
                  return (
                    <li key={node.id} role="option" aria-selected={isHighlighted}>
                      <button
                        type="button"
                        data-testid="scip-symbol-search-option"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handlePickSymbol(node);
                        }}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors",
                          isHighlighted
                            ? "bg-[#103c32]/70 text-white"
                            : "hover:bg-[#252d3d]/70",
                        )}
                      >
                        <div className="min-w-0">
                          <p className="truncate font-mono text-xs font-semibold text-[#e2e8f0]">
                            {node.display_name}
                          </p>
                          <p className="truncate font-mono text-[0.6875rem] text-[#929bad]">
                            {node.file_path}:{node.line}
                          </p>
                        </div>
                        <span
                          className={cn(
                            "shrink-0 rounded border px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase",
                            style.badgeClass,
                          )}
                        >
                          {style.label}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        {/* Depth, Isolated Toggle & Reset Controls */}
        <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto">
          <div
            role="group"
            aria-label="Graph traversal depth"
            title={
              rootSymbol
                ? `Expand callers and callees up to ${depth} hop${depth === 1 ? "" : "s"} from the root symbol.`
                : "Select a symbol first (or pick one from the graph) to apply multi-hop BFS traversal depth."
            }
            className="inline-flex items-center rounded-lg border border-[#252d3d] bg-[#111522] p-0.5"
          >
            <span className="px-2 font-mono text-[0.6875rem] uppercase text-[#929bad]">
              Depth
            </span>
            {([1, 2, 3] as const).map((d) => (
              <button
                key={d}
                type="button"
                disabled={!canQueryGraph}
                onClick={() => handleDepthChange(d)}
                data-testid={`scip-depth-${d}`}
                title={
                  rootSymbol
                    ? `Show ${d}-hop neighborhood around root symbol`
                    : selectedSymbolId
                      ? `Focus selected symbol as root at depth ${d}`
                      : "Search or select a symbol to traverse by depth"
                }
                className={cn(
                  "rounded-md px-2 py-1 font-mono text-[0.6875rem] font-semibold transition-colors disabled:opacity-45",
                  depth === d
                    ? "bg-[#103c32] text-[#00e599]"
                    : "text-[#929bad] hover:text-[#e2e8f0]",
                )}
              >
                {d}
              </button>
            ))}
          </div>

          {hasBothConnectedAndIsolated && (
            <button
              type="button"
              aria-pressed={hideIsolated}
              onClick={() => setHideIsolatedOverride(!hideIsolated)}
              data-testid="scip-toggle-isolated-button"
              title={
                hideIsolated
                  ? `Show ${isolatedCount} isolated (0 in · 0 out) symbols`
                  : `Hide ${isolatedCount} isolated (0 in · 0 out) symbols`
              }
              className={cn(
                "inline-flex h-[32px] items-center gap-1.5 rounded-lg border px-2.5 font-mono text-[0.6875rem] font-semibold transition-colors",
                hideIsolated
                  ? "border-[#00e599]/45 bg-[#103c32] text-[#00e599]"
                  : "border-[#292e3d] bg-[#191e2b] text-[#929bad] hover:text-[#e2e8f0]",
              )}
            >
              <span>{hideIsolated ? `Hide isolated (${isolatedCount})` : `Isolated shown (${isolatedCount})`}</span>
            </button>
          )}

          <button
            type="button"
            disabled={!canQueryGraph}
            onClick={() => {
              resetSliceState(null, "");
              setHideIsolatedOverride(null);
            }}
            data-testid="scip-explorer-reset-button"
            className="inline-flex h-[32px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#191e2b] px-3 text-xs font-medium text-[#cbd5e1] transition-colors hover:border-[#39d5e0]/50 hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
          >
            <RotateCcw className="size-3" aria-hidden="true" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      {/* Inline Search Lookup Error */}
      {lookupError && (
        <div
          role="status"
          data-testid="scip-symbol-lookup-error"
          className="flex items-center justify-between gap-3 border-b border-[#f87171]/35 bg-[#241015] px-5 py-2 text-xs text-[#fca5a5]"
        >
          <span>{lookupError}</span>
          <button
            type="button"
            onClick={() => setLookupError(null)}
            aria-label="Dismiss symbol search error"
            className="rounded p-0.5 text-[#fca5a5] hover:bg-[#f87171]/20"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* STALE Index Warning */}
      {activeRepo.freshness === "STALE" && (
        <div
          data-testid="scip-explorer-stale-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[#f4bd58]/35 bg-[#382d20]/50 px-5 py-2 text-xs text-[#fde68a]"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="size-3.5 shrink-0 text-[#f4bd58]" aria-hidden="true" />
            <span>
              Index lags behind HEAD ({formatShortSha(activeRepo.commit_sha)} ≠{" "}
              {formatShortSha(activeRepo.latest_commit_sha)}).
            </span>
          </div>
          {canTrigger && (
            <button
              type="button"
              onClick={() => onOpenTriggerModal(activeRepo)}
              data-testid="scip-explorer-stale-reindex-btn"
              className="inline-flex items-center gap-1 rounded border border-[#f4bd58]/50 bg-[#382d20] px-2.5 py-1 font-mono text-[0.6875rem] font-semibold text-[#f4bd58] transition-colors hover:bg-[#4b3c2b]"
            >
              <span>Re-index</span>
            </button>
          )}
        </div>
      )}

      {/* Expand Error Banner */}
      {expandError && (
        <div
          role="alert"
          data-testid="scip-explorer-expand-error"
          className="flex items-center justify-between gap-3 border-b border-[#f87171]/35 bg-[#241015] px-5 py-2 text-xs text-[#fca5a5]"
        >
          <span>{expandError}</span>
          <button
            type="button"
            onClick={() => setExpandError(null)}
            aria-label="Dismiss expand error"
            className="rounded p-0.5 text-[#fca5a5] hover:bg-[#f87171]/20"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Body */}
      <div className="overflow-hidden rounded-b-xl">
      {activeRepo.freshness === "MISSING" ? (
        <div
          data-testid="scip-explorer-missing-state"
          className="flex min-h-[420px] flex-col items-center justify-center px-6 py-12 text-center"
        >
          <span className="rounded border border-[#f87171]/40 bg-[#f87171]/15 px-2.5 py-1 font-mono text-[0.6875rem] font-semibold uppercase text-[#f87171]">
            SCIP Index Missing
          </span>
          <h3 className="mt-3 text-base font-semibold text-[#e2e8f0]">
            No call graph built for {activeRepo.full_name}
          </h3>
          <p className="mt-1 max-w-md text-xs text-[#929bad]">
            Index this repository to explore symbol callers and callees interactively.
          </p>
          {canTrigger && (
            <button
              type="button"
              onClick={() => onOpenTriggerModal(activeRepo)}
              data-testid="scip-explorer-missing-index-btn"
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
            >
              <GitBranch className="size-3.5" aria-hidden="true" />
              <span>Index Now</span>
            </button>
          )}
        </div>
      ) : (scipGraphQuery.isPending || scipGraphQuery.isFetching || isLookingUpSymbol) && !activeGraph ? (
        <div
          data-testid="scip-explorer-loading"
          aria-busy="true"
          className="flex min-h-[480px] flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <Loader2 className="size-6 animate-spin text-[#00e599]" aria-hidden="true" />
          <p className="font-mono text-xs text-[#929bad]">
            Loading SCIP symbol call graph...
          </p>
        </div>
      ) : scipGraphQuery.isError && !activeGraph ? (
        (() => {
          const errorStatus = isApiHttpError(scipGraphQuery.error)
            ? scipGraphQuery.error.status
            : null;
          const isAccessDenied = errorStatus === 403;
          const headingText = isAccessDenied
            ? "Access denied to project SCIP graph"
            : errorStatus === 404
              ? "SCIP index artifact unavailable"
              : "Failed to load SCIP call graph";

          return (
            <div
              role="alert"
              data-testid="scip-explorer-error"
              className="flex min-h-[420px] flex-col items-center justify-center px-6 py-12 text-center"
            >
              <h3 className="text-sm font-semibold text-[#fca5a5]">
                {headingText}
              </h3>
              <p className="mt-1 max-w-md text-xs text-[#929bad]">
                {scipGraphQuery.error instanceof Error
                  ? scipGraphQuery.error.message
                  : "Unexpected error querying SCIP call graph."}
              </p>
              {!isAccessDenied && (
                <button
                  type="button"
                  onClick={() => void scipGraphQuery.refetch()}
                  data-testid="scip-explorer-retry-btn"
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>Retry</span>
                </button>
              )}
            </div>
          );
        })()
      ) : activeGraph && displayedGraph ? (
        <div className="relative flex flex-col lg:h-[560px] lg:flex-row xl:h-[640px] 4xl:h-[760px]">
          {scipGraphQuery.isFetching && (
            <div
              role="status"
              data-testid="scip-explorer-refreshing"
              className="pointer-events-none absolute right-4 top-4 z-20 inline-flex items-center gap-1.5 rounded-lg border border-[#39d5e0]/40 bg-[#111522]/95 px-2.5 py-1 font-mono text-[0.6875rem] text-[#39d5e0] shadow-md backdrop-blur-sm"
            >
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              <span>Updating slice...</span>
            </div>
          )}
          {scipGraphQuery.isError && (
            <div
              role="alert"
              data-testid="scip-explorer-stale-error"
              className="absolute bottom-4 left-4 z-20 flex max-w-[calc(100%-2rem)] items-center gap-2 rounded-lg border border-[#f87171]/45 bg-[#241015]/95 px-3 py-1.5 text-xs text-[#fca5a5] shadow-md"
            >
              <span className="truncate">
                {scipGraphQuery.error instanceof Error
                  ? scipGraphQuery.error.message
                  : "Failed to refresh graph slice."}
              </span>
              <button
                type="button"
                onClick={() => void scipGraphQuery.refetch()}
                className="shrink-0 rounded border border-[#f87171]/40 px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-[#fecaca] hover:bg-[#f87171]/20"
              >
                Retry
              </button>
            </div>
          )}
          <div className="h-[380px] shrink-0 min-w-0 p-3 sm:h-[460px] lg:h-full lg:flex-1">
            <ScipCallGraphCanvas
              graph={displayedGraph}
              focusSymbolId={effectiveFocusSymbolId}
              selectedSymbolId={selectedSymbolId}
              expandedNodeIds={expandedNodeIds}
              expandingNodeIds={expandingNodeIds}
              fitViewKey={`${sliceKey}::${hideIsolated ? "conn" : "all"}`}
              onNodeSelect={(symbolId) => {
                void handleSelectAndExpand(symbolId);
              }}
              className="h-full"
            />
          </div>

          {selectedSymbolNode && (
            <ScipSymbolMetadataDrawer
              symbol={selectedSymbolNode}
              graph={activeGraph}
              lookupResult={lookupCache[selectedSymbolNode.id] ?? null}
              isExpanded={expandedNodeIds.has(selectedSymbolNode.id)}
              isExpanding={expandingNodeIds.has(selectedSymbolNode.id)}
              isFocusRoot={effectiveFocusSymbolId === selectedSymbolNode.id}
              onFocusAsRoot={(symbolId) => {
                const node =
                  activeGraph.nodes.find((n) => n.id === symbolId) ??
                  knownSymbols.get(symbolId);
                resetSliceState(symbolId, node?.display_name ?? symbolId);
              }}
              onExpandNeighbors={(symbolId) => {
                void handleSelectAndExpand(symbolId, true);
              }}
              onSelectNeighbor={(symbolId) => {
                void handleSelectAndExpand(symbolId);
              }}
              onClose={() => setSelectedSymbolId(null)}
            />
          )}
        </div>
      ) : (
        <div
          data-testid="scip-explorer-empty-state"
          className="flex min-h-[420px] flex-col items-center justify-center gap-3 px-6 py-12 text-center"
        >
          <p className="text-sm font-semibold text-[#e2e8f0]">
            No call graph slice loaded
          </p>
          <p className="max-w-md text-xs text-[#929bad]">
            Search for a symbol from the index or reset the view to inspect the default subgraph.
          </p>
          <button
            type="button"
            onClick={() => {
              resetSliceState(null, "");
              setHideIsolatedOverride(null);
            }}
            data-testid="scip-explorer-empty-reset-btn"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#191e2b] px-3.5 py-2 text-xs font-semibold text-[#cbd5e1] transition-colors hover:border-[#39d5e0]/50 hover:text-white"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            <span>Reset View</span>
          </button>
        </div>
      )}
      </div>
    </section>
  );
}
