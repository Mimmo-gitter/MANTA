"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useId, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  FilterDropdown,
  type FilterDropdownOption,
} from "@/components/ui/filter-dropdown";
import { useADRSearchQuery } from "@/hooks/use-adr-search";
import { usePermissions } from "@/hooks/use-permissions";
import { useProjectsQuery } from "@/hooks/use-projects";
import {
  ADR_CATALOG_DEFAULT_LIMIT,
  ADR_SEARCH_DEFAULT_LIMIT,
  MIN_SIMILARITY_OPTIONS,
  SUGGESTED_SEMANTIC_QUERIES,
  VISIBILITY_OPTIONS,
  isSearchRebuilding,
  isServiceUnavailableError,
} from "@/lib/adr-search-api";
import { cn } from "@/lib/utils";
import type { ADRSearchParams, ADRSearchResultItem } from "@/types/adr-search";
import { ADRDetailDrawer } from "./adr-detail-drawer";
import { ADRRebuildingBanner } from "./adr-rebuilding-banner";
import { ADRSearchCard } from "./adr-search-card";

interface ADRKnowledgeWorkspaceProps {
  mode: "search" | "catalog";
}

interface FilterState {
  q: string;
  pattern: string;
  visibility: string;
  projectId: string;
  minSimilarity: string;
}

function parseInitialFilters(
  searchParams: ReturnType<typeof useSearchParams>,
): FilterState {
  return {
    q: searchParams.get("q") ?? "",
    pattern: searchParams.get("pattern") ?? "",
    visibility: searchParams.get("visibility") ?? "",
    projectId: searchParams.get("project") ?? "",
    minSimilarity: searchParams.get("min_similarity") ?? "0",
  };
}

