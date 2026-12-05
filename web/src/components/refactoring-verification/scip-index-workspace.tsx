"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useState } from "react";
import { RefreshCw, Search, ShieldAlert, X } from "lucide-react";
import {
  FilterDropdown,
  type FilterDropdownOption,
} from "@/components/ui/filter-dropdown";
import { usePermissions } from "@/hooks/use-permissions";
import { useProjectsQuery } from "@/hooks/use-projects";
import {
  useScipIndexesQuery,
  useTriggerScipIndexMutation,
} from "@/hooks/use-scip-indexes";
import {
  computeScipSummary,
  filterScipRepositories,
  formatRelativeIndexedAt,
  formatShortSha,
  formatSymbolCount,
  isForbiddenError,
} from "@/lib/scip-index-api";
import { cn } from "@/lib/utils";
import type {
  ScipFreshness,
  ScipRepositoryStatusItem,
  TriggerScipIndexRequest,
  TriggerScipIndexResponse,
} from "@/types/scip-index";
import { ScipDetailDrawer } from "./scip-detail-drawer";
import { ScipFreshnessBadge } from "./scip-freshness-badge";
import { ScipTriggerModal } from "./scip-trigger-modal";

interface QueuedJobEntry {
  job: TriggerScipIndexResponse;
  repoName: string;
  baselineIndexedAt: string | null;
}

