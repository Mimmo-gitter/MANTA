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
import {
  GovernanceKpiCard,
  GovernancePageHeader,
} from "@/components/ui/governance-theme";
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
      containerClass: "border-[#1e293b] bg-[#0c111b] text-[#9ba3b5]",
      text: "pgvector index · loading",
    };
  })();

  const resolvedModePill = (() => {
    if (is503) {
      return {
        ...modePill,
        containerClass: "border-[#ef4444]/55 bg-[#0c111b] text-[#f87171]",
      };
    }
    if (isRebuilding && data) {
      return {
        ...modePill,
        containerClass: "border-[#39d5e0]/50 bg-[#0c111b] text-[#39d5e0]",
      };
    }
    if (data) {
      return {
        ...modePill,
        containerClass: "border-[#1e293b] bg-[#0c111b] text-[#d0d5df]",
      };
    }
    return modePill;
  })();

  const activeThresholdNumber = Number(filters.minSimilarity) || 0;
  const hasActiveFilters =
    Boolean(filters.q.trim()) ||
    Boolean(filters.pattern.trim()) ||
    Boolean(filters.visibility.trim()) ||
    Boolean(filters.projectId.trim()) ||
    activeThresholdNumber > 0;

  return (
    <>
      <div
        data-testid={
          mode === "search" ? "semantic-search-view" : "adr-knowledge-base-view"
        }
        className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8"
      >
      <GovernancePageHeader
        breadcrumbs={[
          { label: "Governance & Audit" },
          { label: mode === "search" ? "Semantic Search" : "ADR Knowledge Base" },
        ]}
        title={mode === "search" ? "Semantic Search" : "ADR Knowledge Base"}
        help={
          mode === "search"
            ? {
                summary:
                  "Search approved Architecture Decision Records by meaning using vector similarity.",
                points: [
                  {
                    label: "Natural Language",
                    detail:
                      "Describe an architectural problem or pattern in plain English.",
                  },
                  {
                    label: "Similarity Filter",
                    detail:
                      "Adjust minimum similarity, pattern, visibility, or project filters.",
                  },
                  {
                    label: "Sanitized Content",
                    detail:
                      "Only approved, PII-scrubbed records from your workspace appear here.",
                  },
                ],
              }
            : {
                summary:
                  "Browse verified, scrubbed Architecture Decision Records across your workspace.",
                points: [
                  {
                    label: "Approved Only",
                    detail:
                      "Draft, rejected, and quarantined ADRs are excluded from this catalog.",
                  },
                  {
                    label: "Quick Filtering",
                    detail:
                      "Filter by scope, project, pattern taxonomy, or keyword.",
                  },
                  {
                    label: "Inspect Decisions",
                    detail:
                      "Click any card to read the full anonymized record in a side drawer.",
                  },
                ],
              }
        }
        action={
          <div className="flex flex-wrap items-center gap-2.5">
            <span
              data-testid="adr-search-mode-pill"
              className={cn(
                "inline-flex items-center gap-2.5 rounded-lg border px-3.5 py-2 font-mono text-[0.6875rem] font-medium",
                resolvedModePill.containerClass,
              )}
            >
              <span
                className={cn(
                  "size-[7px] shrink-0 rounded-full",
                  resolvedModePill.dotClass,
                )}
                aria-hidden="true"
              />
              <span>{resolvedModePill.text}</span>
            </span>

            {mode === "search" ? (
              <Link
                href="/adr-knowledge-base"
                data-testid="adr-browse-catalog-link"
                className="inline-flex h-[36px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:bg-[#242b3d] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <span>Browse Catalog</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            ) : (
              <Link
                href="/semantic-search"
                data-testid="adr-open-search-link"
                className="inline-flex h-[36px] items-center gap-1.5 rounded-lg border border-[#00e599]/40 bg-[#191f29] px-3.5 text-xs font-semibold text-[#00e599] transition-colors hover:bg-[#17252a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <span>Open Semantic Search</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            )}
          </div>
        }
      />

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
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
        >
          <GovernanceKpiCard
            tone="mint"
            label="APPROVED ADRS"
            badge="VERIFIED"
            value={data ? data.total : "—"}
            unit={data && data.total === 1 ? "record" : "records"}
          />

          <GovernanceKpiCard
            tone={data && isSearchRebuilding(data) ? "amber" : "mint"}
            label="ACTIVE EMBEDDING MODEL"
            badge={
              data && isSearchRebuilding(data) ? "REBUILDING" : "ACTIVE"
            }
            compactValue
            value={data ? data.active_embedding_model : "—"}
            titleAttr={data?.active_embedding_model}
            valueColor="#00e599"
            description={
              data
                ? `${data.ai_processing_mode} · ${data.active_embedding_dimensions}d`
                : undefined
            }
          />

          <GovernanceKpiCard
            tone="slate"
            label="INDEXED PATTERNS"
            badge="TAXONOMIES"
            value={data ? data.available_patterns.length : "—"}
            unit={
              data && data.available_patterns.length === 1
                ? "pattern"
                : "patterns"
            }
          />

          <GovernanceKpiCard
            tone="amber"
            label="PII & SECRET REDACTIONS"
            badge="SCRUBBED"
            value={data ? totalRedactions : "—"}
            unit={totalRedactions === 1 ? "redaction" : "redactions"}
          />
        </section>
      )}

      {/* Vector Query Bar + Filters */}
      <section
        aria-label="Vector query and filter controls"
        className="rounded-xl border border-[#292e3d] bg-[#111522]"
      >
        <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-3 rounded-t-xl border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
          <div className="flex items-center gap-3">
            <Search className="h-5 w-5 text-[#39d5e0]" aria-hidden="true" />
            <h2 className="text-base font-semibold text-[#e2e8f0]">
              {mode === "search" ? "Vector Query Explorer" : "Knowledge Catalog"}
            </h2>
          </div>

          <span
            data-testid="adr-search-count"
            className={cn(
              "font-mono text-[0.6875rem] font-semibold",
              is503
                ? "text-[#f87171]"
                : data && data.total === 0
                  ? "text-[#f4bd58]"
                  : "text-[#929bad]",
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

        <div className="space-y-3 p-4">
          <form
            role="search"
            onSubmit={handleSearchSubmit}
            className="flex flex-col gap-2.5 sm:flex-row sm:items-center"
          >
            <label htmlFor={searchInputId} className="sr-only">
              Search approved Architecture Decision Records
            </label>
            <div className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg border border-[#252d3d] bg-[#0e121e] px-3.5 py-2 focus-within:border-[#00e599]/70 focus-within:ring-1 focus-within:ring-[#00e599]/30">
              <Search
                className="size-4 shrink-0 text-[#39d5e0]"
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
                className="min-w-0 flex-1 border-0 border-none bg-transparent p-0 text-[0.8125rem] font-medium text-[#e1e6f0] placeholder:text-[#69778f] shadow-none outline-none ring-0 focus:border-none focus:outline-none focus:ring-0 [&::-webkit-search-cancel-button]:hidden"
                style={{ border: "none", outline: "none", boxShadow: "none" }}
              />
              {draftQuery.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearQuery}
                  aria-label="Clear search query"
                  data-testid="adr-search-clear-button"
                  className="flex size-5 shrink-0 items-center justify-center rounded text-[#929bad] hover:bg-[#1d2230] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              )}
              <span className="hidden rounded border border-[#293651] bg-[#182033] px-2 py-0.5 font-mono text-[0.6875rem] font-medium text-[#9aa8bf] sm:inline-block">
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
              className="inline-flex h-[38px] shrink-0 items-center justify-center rounded-lg bg-[#16d99b] px-5 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:opacity-60"
            >
              <span>{mode === "search" ? "Search ADRs" : "Run Query"}</span>
            </button>
          </form>

          {/* Filter Controls */}
          <div className="flex flex-wrap items-center justify-between gap-2">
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
          </div>

          {/* Pattern Chips Row (Catalog Mode) */}
          {mode === "catalog" && (
            <div
              aria-label="Architecture pattern quick filters"
              data-testid="adr-pattern-chips"
              className="flex flex-wrap items-center gap-1.5 border-t border-[#292e3d] pt-3"
            >
              <button
                type="button"
                onClick={() => updateFilters({ pattern: "" })}
                data-testid="adr-pattern-chip-all"
                className={cn(
                  "rounded-md border px-2.5 py-1 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
                  filters.pattern === ""
                    ? "border-[#00e599]/45 bg-[#103c32] font-semibold text-[#00e599]"
                    : "border-[#252d3d] bg-[#191e2b] text-[#929bad] hover:border-[#39d5e0]/40 hover:text-white",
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
                      "rounded-md border px-2.5 py-1 text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
                      active
                        ? "border-[#00e599]/45 bg-[#103c32] font-semibold text-[#00e599]"
                        : "border-[#252d3d] bg-[#191e2b] text-[#929bad] hover:border-[#39d5e0]/40 hover:text-white",
                    )}
                  >
                    {pattern}
                  </button>
                );
              })}
            </div>
          )}
        </div>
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
              className="h-[118px] animate-pulse rounded-xl border border-[#292e3d] bg-[#111522] p-5"
            >
              <div className="h-4 w-44 rounded bg-[#1d2230]" />
              <div className="mt-3 h-5 w-3/5 rounded bg-[#1d2230]" />
              <div className="mt-2 h-3.5 w-4/5 rounded bg-[#191e2b]" />
            </div>
          ))}
        </div>
      ) : isError ? (
        is503 ? (
          <div className="space-y-3">
            <div
              role="alert"
              data-testid="adr-search-error-503"
              className="rounded-xl border border-[#f87171]/40 p-5"
              style={{
                background: "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
              }}
            >
              <div className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/40 bg-[#f87171]/15 px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#f87171]">
                <AlertTriangle className="size-3" aria-hidden="true" />
                <span>HTTP 503 · Embedding Provider Unavailable</span>
              </div>

              <h2 className="mt-2.5 text-[1.0625rem] font-semibold text-[#e2e8f0]">
                Semantic Vector Search Service Unreachable
              </h2>
              <p className="mt-1.5 text-[0.78125rem] leading-[1.125rem] text-[#cbd5e1]">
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
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>Retry Query</span>
                </button>

                {mode === "search" ? (
                  <Link
                    href="/adr-knowledge-base"
                    data-testid="adr-503-catalog-link"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#00e599]/40 bg-[#103c32] px-3.5 py-2 text-xs font-semibold text-[#00e599] transition-colors hover:bg-[#144a3d]"
                  >
                    <span>Browse ADR Knowledge Base</span>
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Link>
                ) : (
                  <button
                    type="button"
                    onClick={handleClearQuery}
                    data-testid="adr-503-clear-catalog-button"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#00e599]/40 bg-[#103c32] px-3.5 py-2 text-xs font-semibold text-[#00e599] transition-colors hover:bg-[#144a3d]"
                  >
                    <span>Browse Catalog Without Vector Query</span>
                  </button>
                )}

                {isTenantAdmin && (
                  <Link
                    href="/workspace-settings"
                    data-testid="adr-503-settings-link"
                    className="inline-flex items-center rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 py-2 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white"
                  >
                    Check AI Mode Settings
                  </Link>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-[#292e3d] bg-[#111522] p-4">
              <p className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#39d5e0]">
                What still works without the embedding service
              </p>
              <p className="mt-1 text-xs leading-[1.125rem] text-[#929bad]">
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
            className="rounded-xl border border-[#f87171]/40 bg-[#111522] p-5"
          >
            <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">
              Failed to load ADR search results
            </h2>
            <p className="mt-1 text-xs text-[#cbd5e1]">
              {searchQuery.error instanceof Error
                ? searchQuery.error.message
                : "An unexpected error occurred while querying ADRs."}
            </p>
            <button
              type="button"
              onClick={() => {
                void searchQuery.refetch();
              }}
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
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
          className="flex flex-col items-center rounded-xl border border-[#292e3d] bg-[#111522] px-6 py-10 text-center"
        >
          <span className="rounded border border-[#f4bd58]/40 bg-[#382d20] px-2.5 py-1 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#f4bd58]">
            {activeThresholdNumber > 0
              ? `Zero matches at ≥ ${Math.round(activeThresholdNumber * 100)}% similarity`
              : "No approved ADRs matched"}
          </span>

          <h2 className="mt-3 text-base font-semibold text-[#e0e4ef]">
            No matching approved ADRs found
          </h2>
          <p className="mt-1.5 max-w-[560px] text-xs leading-5 text-[#8998b0]">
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
                className="rounded-lg border border-[#00e599]/40 bg-[#103c32] px-3.5 py-2 text-xs font-semibold text-[#00e599] transition-colors hover:bg-[#144a3d]"
              >
                Lower threshold to 0%
              </button>
            )}

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleClearAllFilters}
                data-testid="adr-empty-clear-filters"
                className="rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 py-2 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white"
              >
                Clear All Filters
              </button>
            )}

            {mode === "search" && (
              <Link
                href="/adr-knowledge-base"
                data-testid="adr-empty-browse-catalog"
                className="rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 py-2 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white"
              >
                Browse Full Catalog
              </Link>
            )}
          </div>

          <div className="mt-6 flex flex-col items-center gap-2">
            <span className="font-mono text-[0.6875rem] font-medium uppercase tracking-[0.08em] text-[#929bad]">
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
                  className="rounded-md border border-[#252d3d] bg-[#0e121e] px-2.5 py-1 font-mono text-[0.6875rem] text-[#cbd5e1] transition-colors hover:border-[#00e599]/45 hover:text-[#00e599]"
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
      </div>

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
    </>
  );
}