export function ADRKnowledgeWorkspace({ mode }: ADRKnowledgeWorkspaceProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const searchInputId = useId();

  const { hasRole } = usePermissions();
  const projectsQuery = useProjectsQuery(true);

  const initialFilters = useMemo(
    () => parseInitialFilters(searchParams),
    // Initialize from URL params on mount for deep links and page reloads
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [draftQuery, setDraftQuery] = useState(initialFilters.q);
  const [filters, setFilters] = useState<FilterState>(initialFilters);
  const [selectedAdr, setSelectedAdr] = useState<ADRSearchResultItem | null>(
    null,
  );

  const syncUrlParams = (next: FilterState) => {
    const params = new URLSearchParams();
    if (next.q.trim()) params.set("q", next.q.trim());
    if (next.pattern.trim()) params.set("pattern", next.pattern.trim());
    if (next.visibility.trim()) params.set("visibility", next.visibility.trim());
    if (next.projectId.trim()) params.set("project", next.projectId.trim());
    if (next.q.trim() && Number(next.minSimilarity) > 0) {
      params.set("min_similarity", next.minSimilarity);
    }
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  const updateFilters = (patch: Partial<FilterState>) => {
    const next: FilterState = { ...filters, ...patch };
    setFilters(next);
    syncUrlParams(next);
  };

  const apiParams: ADRSearchParams = useMemo(
    () => ({
      q: filters.q.trim() || undefined,
      limit:
        mode === "search"
          ? ADR_SEARCH_DEFAULT_LIMIT
          : ADR_CATALOG_DEFAULT_LIMIT,
      minSimilarity:
        filters.q.trim() && Number.isFinite(Number(filters.minSimilarity))
          ? Number(filters.minSimilarity)
          : undefined,
      architecturePattern: filters.pattern.trim() || undefined,
      visibility: filters.visibility.trim() || undefined,
      projectId: filters.projectId.trim() || undefined,
    }),
    [filters, mode],
  );

  const searchQuery = useADRSearchQuery(apiParams, true);
  const data = searchQuery.data;

  const projectMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projectsQuery.data ?? []) {
      map.set(project.id, project.name);
    }
    return map;
  }, [projectsQuery.data]);

  const getProjectName = (projectId: string): string =>
    projectMap.get(projectId) ?? `Project ${projectId.slice(0, 8)}`;

  const patternOptions: FilterDropdownOption<string>[] = useMemo(() => {
    const patterns = new Set<string>(data?.available_patterns ?? []);
    if (filters.pattern.trim()) {
      patterns.add(filters.pattern.trim());
    }
    return [
      { value: "", label: "All Patterns", triggerText: "All Patterns" },
      ...Array.from(patterns)
        .sort((a, b) => a.localeCompare(b))
        .map((pattern) => ({
          value: pattern,
          label: pattern,
          triggerText: pattern,
        })),
    ];
  }, [data?.available_patterns, filters.pattern]);

  const projectOptions: FilterDropdownOption<string>[] = useMemo(() => {
    const base: FilterDropdownOption<string>[] = [
      { value: "", label: "All Projects", triggerText: "All Projects" },
    ];
    for (const p of projectsQuery.data ?? []) {
      base.push({
        value: p.id,
        label: p.name,
        triggerText: p.name,
      });
    }
    return base;
  }, [projectsQuery.data]);

  const selectedVisibilityTrigger =
    VISIBILITY_OPTIONS.find((opt) => opt.value === filters.visibility)
      ?.triggerText ?? "All Scopes";
  const selectedSimilarityTrigger =
    MIN_SIMILARITY_OPTIONS.find((opt) => opt.value === filters.minSimilarity)
      ?.triggerText ?? "≥ 0%";
  const selectedProjectTrigger = filters.projectId
    ? getProjectName(filters.projectId)
    : "All Projects";

  const isError = searchQuery.isError;
  const is503 = isError && isServiceUnavailableError(searchQuery.error);
  const isRebuilding = !isError && Boolean(data && isSearchRebuilding(data));

  const totalRedactions = useMemo(() => {
    if (!data?.items) return 0;
    return data.items.reduce(
      (sum, item) => sum + (Number.isFinite(item.redaction_count) ? item.redaction_count : 0),
      0,
    );
  }, [data?.items]);

  const handleSearchSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    updateFilters({ q: draftQuery.trim() });
  };

  const handleClearQuery = () => {
    setDraftQuery("");
    updateFilters({ q: "" });
  };

  const handleClearAllFilters = () => {
    setDraftQuery("");
    updateFilters({
      q: "",
      pattern: "",
      visibility: "",
      projectId: "",
      minSimilarity: "0",
    });
  };

  const canAccessGovernance =
    hasRole("SOLUTION_ARCHITECT") || hasRole("TENANT_ADMIN");
  const isTenantAdmin = hasRole("TENANT_ADMIN");

  const modePill = (() => {
    if (is503) {
      return {
        dotClass: "bg-[#ef4444]",
        containerClass: "border-[#ef4444]/55 bg-[#0f1422] text-[#ef4444]",
        text: "embedder unreachable · HTTP 503",
      };
    }
    if (isRebuilding && data) {
      return {
        dotClass: "bg-[#38bdf8] animate-pulse",
        containerClass: "border-[#38bdf8]/50 bg-[#0f1422] text-[#38bdf8]",
        text: `reindexing · ${data.reindexed_count}/${data.reindex_total_count} ADRs · ${data.active_embedding_dimensions}d`,
      };
    }
    if (data) {
      return {
        dotClass: "bg-[#00e599]",
        containerClass: "border-[#1e2636] bg-[#0f1422] text-[#cbd5e1]",
        text: `${data.ai_processing_mode} · ${data.active_embedding_dimensions}d · ${data.active_embedding_model}`,
      };
    }
    return {
      dotClass: "bg-[#64748b]",
      containerClass: "border-[#1e2636] bg-[#0f1422] text-[#94a3b8]",
      text: "pgvector index · loading",
    };
  })();

  const activeThresholdNumber = Number(filters.minSimilarity) || 0;
  const hasActiveFilters =
    Boolean(filters.q.trim()) ||
    Boolean(filters.pattern.trim()) ||
    Boolean(filters.visibility.trim()) ||
    Boolean(filters.projectId.trim()) ||
    activeThresholdNumber > 0;

  return (
    <div
      data-testid={
        mode === "search" ? "semantic-search-view" : "adr-knowledge-base-view"
      }
      className="mx-auto flex w-full max-w-[1240px] flex-col gap-4 px-4 py-5 sm:px-6"
    >
      {/* Header Row */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#00e599]">
            {mode === "search"
              ? "PGVECTOR COSINE SEARCH · SCRUM-580"
              : "TENANT KNOWLEDGE REPOSITORY · SCRUM-580"}
          </p>
          <h1 className="mt-0.5 text-[20px] font-bold leading-[26px] text-[#f8fafc]">
            {mode === "search" ? "Semantic Search" : "ADR Knowledge Base"}
          </h1>
          <p className="mt-0.5 text-[12px] text-[#94a3b8]">
            {mode === "search"
              ? "Query tenant-approved Architecture Decision Records using natural language vector similarity."
              : "Browse verified, scrubbed architectural decisions across your organization."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="adr-search-mode-pill"
            className={cn(
              "inline-flex items-center gap-2 rounded-[6px] border px-2.5 py-1.5 font-mono text-[10.5px] font-medium",
              modePill.containerClass,
            )}
          >
            <span
              className={cn("size-[7px] shrink-0 rounded-full", modePill.dotClass)}
              aria-hidden="true"
            />
            <span>{modePill.text}</span>
          </span>

          {mode === "search" ? (
            <Link
              href="/adr-knowledge-base"
              data-testid="adr-browse-catalog-link"
              className="inline-flex h-[30px] items-center gap-1.5 rounded-[6px] border border-[#252f44] bg-[#151c2e] px-3 text-[11.5px] font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
            >
              <span>Browse Catalog</span>
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Link>
          ) : (
            <Link
              href="/semantic-search"
              data-testid="adr-open-search-link"
              className="inline-flex h-[30px] items-center gap-1.5 rounded-[6px] border border-[#00e599]/40 bg-[#00e599]/[0.08] px-3 text-[11.5px] font-semibold text-[#00e599] transition-colors hover:bg-[#00e599]/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
            >
              <span>Open Semantic Search</span>
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Link>
          )}
        </div>
      </header>

      {/* Live Index Rebuilding Banner */}
      {!isError && data && isSearchRebuilding(data) && (
        <ADRRebuildingBanner
          data={data}
          isFetching={searchQuery.isFetching}
          onRefresh={() => {
            void searchQuery.refetch();
          }}
        />
      )}

      {/* Telemetry KPI Strip (Catalog Mode) */}
      {mode === "catalog" && (
        <section
          aria-label="ADR Knowledge Base metrics"
          data-testid="adr-catalog-kpi-strip"
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4"
        >
          <div className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-3.5 py-2.5">
            <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.05em] text-[#64748b]">
              Approved ADRs
            </p>
            <p className="mt-0.5 text-[18px] font-bold leading-tight text-[#f8fafc]">
              {data ? data.total : "—"}
            </p>
            <p className="mt-0.5 text-[10.5px] text-[#94a3b8]">
              {hasActiveFilters
                ? "Matching active catalog filters"
                : "Approved & sanitization verified"}
            </p>
          </div>

          <div className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-3.5 py-2.5">
            <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.05em] text-[#64748b]">
              Active Embedding Model
            </p>
            <p className="mt-0.5 truncate font-mono text-[14.5px] font-bold leading-tight text-[#00e599]">
              {data ? data.active_embedding_model : "—"}
            </p>
            <p className="mt-0.5 text-[10.5px] text-[#94a3b8]">
              {data
                ? `${data.ai_processing_mode} · ${data.active_embedding_dimensions} dimensions`
                : "Resolving tenant configuration"}
            </p>
          </div>

          <div className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-3.5 py-2.5">
            <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.05em] text-[#64748b]">
              Indexed Patterns
            </p>
            <p className="mt-0.5 text-[18px] font-bold leading-tight text-[#38bdf8]">
              {data ? data.available_patterns.length : "—"}
            </p>
            <p className="mt-0.5 text-[10.5px] text-[#94a3b8]">
              Distinct architecture taxonomies
            </p>
          </div>

          <div className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-3.5 py-2.5">
            <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.05em] text-[#64748b]">
              PII & Secret Redactions
            </p>
            <p className="mt-0.5 text-[18px] font-bold leading-tight text-[#a78bfa]">
              {data ? totalRedactions : "—"}
            </p>
            <p className="mt-0.5 text-[10.5px] text-[#94a3b8]">
              Scrubbed across visible records
            </p>
          </div>
        </section>
      )}

      {/* Vector Query Bar + Filters */}
      <section
        aria-label="Vector query and filter controls"
        className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] p-3"
      >
        <form
          role="search"
          onSubmit={handleSearchSubmit}
          className="flex flex-col gap-2.5 sm:flex-row sm:items-center"
        >
          <label htmlFor={searchInputId} className="sr-only">
            Search approved Architecture Decision Records
          </label>
          <div className="flex min-w-0 flex-1 items-center gap-2.5 rounded-[6px] border border-[#00e599]/50 bg-[#070a12] px-3 py-2 focus-within:border-[#00e599] focus-within:ring-1 focus-within:ring-[#00e599]/40">
            <Search
              className="size-4 shrink-0 text-[#00e599]"
              aria-hidden="true"
            />
            <input
              id={searchInputId}
              type="search"
              value={draftQuery}
              onChange={(event) => setDraftQuery(event.target.value)}
              placeholder={
                mode === "search"
                  ? "Search by architectural intent (e.g. guaranteed event delivery)..."
                  : "Filter or run semantic query across approved ADRs..."
              }
              data-testid="adr-search-input"
              className="min-w-0 flex-1 bg-transparent text-[13px] font-medium text-[#f8fafc] placeholder:text-[#64748b] focus:outline-none [&::-webkit-search-cancel-button]:hidden"
            />
            {draftQuery.length > 0 && (
              <button
                type="button"
                onClick={handleClearQuery}
                aria-label="Clear search query"
                data-testid="adr-search-clear-button"
                className="flex size-5 shrink-0 items-center justify-center rounded text-[#94a3b8] hover:bg-[#1e2636] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            )}
            <span className="hidden rounded border border-[#64748b]/30 bg-[#64748b]/15 px-2 py-0.5 font-mono text-[9.5px] font-medium text-[#94a3b8] sm:inline-block">
              TOP K=
              {mode === "search"
                ? ADR_SEARCH_DEFAULT_LIMIT
                : ADR_CATALOG_DEFAULT_LIMIT}{" "}
              · COSINE
            </span>
          </div>

          <button
            type="submit"
            disabled={searchQuery.isFetching}
            data-testid="adr-search-submit"
            className="inline-flex h-[38px] shrink-0 items-center justify-center rounded-[6px] bg-[#00e599] px-4 text-[12px] font-bold text-[#050a08] transition-colors hover:bg-[#1affad] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:opacity-60"
          >
            <span>{mode === "search" ? "Search ADRs" : "Run Query"}</span>
          </button>
        </form>

        {/* Filter Controls */}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {mode === "search" && (
              <FilterDropdown
                value={filters.pattern}
                onChange={(pattern) => updateFilters({ pattern })}
                options={patternOptions}
                headerLabel="Architecture Pattern"
                triggerLabel={`Pattern: ${filters.pattern || "All Patterns"}`}
                ariaLabel="Filter by architecture pattern"
                testId="adr-filter-pattern-select"
                triggerTestId="adr-filter-pattern-trigger"
                isActive={Boolean(filters.pattern)}
                align="left"
              />
            )}

            <FilterDropdown
              value={filters.visibility}
              onChange={(visibility) => updateFilters({ visibility })}
              options={VISIBILITY_OPTIONS}
              headerLabel="Visibility Scope"
              triggerLabel={`Visibility: ${selectedVisibilityTrigger}`}
              ariaLabel="Filter by ADR visibility"
              testId="adr-filter-visibility-select"
              triggerTestId="adr-filter-visibility-trigger"
              isActive={Boolean(filters.visibility)}
              align="left"
            />

            <FilterDropdown
              value={filters.projectId}
              onChange={(projectId) => updateFilters({ projectId })}
              options={projectOptions}
              headerLabel="Target Project"
              triggerLabel={`Project: ${selectedProjectTrigger}`}
              ariaLabel="Filter by project"
              testId="adr-filter-project-select"
              triggerTestId="adr-filter-project-trigger"
              isActive={Boolean(filters.projectId)}
              align="left"
            />

            {mode === "search" && (
              <FilterDropdown
                value={filters.minSimilarity}
                onChange={(minSimilarity) => updateFilters({ minSimilarity })}
                options={MIN_SIMILARITY_OPTIONS}
                headerLabel="Minimum Cosine Similarity"
                triggerLabel={`Min Similarity: ${selectedSimilarityTrigger}`}
                ariaLabel="Filter by minimum similarity threshold"
                testId="adr-filter-similarity-select"
                triggerTestId="adr-filter-similarity-trigger"
                isActive={activeThresholdNumber > 0}
                align="left"
              />
            )}
          </div>

          <span
            data-testid="adr-search-count"
            className={cn(
              "font-mono text-[10.5px] font-medium",
              is503
                ? "text-[#ef4444]"
                : data && data.total === 0
                  ? "text-[#fbbf24]"
                  : "text-[#94a3b8]",
            )}
          >
            {is503
              ? "vector query failed · HTTP 503"
              : searchQuery.isFetching && !data
                ? "Querying vector index..."
                : data
                  ? `${data.total} ${filters.q.trim() ? "semantic" : "catalog"} ${data.total === 1 ? "match" : "matches"}`
                  : ""}
          </span>
        </div>

        {/* Pattern Chips Row (Catalog Mode) */}
        {mode === "catalog" && (
          <div
            aria-label="Architecture pattern quick filters"
            data-testid="adr-pattern-chips"
            className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-[#1e2636] pt-2.5"
          >
            <button
              type="button"
              onClick={() => updateFilters({ pattern: "" })}
              data-testid="adr-pattern-chip-all"
              className={cn(
                "rounded-[5px] border px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
                filters.pattern === ""
                  ? "border-[#00e599]/45 bg-[#00e599]/15 font-semibold text-[#00e599]"
                  : "border-[#252f44] bg-[#0a0e18] text-[#94a3b8] hover:border-[#64748b]/50 hover:text-white",
              )}
            >
              All Patterns
            </button>
            {(data?.available_patterns ?? []).map((pattern) => {
              const active = filters.pattern === pattern;
              return (
                <button
                  key={pattern}
                  type="button"
                  onClick={() =>
                    updateFilters({ pattern: active ? "" : pattern })
                  }
                  data-testid={`adr-pattern-chip-${pattern}`}
                  className={cn(
                    "rounded-[5px] border px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
                    active
                      ? "border-[#00e599]/45 bg-[#00e599]/15 font-semibold text-[#00e599]"
                      : "border-[#252f44] bg-[#0a0e18] text-[#94a3b8] hover:border-[#64748b]/50 hover:text-white",
                  )}
                >
                  {pattern}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Main Content Area: Loading / 503 Error / Generic Error / Empty / Results */}
      {searchQuery.isPending ? (
        <div
          data-testid="adr-search-loading"
          aria-busy="true"
          className="space-y-2.5"
        >
          {[0, 1, 2].map((idx) => (
            <div
              key={idx}
              className="h-[118px] animate-pulse rounded-[8px] border border-[#1e2636] bg-[#0f1422] p-4"
            >
              <div className="h-4 w-44 rounded bg-[#1e2636]" />
              <div className="mt-3 h-5 w-3/5 rounded bg-[#1e2636]" />
              <div className="mt-2 h-3.5 w-4/5 rounded bg-[#161e2e]" />
            </div>
          ))}
        </div>
      ) : isError ? (
        is503 ? (
          <div className="space-y-3">
            <div
              role="alert"
              data-testid="adr-search-error-503"
              className="rounded-[8px] border border-[#ef4444]/45 bg-[#ef4444]/[0.08] p-5"
            >
              <div className="inline-flex items-center gap-1.5 rounded border border-[#ef4444]/50 bg-[#ef4444]/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-[#ef4444]">
                <AlertTriangle className="size-3" aria-hidden="true" />
                <span>HTTP 503 · Embedding Provider Unavailable</span>
              </div>

              <h2 className="mt-2.5 text-[17px] font-bold text-[#f8fafc]">
                Semantic Vector Search Service Unreachable
              </h2>
              <p className="mt-1.5 text-[12.5px] leading-[18px] text-[#cbd5e1]">
                {searchQuery.error instanceof Error
                  ? searchQuery.error.message
                  : "The active embedding provider could not encode this query. No fallback to unranked results occurred."}
              </p>

              <div className="mt-4 flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    void searchQuery.refetch();
                  }}
                  data-testid="adr-503-retry-button"
                  className="inline-flex items-center gap-1.5 rounded-[6px] bg-[#00e599] px-4 py-2 text-[12px] font-bold text-[#050a08] transition-colors hover:bg-[#1affad] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>Retry Query</span>
                </button>

                {mode === "search" ? (
                  <Link
                    href="/adr-knowledge-base"
                    data-testid="adr-503-catalog-link"
                    className="inline-flex items-center gap-1.5 rounded-[6px] border border-[#00e599]/40 bg-[#00e599]/[0.08] px-3.5 py-2 text-[12px] font-semibold text-[#00e599] transition-colors hover:bg-[#00e599]/15"
                  >
                    <span>Browse ADR Knowledge Base</span>
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Link>
                ) : (
                  <button
                    type="button"
                    onClick={handleClearQuery}
                    data-testid="adr-503-clear-catalog-button"
                    className="inline-flex items-center gap-1.5 rounded-[6px] border border-[#00e599]/40 bg-[#00e599]/[0.08] px-3.5 py-2 text-[12px] font-semibold text-[#00e599] transition-colors hover:bg-[#00e599]/15"
                  >
                    <span>Browse Catalog Without Vector Query</span>
                  </button>
                )}

                {isTenantAdmin && (
                  <Link
                    href="/workspace-settings"
                    data-testid="adr-503-settings-link"
                    className="inline-flex items-center rounded-[6px] border border-[#252f44] bg-[#151c2e] px-3.5 py-2 text-[12px] font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white"
                  >
                    Check AI Mode Settings
                  </Link>
                )}
              </div>
            </div>

            <div className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] p-4">
              <p className="font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-[#38bdf8]">
                What still works without the embedding service
              </p>
              <p className="mt-1 text-[12px] leading-[17px] text-[#94a3b8]">
                Catalog mode (<code>/adr-knowledge-base</code> without a
                vector query) reads directly from PostgreSQL approved records
                with pattern, visibility, and project filters — requiring zero
                embedding calls.
              </p>
            </div>
          </div>
        ) : (
          <div
            role="alert"
            data-testid="adr-search-error"
            className="rounded-[8px] border border-[#ef4444]/40 bg-[#ef4444]/[0.08] p-5"
          >
            <h2 className="text-[15px] font-bold text-[#f8fafc]">
              Failed to load ADR search results
            </h2>
            <p className="mt-1 text-[12px] text-[#cbd5e1]">
              {searchQuery.error instanceof Error
                ? searchQuery.error.message
                : "An unexpected error occurred while querying ADRs."}
            </p>
            <button
              type="button"
              onClick={() => {
                void searchQuery.refetch();
              }}
              className="mt-3 inline-flex items-center gap-1.5 rounded-[6px] bg-[#00e599] px-3.5 py-1.5 text-[12px] font-bold text-[#050a08]"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>Retry</span>
            </button>
          </div>
        )
      ) : !data || data.items.length === 0 ? (
        <section
          data-testid="adr-search-empty-state"
          aria-label="Empty ADR results"
          className="flex flex-col items-center rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-6 py-9 text-center"
        >
          <span className="rounded border border-[#fbbf24]/45 bg-[#fbbf24]/15 px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-[#fbbf24]">
            {activeThresholdNumber > 0
              ? `Zero matches at ≥ ${Math.round(activeThresholdNumber * 100)}% similarity`
              : "No approved ADRs matched"}
          </span>

          <h2 className="mt-3 text-[17px] font-bold text-[#f8fafc]">
            No matching approved ADRs found
          </h2>
          <p className="mt-1.5 max-w-[560px] text-[12.5px] leading-[18px] text-[#94a3b8]">
            {filters.q.trim()
              ? `None of the tenant-approved ADRs matched "${filters.q.trim()}" under your active similarity and metadata filters.`
              : "No approved and sanitization-verified ADRs exist for the selected filters yet."}
          </p>

          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            {filters.q.trim() && activeThresholdNumber > 0 && (
              <button
                type="button"
                onClick={() => updateFilters({ minSimilarity: "0" })}
                data-testid="adr-empty-lower-threshold"
                className="rounded-[6px] border border-[#00e599]/40 bg-[#00e599]/[0.08] px-3.5 py-2 text-[12px] font-semibold text-[#00e599] transition-colors hover:bg-[#00e599]/15"
              >
                Lower threshold to 0%
              </button>
            )}

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleClearAllFilters}
                data-testid="adr-empty-clear-filters"
                className="rounded-[6px] border border-[#252f44] bg-[#151c2e] px-3.5 py-2 text-[12px] font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white"
              >
                Clear All Filters
              </button>
            )}

            {mode === "search" && (
              <Link
                href="/adr-knowledge-base"
                data-testid="adr-empty-browse-catalog"
                className="rounded-[6px] border border-[#252f44] bg-[#151c2e] px-3.5 py-2 text-[12px] font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white"
              >
                Browse Full Catalog
              </Link>
            )}
          </div>

          <div className="mt-6 flex flex-col items-center gap-2">
            <span className="font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-[#64748b]">
              Try semantic concepts from tenant ADRs
            </span>
            <div className="flex flex-wrap justify-center gap-2">
              {SUGGESTED_SEMANTIC_QUERIES.map((concept, idx) => (
                <button
                  key={concept}
                  type="button"
                  data-testid={`adr-suggested-query-${idx}`}
                  onClick={() => {
                    setDraftQuery(concept);
                    updateFilters({ q: concept });
                  }}
                  className="rounded-[5px] border border-[#252f44] bg-[#070a12] px-2.5 py-1 font-mono text-[11px] text-[#cbd5e1] transition-colors hover:border-[#00e599]/45 hover:text-[#00e599]"
                >
                  {concept}
                </button>
              ))}
            </div>
          </div>
        </section>
      ) : mode === "search" ? (
        <section
          aria-label="Ranked ADR search results"
          data-testid="adr-results-list"
          className="space-y-2.5"
        >
          {data.items.map((item) => (
            <ADRSearchCard
              key={item.id}
              item={item}
              projectName={getProjectName(item.project_id)}
              variant="ranked"
              onSelect={setSelectedAdr}
            />
          ))}
        </section>
      ) : (
        <section
          aria-label="Approved ADR catalog grid"
          data-testid="adr-catalog-grid"
          className="grid grid-cols-1 gap-3 lg:grid-cols-2"
        >
          {data.items.map((item) => (
            <ADRSearchCard
              key={item.id}
              item={item}
              projectName={getProjectName(item.project_id)}
              variant="catalog"
              onSelect={setSelectedAdr}
            />
          ))}
        </section>
      )}

      {/* Anonymized ADR Detail Drawer */}
      <ADRDetailDrawer
        item={selectedAdr}
        open={selectedAdr !== null}
        projectName={
          selectedAdr ? getProjectName(selectedAdr.project_id) : "Workspace"
        }
        canAccessGovernance={canAccessGovernance}
        onClose={() => setSelectedAdr(null)}
      />
    </div>
  );
}