export function ScipIndexWorkspace() {
  const tableCaptionId = useId();
  const searchInputId = useId();

  const { can } = usePermissions();
  const canView = can("VIEW_TECH_DEBT_AND_SCIP_GRAPH");
  const canTrigger = can("TRIGGER_REFACTOR_ANALYSIS");

  const projectsQuery = useProjectsQuery(canView);

  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [freshnessFilter, setFreshnessFilter] = useState<
    ScipFreshness | "ALL"
  >("ALL");
  const [searchTerm, setSearchTerm] = useState("");

  const [queuedByRepo, setQueuedByRepo] = useState<
    Record<string, QueuedJobEntry>
  >({});
  const [bannerJobKey, setBannerJobKey] = useState<string | null>(null);
  const [dismissedJobKey, setDismissedJobKey] = useState<string | null>(null);

  const [drawerRepoId, setDrawerRepoId] = useState<string | null>(null);
  const [triggerTarget, setTriggerTarget] =
    useState<ScipRepositoryStatusItem | null>(null);
  const [triggerError, setTriggerError] = useState<string | null>(null);

  const hasActiveQueuedJobs = Object.keys(queuedByRepo).length > 0;
  const scipQuery = useScipIndexesQuery(
    selectedProjectId || undefined,
    canView,
    hasActiveQueuedJobs,
  );
  const triggerMutation = useTriggerScipIndexMutation();

  const repositories = useMemo(
    () => scipQuery.data?.repositories ?? [],
    [scipQuery.data?.repositories],
  );

  // Clear queued indicator once a poll observes refreshed index timestamp or FRESH target SHA parity
  useEffect(() => {
    if (repositories.length === 0 || Object.keys(queuedByRepo).length === 0) {
      return;
    }

    const repoMap = new Map(repositories.map((r) => [r.repository_id, r]));
    let changed = false;
    const next: Record<string, QueuedJobEntry> = {};

    for (const [repoId, entry] of Object.entries(queuedByRepo)) {
      const live = repoMap.get(repoId);
      const completed =
        live &&
        ((entry.baselineIndexedAt !== live.indexed_at &&
          live.indexed_at !== null) ||
          (live.freshness === "FRESH" &&
            live.commit_sha !== null &&
            live.commit_sha.startsWith(entry.job.commit_sha.slice(0, 7))));
      if (completed) {
        changed = true;
      } else {
        next[repoId] = entry;
      }
    }

    if (changed) {
      setQueuedByRepo(next);
    }
  }, [repositories, queuedByRepo]);

  const projectMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projectsQuery.data ?? []) {
      map.set(project.id, project.name);
    }
    return map;
  }, [projectsQuery.data]);

  const getProjectName = (projectId: string) =>
    projectMap.get(projectId) ?? `Project ${projectId.slice(0, 8)}`;

  const summary = useMemo(
    () => computeScipSummary(repositories),
    [repositories],
  );

  const filteredRepositories = useMemo(
    () =>
      filterScipRepositories(repositories, {
        search: searchTerm,
        projectId: selectedProjectId,
        freshness: freshnessFilter,
      }),
    [repositories, searchTerm, selectedProjectId, freshnessFilter],
  );

  const projectOptions: FilterDropdownOption<string>[] = useMemo(() => {
    const base: FilterDropdownOption<string>[] = [
      { value: "", label: "All Projects", triggerText: "All Projects" },
    ];
    for (const project of projectsQuery.data ?? []) {
      base.push({
        value: project.id,
        label: project.name,
        triggerText: project.name,
      });
    }
    return base;
  }, [projectsQuery.data]);

  const selectedProjectLabel = selectedProjectId
    ? getProjectName(selectedProjectId)
    : "All Projects";

  const drawerItem = useMemo(
    () =>
      drawerRepoId
        ? repositories.find((r) => r.repository_id === drawerRepoId) ?? null
        : null,
    [repositories, drawerRepoId],
  );

  const activeBannerEntry = useMemo(() => {
    if (!bannerJobKey || bannerJobKey === dismissedJobKey) return null;
    for (const entry of Object.values(queuedByRepo)) {
      if (entry.job.job_id === bannerJobKey) return entry;
    }
    return null;
  }, [bannerJobKey, dismissedJobKey, queuedByRepo]);

  const isForbidden =
    !canView || (scipQuery.isError && isForbiddenError(scipQuery.error));

  const openTriggerModal = (item: ScipRepositoryStatusItem) => {
    setTriggerError(null);
    setTriggerTarget(item);
  };

  const handleConfirmTrigger = async (payload: TriggerScipIndexRequest) => {
    if (!triggerTarget) return;
    setTriggerError(null);
    try {
      const response = await triggerMutation.mutateAsync({
        repositoryId: triggerTarget.repository_id,
        payload,
      });
      setQueuedByRepo((prev) => ({
        ...prev,
        [triggerTarget.repository_id]: {
          job: response,
          repoName: triggerTarget.full_name,
          baselineIndexedAt: triggerTarget.indexed_at,
        },
      }));
      setBannerJobKey(response.job_id);
      setDismissedJobKey(null);
      setTriggerTarget(null);
    } catch (error) {
      setTriggerError(
        error instanceof Error
          ? error.message
          : "Failed to enqueue SCIP re-indexing job.",
      );
    }
  };

  const statusPill = (() => {
    if (isForbidden) {
      return {
        dotClass: "bg-[#ef4444]",
        containerClass: "border-[#ef4444]/50 bg-[#0f1422] text-[#ef4444]",
        text: "HTTP 403 · permission denied",
      };
    }
    if (hasActiveQueuedJobs) {
      const activeCount = Object.keys(queuedByRepo).length;
      return {
        dotClass: "bg-[#38bdf8] animate-pulse",
        containerClass: "border-[#38bdf8]/50 bg-[#0f1422] text-[#38bdf8]",
        text: `${activeCount} indexing ${activeCount === 1 ? "job" : "jobs"} queued`,
      };
    }
    if (scipQuery.data) {
      return {
        dotClass:
          summary.ramLoadedCount > 0 ? "bg-[#00e599]" : "bg-[#64748b]",
        containerClass: "border-[#1e2636] bg-[#0f1422] text-[#cbd5e1]",
        text: `${summary.ramLoadedCount} / ${summary.totalRepositories} RAM graphs loaded`,
      };
    }
    return {
      dotClass: "bg-[#64748b]",
      containerClass: "border-[#1e2636] bg-[#0f1422] text-[#94a3b8]",
      text: "SCIP registry · loading",
    };
  })();

  return (
    <div
      data-testid="refactoring-verification-view"
      className="mx-auto flex w-full max-w-[1240px] flex-col gap-4 px-4 py-5 sm:px-6"
    >
      {/* Header Row */}
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#00e599]">
            CODE INTELLIGENCE · SCIP INDEXER · SCRUM-583
          </p>
          <h1 className="mt-0.5 text-[20px] font-bold leading-[26px] text-[#f8fafc]">
            Refactoring &amp; Verification
          </h1>
          <p className="mt-0.5 text-[12px] text-[#94a3b8]">
            Inspect per-repository SCIP protobuf index freshness, commit SHA
            parity, RAM call-graph readiness, and trigger manual re-indexing.
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <span
            data-testid="scip-ram-status-pill"
            className={cn(
              "inline-flex items-center gap-2 rounded-[6px] border px-2.5 py-1.5 font-mono text-[10.5px] font-medium",
              statusPill.containerClass,
            )}
          >
            <span
              className={cn(
                "size-[7px] shrink-0 rounded-full",
                statusPill.dotClass,
              )}
              aria-hidden="true"
            />
            <span>{statusPill.text}</span>
          </span>

          <button
            type="button"
            onClick={() => {
              void scipQuery.refetch();
            }}
            disabled={scipQuery.isFetching || !canView}
            data-testid="scip-refresh-button"
            className="inline-flex h-[30px] items-center gap-1.5 rounded-[6px] border border-[#252f44] bg-[#151c2e] px-3 text-[11.5px] font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw
              className={`size-3.5 ${scipQuery.isFetching ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>Refresh Status</span>
          </button>
        </div>
      </header>

      {/* Queued Job Banner (10C) */}
      {activeBannerEntry && (
        <section
          role="status"
          aria-live="polite"
          data-testid="scip-queued-job-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[8px] border border-[#38bdf8]/45 bg-[#38bdf8]/[0.08] px-4 py-3"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded border border-[#38bdf8]/50 bg-[#38bdf8]/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#38bdf8]">
                SCIP Indexing Job Queued (HTTP 202)
              </span>
              <span className="font-mono text-[11px] font-medium text-[#f8fafc]">
                job:{activeBannerEntry.job.job_id.slice(0, 12)} ·{" "}
                {activeBannerEntry.repoName} ·{" "}
                {formatShortSha(activeBannerEntry.job.commit_sha)} ·{" "}
                {activeBannerEntry.job.queue}
              </span>
            </div>
            <p className="mt-1 text-[11.5px] text-[#cbd5e1]">
              SCIP protobuf generation &amp; RAM symbol-graph ingestion enqueued
              cleanly. Status refreshes automatically every 3s until SHA parity
              reaches FRESH.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setDismissedJobKey(activeBannerEntry.job.job_id)}
            data-testid="scip-queued-banner-dismiss"
            className="shrink-0 rounded-[6px] border border-[#252f44] bg-[#151c2e] px-2.5 py-1 text-[11px] font-semibold text-[#cbd5e1] transition-colors hover:border-[#64748b]/60 hover:text-white"
          >
            Dismiss
          </button>
        </section>
      )}

      {/* RBAC Restricted Access (10F) */}
      {isForbidden ? (
        <div
          role="alert"
          data-testid="scip-rbac-restricted"
          className="flex flex-col items-center rounded-[8px] border border-[#ef4444]/45 bg-[#ef4444]/[0.06] px-8 py-12 text-center"
        >
          <span className="inline-flex items-center gap-1.5 rounded border border-[#ef4444]/50 bg-[#ef4444]/15 px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-[#ef4444]">
            <ShieldAlert className="size-3.5" aria-hidden="true" />
            <span>Permission Required · VIEW_TECH_DEBT_AND_SCIP_GRAPH</span>
          </span>
          <h2 className="mt-3 text-[17px] font-bold text-[#f8fafc]">
            SCIP Code Intelligence Requires Engineering Role
          </h2>
          <p className="mt-1.5 max-w-[580px] text-[12.5px] leading-[18px] text-[#cbd5e1]">
            Inspecting repository SCIP symbol graphs and triggering manual
            re-indexing is restricted to Developer, Solution Architect, and
            Tenant Admin roles. Contact your workspace administrator to update
            permissions.
          </p>

          <div className="mt-5 flex flex-wrap justify-center gap-2.5">
            <Link
              href="/"
              className="rounded-[6px] bg-[#00e599] px-4 py-2 text-[12px] font-bold text-[#050a08] transition-colors hover:bg-[#1affad]"
            >
              Back to Overview →
            </Link>
            {canView && (
              <button
                type="button"
                onClick={() => {
                  void scipQuery.refetch();
                }}
                className="rounded-[6px] border border-[#252f44] bg-[#151c2e] px-4 py-2 text-[12px] font-semibold text-[#e2e8f0] hover:border-[#64748b]/60"
              >
                Retry Access Check
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* 4-Card KPI Strip */}
          <section
            aria-label="SCIP repository index metrics"
            data-testid="scip-kpi-strip"
            className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4"
          >
            <div className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-3.5 py-2.5">
              <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.05em] text-[#64748b]">
                Linked Repositories
              </p>
              <p
                data-testid="scip-kpi-total-repos"
                className="mt-0.5 text-[18px] font-bold text-[#f8fafc]"
              >
                {scipQuery.data ? summary.totalRepositories : "—"}
              </p>
              <p className="mt-0.5 text-[10.5px] text-[#94a3b8]">
                Across active workspace projects
              </p>
            </div>

            <div className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-3.5 py-2.5">
              <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.05em] text-[#64748b]">
                Fresh Indexes
              </p>
              <p
                data-testid="scip-kpi-fresh-count"
                className="mt-0.5 text-[18px] font-bold text-[#00e599]"
              >
                {scipQuery.data
                  ? `${summary.freshCount} / ${summary.totalRepositories}`
                  : "—"}
              </p>
              <p className="mt-0.5 text-[10.5px] text-[#94a3b8]">
                {scipQuery.data
                  ? `${summary.staleCount} STALE · ${summary.missingCount} MISSING`
                  : "Checking commit parity"}
              </p>
            </div>

            <div className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-3.5 py-2.5">
              <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.05em] text-[#64748b]">
                Indexed Symbols
              </p>
              <p
                data-testid="scip-kpi-symbols-count"
                className="mt-0.5 text-[18px] font-bold text-[#38bdf8]"
              >
                {scipQuery.data
                  ? formatSymbolCount(summary.totalSymbols)
                  : "—"}
              </p>
              <p className="mt-0.5 text-[10.5px] text-[#94a3b8]">
                SCIP protobuf snapshot nodes
              </p>
            </div>

            <div className="rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-3.5 py-2.5">
              <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.05em] text-[#64748b]">
                RAM Call Graphs
              </p>
              <p
                data-testid="scip-kpi-ram-count"
                className="mt-0.5 text-[18px] font-bold text-[#a78bfa]"
              >
                {scipQuery.data ? `${summary.ramLoadedCount} Loaded` : "—"}
              </p>
              <p className="mt-0.5 text-[10.5px] text-[#94a3b8]">
                Pre-deserialized in memory
              </p>
            </div>
          </section>

          {scipQuery.isPending ? (
            <div
              data-testid="scip-loading-skeleton"
              aria-busy="true"
              className="space-y-2.5"
            >
              <div className="h-12 animate-pulse rounded-[8px] border border-[#1e2636] bg-[#0f1422]" />
              <div className="h-64 animate-pulse rounded-[8px] border border-[#1e2636] bg-[#0f1422]" />
            </div>
          ) : scipQuery.isError ? (
            <div
              role="alert"
              data-testid="scip-error-alert"
              className="rounded-[8px] border border-[#ef4444]/45 bg-[#ef4444]/[0.08] p-5"
            >
              <h2 className="text-[15px] font-bold text-[#f8fafc]">
                Failed to load SCIP repository index statuses
              </h2>
              <p className="mt-1 text-[12px] text-[#cbd5e1]">
                {scipQuery.error instanceof Error
                  ? scipQuery.error.message
                  : "Unexpected error querying /api/v1/refactoring/scip-indexes."}
              </p>
              <button
                type="button"
                onClick={() => {
                  void scipQuery.refetch();
                }}
                className="mt-3 inline-flex items-center gap-1.5 rounded-[6px] bg-[#00e599] px-3.5 py-1.5 text-[12px] font-bold text-[#050a08]"
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>Retry</span>
              </button>
            </div>
          ) : repositories.length === 0 && !selectedProjectId ? (
            /* Empty Linked Repositories State (10E) */
            <section
              data-testid="scip-empty-repos"
              aria-label="No linked repositories"
              className="flex flex-col items-center rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-8 py-12 text-center"
            >
              <span className="rounded border border-[#fbbf24]/45 bg-[#fbbf24]/15 px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase text-[#fbbf24]">
                No Linked Repositories
              </span>
              <h2 className="mt-3 text-[17px] font-bold text-[#f8fafc]">
                No repositories available for SCIP indexing
              </h2>
              <p className="mt-1.5 max-w-[540px] text-[12.5px] leading-[18px] text-[#94a3b8]">
                Connect a GitHub repository to any workspace project before
                inspecting SCIP index freshness, SHA parity, and symbol call
                graphs.
              </p>

              <div className="mt-5 flex flex-wrap justify-center gap-2.5">
                <Link
                  href="/projects"
                  data-testid="scip-empty-projects-link"
                  className="rounded-[6px] bg-[#00e599] px-4 py-2 text-[12px] font-bold text-[#050a08] transition-colors hover:bg-[#1affad]"
                >
                  Go to Projects →
                </Link>
                <button
                  type="button"
                  onClick={() => {
                    void scipQuery.refetch();
                  }}
                  className="rounded-[6px] border border-[#252f44] bg-[#151c2e] px-4 py-2 text-[12px] font-semibold text-[#e2e8f0] hover:border-[#64748b]/60"
                >
                  Refresh Status
                </button>
              </div>
            </section>
          ) : (
            <>
              {/* Filter Bar */}
              <section
                aria-label="Repository SCIP filters"
                data-testid="scip-filter-bar"
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-3 py-2.5"
              >
                <div className="flex min-w-[240px] flex-1 items-center gap-2 rounded-[6px] border border-[#252f44] bg-[#070a12] px-3 py-1.5 focus-within:border-[#00e599]/60">
                  <Search
                    className="size-3.5 shrink-0 text-[#64748b]"
                    aria-hidden="true"
                  />
                  <label htmlFor={searchInputId} className="sr-only">
                    Filter repositories by name, branch, or commit SHA
                  </label>
                  <input
                    id={searchInputId}
                    type="search"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    placeholder="Filter repositories by name, branch, or commit SHA..."
                    data-testid="scip-filter-input"
                    className="min-w-0 flex-1 bg-transparent text-[12px] text-[#f8fafc] placeholder:text-[#64748b] focus:outline-none [&::-webkit-search-cancel-button]:hidden"
                  />
                  {searchTerm.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSearchTerm("")}
                      aria-label="Clear repository filter"
                      className="rounded p-0.5 text-[#94a3b8] hover:text-white"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <FilterDropdown
                    value={selectedProjectId}
                    onChange={setSelectedProjectId}
                    options={projectOptions}
                    headerLabel="Filter by Project"
                    triggerLabel={`Project: ${selectedProjectLabel}`}
                    ariaLabel="Filter SCIP indexes by project"
                    testId="scip-filter-project-select"
                    triggerTestId="scip-filter-project-trigger"
                    isActive={Boolean(selectedProjectId)}
                    align="right"
                  />

                  <div
                    role="group"
                    aria-label="Filter by SCIP freshness"
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    {(
                      [
                        ["ALL", `All (${summary.totalRepositories})`, "#00e599"],
                        ["FRESH", `FRESH (${summary.freshCount})`, "#00e599"],
                        ["STALE", `STALE (${summary.staleCount})`, "#fbbf24"],
                        [
                          "MISSING",
                          `MISSING (${summary.missingCount})`,
                          "#ef4444",
                        ],
                      ] as const
                    ).map(([key, label, inactiveColor]) => {
                      const active = freshnessFilter === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setFreshnessFilter(key)}
                          data-testid={`scip-freshness-chip-${key}`}
                          className={cn(
                            "rounded-[5px] border px-2.5 py-1 font-mono text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
                            active
                              ? "border-[#00e599]/50 bg-[#00e599]/15 font-bold text-[#00e599]"
                              : "border-[#252f44] bg-[#0a0e18] hover:border-[#64748b]/50",
                          )}
                          style={!active ? { color: inactiveColor } : undefined}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>

              {/* Table or Empty Filter State */}
              {filteredRepositories.length === 0 ? (
                <section
                  data-testid="scip-empty-filtered"
                  className="flex flex-col items-center rounded-[8px] border border-[#1e2636] bg-[#0f1422] px-6 py-10 text-center"
                >
                  <p className="text-[14px] font-semibold text-[#f8fafc]">
                    No repositories match your active filters
                  </p>
                  <p className="mt-1 text-[12px] text-[#94a3b8]">
                    Try clearing the search query or switching freshness/project
                    filters.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchTerm("");
                      setFreshnessFilter("ALL");
                      setSelectedProjectId("");
                    }}
                    data-testid="scip-clear-filters-button"
                    className="mt-4 rounded-[6px] border border-[#252f44] bg-[#151c2e] px-3.5 py-1.5 text-[12px] font-semibold text-[#e2e8f0] hover:border-[#64748b]/60 hover:text-white"
                  >
                    Clear Filters
                  </button>
                </section>
              ) : (
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={tableCaptionId}
                  className="manta-scip-table-wrapper rounded-[8px] border border-[#1e2636] bg-[#0f1422]"
                >
                  <table
                    data-testid="scip-repositories-table"
                    className="manta-scip-table text-left"
                  >
                    <caption id={tableCaptionId} className="sr-only">
                      Linked repositories SCIP protobuf index statuses and SHA
                      parity
                    </caption>
                    <thead>
                      <tr className="border-b border-[#1e2636] font-mono text-[9.5px] font-bold uppercase tracking-[0.05em] text-[#64748b]">
                        <th scope="col" className="px-4 py-2.5">
                          Repository &amp; Project
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Freshness
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Commit SHA Parity
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Symbols &amp; RAM Cache
                        </th>
                        <th scope="col" className="px-3 py-2.5">
                          Last Indexed
                        </th>
                        <th scope="col" className="px-4 py-2.5 text-right">
                          Action
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1e2636]/75">
                      {filteredRepositories.map((repo) => {
                        const queuedEntry = queuedByRepo[repo.repository_id];
                        const shortIndexed = formatShortSha(repo.commit_sha);
                        const shortHead = formatShortSha(
                          repo.latest_commit_sha,
                        );
                        const shaDisplay =
                          repo.freshness === "MISSING"
                            ? `None · HEAD ${shortHead}`
                            : repo.freshness === "STALE"
                              ? `${shortIndexed} ≠ ${shortHead}`
                              : `${shortIndexed} = ${shortHead}`;

                        return (
                          <tr
                            key={repo.repository_id}
                            data-testid={`scip-repo-row-${repo.repository_id}`}
                            className="transition-colors hover:bg-[#151c2e]/45"
                          >
                            <th scope="row" className="px-4 py-3 font-normal">
                              <button
                                type="button"
                                onClick={() =>
                                  setDrawerRepoId(repo.repository_id)
                                }
                                data-testid={`scip-repo-inspect-${repo.repository_id}`}
                                className="group block text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
                              >
                                <span className="block text-[12.5px] font-semibold text-[#f8fafc] transition-colors group-hover:text-[#00e599]">
                                  {repo.full_name}
                                </span>
                                <span className="mt-0.5 block font-mono text-[10px] text-[#64748b]">
                                  {repo.default_branch} ·{" "}
                                  {getProjectName(repo.project_id)}
                                </span>
                              </button>
                            </th>

                            <td
                              data-label="Freshness"
                              className="px-3 py-3 align-middle"
                            >
                              <ScipFreshnessBadge
                                freshness={repo.freshness}
                                testId={`scip-freshness-badge-${repo.repository_id}`}
                              />
                            </td>

                            <td
                              data-label="Commit SHA Parity"
                              className={cn(
                                "px-3 py-3 align-middle font-mono text-[11px] font-medium",
                                repo.freshness === "STALE"
                                  ? "text-[#fbbf24]"
                                  : repo.freshness === "MISSING"
                                    ? "text-[#ef4444]"
                                    : "text-[#cbd5e1]",
                              )}
                            >
                              {shaDisplay}
                            </td>

                            <td
                              data-label="Symbols & RAM Cache"
                              className={cn(
                                "px-3 py-3 align-middle font-mono text-[10.5px] font-medium",
                                repo.graph_loaded_in_ram
                                  ? "text-[#00e599]"
                                  : "text-[#64748b]",
                              )}
                            >
                              {formatSymbolCount(repo.symbols_count)} symbols ·{" "}
                              {repo.graph_loaded_in_ram ? "In RAM" : "Cold"}
                            </td>

                            <td
                              data-label="Last Indexed"
                              className="px-3 py-3 align-middle font-mono text-[10.5px] text-[#94a3b8]"
                            >
                              {formatRelativeIndexedAt(repo.indexed_at)}
                              {repo.indexer_version
                                ? ` · ${repo.indexer_version}`
                                : ""}
                            </td>

                            <td
                              data-label="Action"
                              className="px-4 py-3 text-right align-middle"
                            >
                              {queuedEntry ? (
                                <span
                                  data-testid={`scip-queued-badge-${repo.repository_id}`}
                                  className="inline-flex items-center rounded border border-[#38bdf8]/50 bg-[#38bdf8]/15 px-2.5 py-1 font-mono text-[10px] font-medium text-[#38bdf8]"
                                >
                                  Queued · {queuedEntry.job.priority}
                                </span>
                              ) : canTrigger ? (
                                <button
                                  type="button"
                                  onClick={() => openTriggerModal(repo)}
                                  data-testid={`scip-reindex-button-${repo.repository_id}`}
                                  className={cn(
                                    "rounded-[6px] px-2.5 py-1 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]",
                                    repo.freshness === "MISSING"
                                      ? "bg-[#00e599] font-bold text-[#050a08] hover:bg-[#1affad]"
                                      : repo.freshness === "STALE"
                                        ? "border border-[#00e599]/45 bg-[#00e599]/[0.08] font-semibold text-[#00e599] hover:bg-[#00e599]/15"
                                        : "border border-[#252f44] bg-[#151c2e] font-semibold text-[#e2e8f0] hover:border-[#64748b]/60 hover:text-white",
                                  )}
                                >
                                  {repo.freshness === "MISSING"
                                    ? "Index Now"
                                    : "Re-index"}
                                </button>
                              ) : (
                                <span className="font-mono text-[10px] text-[#64748b]">
                                  Read-only
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* Detail Slide-Over Drawer (10D) */}
      <ScipDetailDrawer
        item={drawerItem}
        projectName={
          drawerItem ? getProjectName(drawerItem.project_id) : "Workspace"
        }
        queuedJob={
          drawerItem
            ? queuedByRepo[drawerItem.repository_id]?.job ?? null
            : null
        }
        canTrigger={canTrigger}
        open={drawerItem !== null}
        onClose={() => setDrawerRepoId(null)}
        onOpenTriggerModal={(item) => {
          setDrawerRepoId(null);
          openTriggerModal(item);
        }}
      />

      {/* Manual SCIP Re-Index Modal (10B) */}
      <ScipTriggerModal
        item={triggerTarget}
        projectName={
          triggerTarget
            ? getProjectName(triggerTarget.project_id)
            : "Workspace"
        }
        open={triggerTarget !== null}
        isSubmitting={triggerMutation.isPending}
        submitError={triggerError}
        onClose={() => setTriggerTarget(null)}
        onSubmit={(payload) => {
          void handleConfirmTrigger(payload);
        }}
      />
    </div>
  );
}
