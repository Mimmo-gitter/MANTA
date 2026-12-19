"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId, useMemo, useState } from "react";
import {
  ChevronRight,
  Code2,
  GitBranch,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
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
import type { ScipParityConflictDetail } from "@/types/refactoring-proposals";
import { RefactoringProposalsPanel } from "./refactoring-proposals-panel";
import { ScipCallGraphExplorer } from "./scip-call-graph-explorer";
import { ScipDetailDrawer } from "./scip-detail-drawer";
import { ScipFreshnessBadge } from "./scip-freshness-badge";
import { ScipTriggerModal } from "./scip-trigger-modal";

interface QueuedJobEntry {
  job: TriggerScipIndexResponse;
  repoName: string;
  baselineIndexedAt: string | null;
  baselineFreshness: ScipFreshness;
}

export function ScipIndexWorkspace() {
  const tableCaptionId = useId();
  const searchInputId = useId();
  const router = useRouter();
  const searchParams = useSearchParams();

  const { can } = usePermissions();
  const canView = can("VIEW_TECH_DEBT_AND_SCIP_GRAPH");
  const canTrigger = can("TRIGGER_REFACTOR_ANALYSIS");

  const projectsQuery = useProjectsQuery(canView);

  const rawUrlView = searchParams.get("view");
  const urlView: "matrix" | "explorer" | "proposals" =
    rawUrlView === "graph"
      ? "explorer"
      : rawUrlView === "proposals"
        ? "proposals"
        : "matrix";
  const urlRepo = searchParams.get("repo") ?? "";
  const [activeView, setActiveView] = useState<
    "matrix" | "explorer" | "proposals"
  >(urlView);
  const [explorerRepoId, setExplorerRepoId] = useState<string>(urlRepo);

  useEffect(() => {
    setActiveView(urlView);
  }, [urlView]);

  useEffect(() => {
    if (urlRepo) {
      setExplorerRepoId(urlRepo);
    }
  }, [urlRepo]);

  const switchView = (
    nextView: "matrix" | "explorer" | "proposals",
    repoId?: string,
  ) => {
    const nextRepoId = repoId ?? explorerRepoId;
    setActiveView(nextView);
    if (repoId !== undefined) {
      setExplorerRepoId(repoId);
    }
    const nextParams = new URLSearchParams(searchParams.toString());
    if (nextView === "explorer") {
      nextParams.set("view", "graph");
      if (nextRepoId) {
        nextParams.set("repo", nextRepoId);
      }
    } else if (nextView === "proposals") {
      nextParams.set("view", "proposals");
      if (nextRepoId) {
        nextParams.set("repo", nextRepoId);
      }
    } else {
      nextParams.delete("view");
      nextParams.delete("repo");
    }
    const qs = nextParams.toString();
    router.replace(
      qs ? `/refactoring-verification?${qs}` : "/refactoring-verification",
      { scroll: false },
    );
  };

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
      const indexedAtChanged =
        live !== undefined &&
        entry.baselineIndexedAt !== live.indexed_at &&
        live.indexed_at !== null;
      const becameFreshMatchingSha =
        live !== undefined &&
        entry.baselineFreshness !== "FRESH" &&
        live.freshness === "FRESH" &&
        live.commit_sha !== null &&
        live.commit_sha.startsWith(entry.job.commit_sha.slice(0, 7));
      const completed = indexedAtChanged || becameFreshMatchingSha;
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
          baselineFreshness: triggerTarget.freshness,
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
        dotClass: "bg-[#f87171]",
        containerClass: "border-[#f87171]/50 bg-[#0c111b] text-[#f87171]",
        text: "HTTP 403 · permission denied",
      };
    }
    if (hasActiveQueuedJobs) {
      const activeCount = Object.keys(queuedByRepo).length;
      return {
        dotClass: "bg-[#39d5e0] animate-pulse",
        containerClass: "border-[#39d5e0]/50 bg-[#0c111b] text-[#39d5e0]",
        text: `${activeCount} indexing ${activeCount === 1 ? "job" : "jobs"} queued`,
      };
    }
    if (scipQuery.data) {
      return {
        dotClass:
          summary.ramLoadedCount > 0 ? "bg-[#00e599]" : "bg-[#64748b]",
        containerClass: "border-[#1e293b] bg-[#0c111b] text-[#d0d5df]",
        text: `${summary.ramLoadedCount} / ${summary.totalRepositories} RAM graphs loaded`,
      };
    }
    return {
      dotClass: "bg-[#64748b]",
      containerClass: "border-[#1e293b] bg-[#0c111b] text-[#9ba3b5]",
      text: "SCIP registry · loading",
    };
  })();

  return (
    <>
    <div
      data-testid="refactoring-verification-view"
      className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8"
    >
      <GovernancePageHeader
        breadcrumbs={[
          { label: "Code Intelligence" },
          { label: "Refactoring & Verification" },
        ]}
        title="Refactoring & Verification"
        help={{
          summary:
            "Monitor code symbol indexes (SCIP) per repository and trigger manual re-indexing when code drifts behind HEAD.",
          points: [
            {
              label: "Freshness Status",
              detail:
                "FRESH means indexed commit matches HEAD. STALE means newer commits exist. MISSING means no index yet.",
            },
            {
              label: "RAM Call Graphs",
              detail:
                "Loaded graphs are pre-deserialized in memory for instant refactoring verification.",
            },
            {
              label: "Manual Re-index",
              detail:
                "Click Re-index on any repository to enqueue a default or high-priority refresh job.",
            },
            {
              label: "Call Graph Explorer",
              detail:
                "Switch tabs or click Graph on an indexed repository to search symbols and expand callers/callees.",
            },
            {
              label: "AI Refactoring",
              detail:
                "Trigger SCIP-verified refactoring analysis, inspect unified diffs & generated unit tests, and launch verification runs.",
            },
          ],
        }}
        action={
          <div className="flex flex-wrap items-center gap-2.5">
            <span
              data-testid="scip-ram-status-pill"
              className={cn(
                "inline-flex items-center gap-2.5 rounded-lg border px-3.5 py-2 font-mono text-[0.6875rem] font-medium",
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
              className="inline-flex h-[36px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:bg-[#242b3d] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw
                className={`size-3.5 ${scipQuery.isFetching ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>Refresh Status</span>
            </button>
          </div>
        }
      />

      {/* Queued Job Banner (10C) */}
      {activeBannerEntry && (
        <section
          role="status"
          aria-live="polite"
          data-testid="scip-queued-job-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#16444c] bg-[#111522] px-5 py-3.5"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded border border-[#16444c] bg-[#12313a] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase text-[#40dce5]">
                SCIP Indexing Job Queued (HTTP 202)
              </span>
              <span className="font-mono text-[0.6875rem] font-medium text-[#e1e6f0]">
                job:{activeBannerEntry.job.job_id.slice(0, 12)} ·{" "}
                {activeBannerEntry.repoName} ·{" "}
                {formatShortSha(activeBannerEntry.job.commit_sha)} ·{" "}
                {activeBannerEntry.job.queue}
              </span>
            </div>
            <p className="mt-1.5 text-xs text-[#b3bdce]">
              Indexing queued — auto-refreshing every 3s until FRESH.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setDismissedJobKey(activeBannerEntry.job.job_id)}
            data-testid="scip-queued-banner-dismiss"
            className="shrink-0 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3 py-1.5 text-[0.6875rem] font-semibold text-[#cbd5e1] transition-colors hover:border-[#64748b]/60 hover:text-white"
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
          className="flex flex-col items-center rounded-xl border border-[#f87171]/40 px-8 py-12 text-center"
          style={{
            background: "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
          }}
        >
          <span className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/45 bg-[#f87171]/15 px-2.5 py-1 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#f87171]">
            <ShieldAlert className="size-3.5" aria-hidden="true" />
            <span>Permission Required · VIEW_TECH_DEBT_AND_SCIP_GRAPH</span>
          </span>
          <h2 className="mt-3 text-[1.0625rem] font-semibold text-[#e2e8f0]">
            SCIP Code Intelligence Requires Engineering Role
          </h2>
          <p className="mt-1.5 max-w-[580px] text-xs leading-5 text-[#cbd5e1]">
            Inspecting repository SCIP symbol graphs and triggering manual
            re-indexing is restricted to Developer, Solution Architect, and
            Tenant Admin roles. Contact your workspace administrator to update
            permissions.
          </p>

          <div className="mt-5 flex flex-wrap justify-center gap-2.5">
            <Link
              href="/"
              className="rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
            >
              Back to Overview →
            </Link>
            {canView && (
              <button
                type="button"
                onClick={() => {
                  void scipQuery.refetch();
                }}
                className="rounded-lg border border-[#292e3d] bg-[#1d2230] px-4 py-2 text-xs font-semibold text-[#e2e8f0] hover:border-[#64748b]/60"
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
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
          >
            <GovernanceKpiCard
              tone="slate"
              label="LINKED REPOSITORIES"
              badge="WORKSPACE"
              valueTestId="scip-kpi-total-repos"
              value={scipQuery.data ? summary.totalRepositories : "—"}
              unit={summary.totalRepositories === 1 ? "repo" : "repos"}
            />

            <GovernanceKpiCard
              tone={
                scipQuery.data &&
                summary.staleCount === 0 &&
                summary.missingCount === 0
                  ? "mint"
                  : "amber"
              }
              label="FRESH INDEXES"
              badge={
                scipQuery.data &&
                summary.staleCount === 0 &&
                summary.missingCount === 0
                  ? "SYNCED"
                  : "ACTION REQ"
              }
              valueTestId="scip-kpi-fresh-count"
              value={
                scipQuery.data
                  ? `${summary.freshCount} / ${summary.totalRepositories}`
                  : "—"
              }
              description={
                scipQuery.data
                  ? `${summary.staleCount} STALE · ${summary.missingCount} MISSING`
                  : undefined
              }
            />

            <GovernanceKpiCard
              tone="mint"
              label="INDEXED SYMBOLS"
              badge="PROTOBUF"
              valueTestId="scip-kpi-symbols-count"
              value={
                scipQuery.data ? formatSymbolCount(summary.totalSymbols) : "—"
              }
              unit="nodes"
            />

            <GovernanceKpiCard
              tone={
                scipQuery.data &&
                summary.totalRepositories > 0 &&
                summary.ramLoadedCount === 0
                  ? "red"
                  : "mint"
              }
              label="RAM CALL GRAPHS"
              badge={summary.ramLoadedCount > 0 ? "IN MEMORY" : "COLD CACHE"}
              valueTestId="scip-kpi-ram-count"
              value={scipQuery.data ? `${summary.ramLoadedCount} Loaded` : "—"}
              valueColor={
                scipQuery.data &&
                summary.totalRepositories > 0 &&
                summary.ramLoadedCount === 0
                  ? "#f87171"
                  : "#e2e8f0"
              }
            />
          </section>

          {scipQuery.isPending ? (
            <div
              data-testid="scip-loading-skeleton"
              aria-busy="true"
              className="space-y-3"
            >
              <div className="h-14 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
              <div className="h-64 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
            </div>
          ) : scipQuery.isError ? (
            <div
              role="alert"
              data-testid="scip-error-alert"
              className="rounded-xl border border-[#f87171]/40 bg-[#111522] p-5"
            >
              <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">
                Failed to load SCIP repository index statuses
              </h2>
              <p className="mt-1 text-xs text-[#cbd5e1]">
                {scipQuery.error instanceof Error
                  ? scipQuery.error.message
                  : "Unexpected error querying /api/v1/refactoring/scip-indexes."}
              </p>
              <button
                type="button"
                onClick={() => {
                  void scipQuery.refetch();
                }}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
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
              className="flex flex-col items-center rounded-xl border border-[#292e3d] bg-[#111522] px-8 py-12 text-center"
            >
              <span className="rounded border border-[#f4bd58]/40 bg-[#382d20] px-2.5 py-1 font-mono text-[0.6875rem] font-semibold uppercase text-[#f4bd58]">
                No Linked Repositories
              </span>
              <h2 className="mt-3 text-base font-semibold text-[#e0e4ef]">
                No repositories available for SCIP indexing
              </h2>
              <p className="mt-1.5 max-w-[540px] text-xs leading-5 text-[#8998b0]">
                Connect a GitHub repository to any workspace project before
                inspecting SCIP index freshness, SHA parity, and symbol call
                graphs.
              </p>

              <div className="mt-5 flex flex-wrap justify-center gap-2.5">
                <Link
                  href="/projects"
                  data-testid="scip-empty-projects-link"
                  className="rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
                >
                  Go to Projects →
                </Link>
                <button
                  type="button"
                  onClick={() => {
                    void scipQuery.refetch();
                  }}
                  className="rounded-lg border border-[#292e3d] bg-[#1d2230] px-4 py-2 text-xs font-semibold text-[#e2e8f0] hover:border-[#64748b]/60"
                >
                  Refresh Status
                </button>
              </div>
            </section>
          ) : (
            <div className="space-y-4">
              {/* View Switcher Tabs */}
              <div
                role="tablist"
                aria-label="Refactoring verification views"
                className="inline-flex flex-wrap items-center gap-1.5 rounded-xl border border-[#292e3d] bg-[#111522] p-1.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === "matrix"}
                  onClick={() => switchView("matrix")}
                  data-testid="scip-tab-matrix"
                  className={cn(
                    "inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-[0.8125rem] font-medium transition-colors",
                    activeView === "matrix"
                      ? "border-[#00e599]/35 bg-[#1d2230] text-[#00e599]"
                      : "border-transparent text-[#9ba3b5] hover:bg-[#191e2b] hover:text-[#e2e8f0]",
                  )}
                >
                  <Code2 className="size-4" aria-hidden="true" />
                  <span>Index Matrix</span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === "explorer"}
                  onClick={() => switchView("explorer")}
                  data-testid="scip-tab-explorer"
                  className={cn(
                    "inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-[0.8125rem] font-medium transition-colors",
                    activeView === "explorer"
                      ? "border-[#00e599]/35 bg-[#1d2230] text-[#00e599]"
                      : "border-transparent text-[#9ba3b5] hover:bg-[#191e2b] hover:text-[#e2e8f0]",
                  )}
                >
                  <GitBranch className="size-4" aria-hidden="true" />
                  <span>Call Graph Explorer</span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={activeView === "proposals"}
                  onClick={() => switchView("proposals")}
                  data-testid="scip-tab-proposals"
                  className={cn(
                    "inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-[0.8125rem] font-medium transition-colors",
                    activeView === "proposals"
                      ? "border-[#00e599]/35 bg-[#1d2230] text-[#00e599]"
                      : "border-transparent text-[#9ba3b5] hover:bg-[#191e2b] hover:text-[#e2e8f0]",
                  )}
                >
                  <Sparkles className="size-4" aria-hidden="true" />
                  <span>AI Refactoring</span>
                </button>
              </div>

              {activeView === "explorer" ? (
                <ScipCallGraphExplorer
                  repositories={repositories}
                  selectedRepoId={explorerRepoId}
                  onSelectRepo={(repoId) => switchView("explorer", repoId)}
                  getProjectName={getProjectName}
                  canTrigger={canTrigger}
                  onOpenTriggerModal={openTriggerModal}
                  queuedByRepo={queuedByRepo}
                />
              ) : activeView === "proposals" ? (
                <RefactoringProposalsPanel
                  repositories={repositories}
                  selectedRepoId={explorerRepoId}
                  onSelectRepo={(repoId) => switchView("proposals", repoId)}
                  getProjectName={getProjectName}
                  canTrigger={canTrigger}
                  onScipParityConflictQueued={(conflict: ScipParityConflictDetail) => {
                    const nextQueued: Record<string, QueuedJobEntry> = {};
                    const repoLookup = new Map(
                      repositories.map((r) => [r.repository_id, r]),
                    );
                    const jobsToRegister =
                      conflict.reindex_jobs.length > 0
                        ? conflict.reindex_jobs
                        : [
                            {
                              job_id: conflict.reindex_job_id,
                              repository_id: conflict.repository_id,
                              commit_sha: conflict.repository_head_sha,
                              priority: "high" as const,
                              queue: conflict.queue,
                            },
                          ];
                    for (const job of jobsToRegister) {
                      const repoItem = repoLookup.get(job.repository_id);
                      nextQueued[job.repository_id] = {
                        job: {
                          ...job,
                          status: "queued",
                        },
                        repoName: repoItem?.full_name ?? job.repository_id,
                        baselineIndexedAt: repoItem?.indexed_at ?? null,
                        baselineFreshness: repoItem?.freshness ?? "STALE",
                      };
                    }
                    setQueuedByRepo((prev) => ({ ...prev, ...nextQueued }));
                    setBannerJobKey(jobsToRegister[0].job_id);
                    setDismissedJobKey(null);
                  }}
                />
              ) : (
                <section className="w-full overflow-visible rounded-xl border border-[#292e3d] bg-[#111522]">
              {/* Panel Header */}
              <div className="flex min-h-[50px] items-center justify-between gap-3 rounded-t-xl border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
                <div className="flex items-center gap-3">
                  <Code2 className="h-5 w-5 text-[#39d5e0]" aria-hidden="true" />
                  <h2 className="text-base font-semibold text-[#e2e8f0]">
                    SCIP Index Matrix
                  </h2>
                </div>
                <span className="font-mono text-[0.6875rem] text-[#929bad]">
                  {filteredRepositories.length} of {repositories.length} repositories
                </span>
              </div>

              {/* Filter Bar */}
              <div
                aria-label="Repository SCIP filters"
                data-testid="scip-filter-bar"
                className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[#292e3d] bg-[#0e121e] px-5 py-3"
              >
                <div className="flex min-w-[240px] flex-1 items-center gap-2 rounded-lg border border-[#252d3d] bg-[#111522] px-3 py-1.5 focus-within:border-[#00e599]/60">
                  <Search
                    className="size-3.5 shrink-0 text-[#929bad]"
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
                    className="min-w-0 flex-1 border-0 border-none bg-transparent p-0 text-xs text-[#e1e6f0] placeholder:text-[#69778f] shadow-none outline-none ring-0 focus:border-none focus:outline-none focus:ring-0 [&::-webkit-search-cancel-button]:hidden"
                    style={{ border: "none", outline: "none", boxShadow: "none" }}
                  />
                  {searchTerm.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSearchTerm("")}
                      aria-label="Clear repository filter"
                      className="rounded p-0.5 text-[#929bad] hover:text-white"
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
                        ["ALL", `All (${summary.totalRepositories})`, "#929bad"],
                        ["FRESH", `FRESH (${summary.freshCount})`, "#00e599"],
                        ["STALE", `STALE (${summary.staleCount})`, "#f4bd58"],
                        [
                          "MISSING",
                          `MISSING (${summary.missingCount})`,
                          "#f87171",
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
                            "rounded-md border px-2.5 py-1 font-mono text-[0.6875rem] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
                            active
                              ? "border-[#00e599]/50 bg-[#103c32] font-semibold text-[#00e599]"
                              : "border-[#252d3d] bg-[#191e2b] hover:border-[#64748b]/50",
                          )}
                          style={!active ? { color: inactiveColor } : undefined}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Table or Empty Filter State */}
              {filteredRepositories.length === 0 ? (
                <section
                  data-testid="scip-empty-filtered"
                  className="flex flex-col items-center px-6 py-12 text-center"
                >
                  <p className="text-sm font-semibold text-[#e0e4ef]">
                    No repositories match your active filters
                  </p>
                  <p className="mt-1 text-xs text-[#8998b0]">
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
                    className="mt-4 rounded-lg border border-[#292e3d] bg-[#1d2230] px-4 py-2 text-xs font-semibold text-[#e2e8f0] hover:border-[#64748b]/60 hover:text-white"
                  >
                    Clear Filters
                  </button>
                </section>
              ) : (
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={tableCaptionId}
                  className="manta-scip-table-wrapper"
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
                      <tr className="border-b border-[#292e3d] bg-[#0e121e] font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.14em] text-[#929bad]">
                        <th scope="col" className="!bg-[#0e121e] px-5 py-3.5">
                          Repository &amp; Project
                        </th>
                        <th scope="col" className="!bg-[#0e121e] px-3 py-3.5">
                          Freshness
                        </th>
                        <th scope="col" className="!bg-[#0e121e] px-3 py-3.5">
                          Commit SHA Parity
                        </th>
                        <th scope="col" className="!bg-[#0e121e] px-3 py-3.5">
                          Symbols &amp; RAM Cache
                        </th>
                        <th scope="col" className="!bg-[#0e121e] px-3 py-3.5">
                          Last Indexed
                        </th>
                        <th
                          scope="col"
                          className="!bg-[#0e121e] px-5 py-3.5 text-right"
                        >
                          Action
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#252d3d]/70">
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
                            onClick={() => setDrawerRepoId(repo.repository_id)}
                            className="cursor-pointer bg-[#191e2b]/65 transition-colors hover:bg-[#202636]"
                          >
                            <th scope="row" className="px-5 py-3.5 font-normal">
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setDrawerRepoId(repo.repository_id);
                                }}
                                data-testid={`scip-repo-inspect-${repo.repository_id}`}
                                className="group block text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
                              >
                                <span className="inline-flex items-center gap-1 text-[0.8125rem] font-medium text-[#e1e6f0] underline decoration-[#293651] underline-offset-4 transition-colors group-hover:text-[#00e599] group-hover:decoration-[#00e599]/70">
                                  <span>{repo.full_name}</span>
                                  <ChevronRight
                                    className="size-3.5 shrink-0 text-[#69778f] transition-transform group-hover:translate-x-0.5 group-hover:text-[#00e599]"
                                    aria-hidden="true"
                                  />
                                </span>
                                <span className="mt-0.5 block font-mono text-[0.6875rem] text-[#929bad]">
                                  {repo.default_branch} ·{" "}
                                  {getProjectName(repo.project_id)}
                                </span>
                              </button>
                            </th>

                            <td
                              data-label="Freshness"
                              className="px-3 py-3.5 align-middle"
                            >
                              <ScipFreshnessBadge
                                freshness={repo.freshness}
                                testId={`scip-freshness-badge-${repo.repository_id}`}
                              />
                            </td>

                            <td
                              data-label="Commit SHA Parity"
                              className={cn(
                                "px-3 py-3.5 align-middle font-mono text-[0.6875rem] font-medium",
                                repo.freshness === "STALE"
                                  ? "text-[#f4bd58]"
                                  : repo.freshness === "MISSING"
                                    ? "text-[#f87171]"
                                    : "text-[#b3bdce]",
                              )}
                            >
                              {shaDisplay}
                            </td>

                            <td
                              data-label="Symbols & RAM Cache"
                              className={cn(
                                "px-3 py-3.5 align-middle font-mono text-[0.6875rem] font-medium",
                                repo.graph_loaded_in_ram
                                  ? "text-[#00e599]"
                                  : "text-[#929bad]",
                              )}
                            >
                              {formatSymbolCount(repo.symbols_count)} symbols ·{" "}
                              {repo.graph_loaded_in_ram ? "In RAM" : "Cold"}
                            </td>

                            <td
                              data-label="Last Indexed"
                              className="px-3 py-3.5 align-middle font-mono text-[0.6875rem] text-[#929bad]"
                            >
                              {formatRelativeIndexedAt(repo.indexed_at)}
                              {repo.indexer_version
                                ? ` · ${repo.indexer_version}`
                                : ""}
                            </td>

                            <td
                              data-label="Action"
                              className="px-5 py-3.5 text-right align-middle"
                            >
                              <div className="inline-flex items-center justify-end gap-2 whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    setDrawerRepoId(repo.repository_id);
                                  }}
                                  data-testid={`scip-details-button-${repo.repository_id}`}
                                  className="inline-flex items-center gap-1 rounded-md border border-[#292e3d] bg-[#191e2b] px-2.5 py-1.5 text-[0.6875rem] font-medium text-[#cbd5e1] transition-colors hover:border-[#00e599]/50 hover:text-[#00e599] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                                >
                                  <span>Details</span>
                                </button>

                                {repo.freshness !== "MISSING" && (
                                  <button
                                    type="button"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      switchView("explorer", repo.repository_id);
                                    }}
                                    data-testid={`scip-explore-graph-button-${repo.repository_id}`}
                                    className="inline-flex items-center gap-1 rounded-md border border-[#293651] bg-[#182033] px-2.5 py-1.5 text-[0.6875rem] font-medium text-[#39d5e0] transition-colors hover:border-[#39d5e0]/60 hover:bg-[#12313a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                                  >
                                    <GitBranch
                                      className="size-3"
                                      aria-hidden="true"
                                    />
                                    <span>Graph</span>
                                  </button>
                                )}

                                {queuedEntry ? (
                                  <span
                                    data-testid={`scip-queued-badge-${repo.repository_id}`}
                                    className="inline-flex items-center rounded border border-[#16444c] bg-[#12313a] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#40dce5]"
                                  >
                                    Queued · {queuedEntry.job.priority}
                                  </span>
                                ) : canTrigger ? (
                                  <button
                                    type="button"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      openTriggerModal(repo);
                                    }}
                                    data-testid={`scip-reindex-button-${repo.repository_id}`}
                                    className={cn(
                                      "rounded-md px-3 py-1.5 text-[0.6875rem] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]",
                                      repo.freshness === "MISSING"
                                        ? "bg-[#16d99b] text-[#071b17] hover:bg-[#2aebb0]"
                                        : repo.freshness === "STALE"
                                          ? "border border-[#00e599]/45 bg-[#103c32] text-[#00e599] hover:bg-[#144a3d]"
                                          : "border border-[#292e3d] bg-[#1d2230] text-[#e2e8f0] hover:border-[#64748b]/60 hover:text-white",
                                    )}
                                  >
                                    {repo.freshness === "MISSING"
                                      ? "Index Now"
                                      : "Re-index"}
                                  </button>
                                ) : (
                                  <span className="font-mono text-[0.6875rem] text-[#69778f]">
                                    Read-only
                                  </span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Footer Bar */}
              <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-3 rounded-b-xl border-t border-[#292e3d] bg-[#0e121e] px-5 py-3">
                <span className="text-[0.6875rem] text-[#929bad]">
                  Showing {filteredRepositories.length}{" "}
                  {filteredRepositories.length === 1
                    ? "repository"
                    : "repositories"}
                </span>

                <div className="flex items-center gap-4 font-mono text-[0.6875rem]">
                  <span className="text-[#00e599]">
                    Fresh: {summary.freshCount}
                  </span>
                  <span className="text-[#f4bd58]">
                    Stale: {summary.staleCount}
                  </span>
                  <span className="text-[#f87171]">
                    Missing: {summary.missingCount}
                  </span>
                </div>
              </div>
                </section>
              )}
            </div>
          )}
        </>
      )}
    </div>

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
        onExploreGraph={(item) => {
          setDrawerRepoId(null);
          switchView("explorer", item.repository_id);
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
    </>
  );
}
