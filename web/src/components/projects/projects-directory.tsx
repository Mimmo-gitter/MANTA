"use client";

import { useEffect, useId, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  FolderKanban,
  FolderPlus,
  Loader2,
  MoreVertical,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import { useAuth } from "@/providers/auth-provider";
import { usePermissions } from "@/hooks/use-permissions";
import { isApiHttpError } from "@/lib/api-client";
import { formatRelativeTime } from "@/lib/projects-api";
import { useProjectsQuery } from "@/hooks/use-projects";
import type { ProjectItem } from "@/types/project";
import { ArchiveProjectModal } from "@/components/projects/archive-project-modal";
import { CreateProjectModal } from "@/components/projects/create-project-modal";
import {
  FilterDropdown,
  type FilterDropdownOption,
} from "@/components/ui/filter-dropdown";
import {
  GOVERNANCE_TONE_STYLES,
  GovernanceKpiCard,
  GovernancePageHeader,
} from "@/components/ui/governance-theme";
import { cn } from "@/lib/utils";

type HealthFilter = "all" | "active" | "setup" | "inactive";
type RepoFilter = "all" | "with-repos" | "no-repos";

const PAGE_SIZE = 6;

const SIGNAL_SHORT_LABELS: Record<string, string> = {
  github_deployments_api: "GitHub Deployments",
  argocd_postsync_webhook: "ArgoCD PostSync",
  direct_deployment_api: "Direct API",
};

const SIGNAL_PILL_LABELS: Record<string, string> = {
  github_deployments_api: "GitHub",
  argocd_postsync_webhook: "ArgoCD",
  direct_deployment_api: "Direct API",
};

function getProjectInitials(name: string): string {
  const words = name.trim().split(/[\s-_]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return name.slice(0, 2).toUpperCase() || "PR";
}

function getProjectStatus(project: ProjectItem): "active" | "setup" | "inactive" {
  if (!project.is_active) return "inactive";
  if (project.repositories.length === 0) return "setup";
  return "active";
}

function ProjectsDirectorySkeleton() {
  return (
    <div className="space-y-6" data-testid="projects-loading-skeleton">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="h-[118px] animate-pulse rounded-lg border border-[#1e293b] bg-[#191d28]"
          />
        ))}
      </div>
      <div className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
        <div className="flex h-[50px] items-center justify-between border-b border-[#292e3d] bg-[#1d2230] px-5">
          <div className="flex items-center gap-2.5">
            <span className="text-base font-semibold text-[#e2e8f0]">
              Workspace Projects
            </span>
            <span className="h-[20px] w-[28px] animate-pulse rounded-full bg-[#293651]" />
          </div>
          <div className="flex items-center gap-2">
            <span className="h-[30px] w-[180px] animate-pulse rounded-lg bg-[#0e121e]" />
            <span className="h-[30px] w-[96px] animate-pulse rounded-lg bg-[#0e121e]" />
          </div>
        </div>
        <div className="grid grid-cols-1 gap-3.5 p-5 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div
              key={idx}
              className="flex h-[160px] animate-pulse flex-col justify-between rounded-lg border border-[#252d3d] bg-[#191e2b] p-4"
            >
              <div className="flex items-center gap-2.5">
                <div className="size-[34px] rounded-full bg-[#252d3d]" />
                <div className="flex-1 space-y-2">
                  <div className="h-[13px] w-[130px] rounded bg-[#252d3d]" />
                  <div className="h-[10px] w-[96px] rounded bg-[#202636]" />
                </div>
              </div>
              <div className="space-y-2">
                <div className="h-[10px] w-full rounded bg-[#202636]" />
                <div className="h-[10px] w-[72%] rounded bg-[#202636]" />
              </div>
              <div className="flex items-center justify-between pt-2">
                <div className="h-[20px] w-[132px] rounded bg-[#202636]" />
                <div className="h-[20px] w-[62px] rounded bg-[#252d3d]" />
              </div>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-center gap-2 border-t border-[#292e3d] bg-[#0e121e] px-5 py-3 font-mono text-[0.6875rem] text-[#929bad]">
          <Loader2 className="size-3.5 animate-spin text-[#00e599]" aria-hidden="true" />
          <span>Syncing workspace projects &amp; GitHub repository telemetry...</span>
        </div>
      </div>
    </div>
  );
}

export function ProjectsDirectory() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { tenantName } = useAuth();
  const { can } = usePermissions();
  const isTenantAdmin = can("MANAGE_WEBHOOK_INTEGRATIONS");

  const projectsQuery = useProjectsQuery();
  const initialQuery = searchParams.get("q") ?? "";

  const [searchTerm, setSearchTerm] = useState(initialQuery);
  const [statusFilter, setStatusFilter] = useState<HealthFilter>("all");
  const [repoFilter, setRepoFilter] = useState<RepoFilter>("all");
  const [page, setPage] = useState(1);
  const [createOpen, setCreateOpen] = useState(false);
  const [createInitialName, setCreateInitialName] = useState("");
  const [archiveTarget, setArchiveTarget] = useState<ProjectItem | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(true);
  const [copiedTrace, setCopiedTrace] = useState(false);
  const [fallbackTraceId] = useState(
    () => `req-${Math.random().toString(36).slice(2, 10)}`,
  );

  const searchInputId = useId();
  const statusSelectId = useId();
  const repoSelectId = useId();

  useEffect(() => {
    setSearchTerm(searchParams.get("q") ?? "");
    setPage(1);
  }, [searchParams]);

  useEffect(() => {
    if (!openMenuId) return;
    function handleOutsideClick(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Element && target.closest("[data-project-card-menu]")) {
        return;
      }
      setOpenMenuId(null);
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpenMenuId(null);
      }
    }
    document.addEventListener("pointerdown", handleOutsideClick);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("pointerdown", handleOutsideClick);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [openMenuId]);

  useEffect(() => {
    if (!copiedNotice) return;
    const timer = window.setTimeout(() => setCopiedNotice(null), 3500);
    return () => window.clearTimeout(timer);
  }, [copiedNotice]);

  const projects = useMemo(
    () => projectsQuery.data ?? [],
    [projectsQuery.data],
  );

  const summary = useMemo(() => {
    let activeCount = 0;
    let setupCount = 0;
    let inactiveCount = 0;
    let totalRepos = 0;
    let withReposCount = 0;
    let noReposCount = 0;

    for (const project of projects) {
      totalRepos += project.repositories.length;
      if (project.repositories.length > 0) withReposCount += 1;
      else noReposCount += 1;

      const st = getProjectStatus(project);
      if (st === "active") activeCount += 1;
      else if (st === "setup") setupCount += 1;
      else inactiveCount += 1;
    }

    return {
      total: projects.length,
      activeCount,
      setupCount,
      inactiveCount,
      totalRepos,
      withReposCount,
      noReposCount,
    };
  }, [projects]);

  const statusOptions = useMemo<FilterDropdownOption<HealthFilter>[]>(
    () => [
      {
        value: "all",
        label: "All statuses",
        triggerText: `All statuses (${summary.total})`,
        count: summary.total,
        dotClassName: "bg-[#64748b]",
      },
      {
        value: "active",
        label: "Active",
        count: summary.activeCount,
        dotClassName: "bg-[#00e599]",
      },
      {
        value: "setup",
        label: "Setup required",
        count: summary.setupCount,
        dotClassName: "bg-[#fbbf24]",
      },
      {
        value: "inactive",
        label: "Inactive",
        count: summary.inactiveCount,
        dotClassName: "bg-[#ef4444]",
      },
    ],
    [
      summary.activeCount,
      summary.inactiveCount,
      summary.setupCount,
      summary.total,
    ],
  );

  const repoOptions = useMemo<FilterDropdownOption<RepoFilter>[]>(
    () => [
      {
        value: "all",
        label: "All repos",
        triggerText: `All repos (${summary.total})`,
        count: summary.total,
        dotClassName: "bg-[#64748b]",
      },
      {
        value: "with-repos",
        label: "With linked repos",
        count: summary.withReposCount,
        dotClassName: "bg-[#00e599]",
      },
      {
        value: "no-repos",
        label: "No repos linked",
        count: summary.noReposCount,
        dotClassName: "bg-[#60a5fa]",
      },
    ],
    [summary.noReposCount, summary.total, summary.withReposCount],
  );

  const activeStatusOption =
    statusOptions.find((opt) => opt.value === statusFilter) ?? statusOptions[0];
  const activeRepoOption =
    repoOptions.find((opt) => opt.value === repoFilter) ?? repoOptions[0];

  const filteredProjects = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();
    return projects.filter((project) => {
      const status = getProjectStatus(project);
      if (statusFilter !== "all" && status !== statusFilter) {
        return false;
      }
      if (repoFilter === "with-repos" && project.repositories.length === 0) {
        return false;
      }
      if (repoFilter === "no-repos" && project.repositories.length > 0) {
        return false;
      }
      if (!query) return true;

      const repoMatch = project.repositories.some((repo) =>
        repo.full_name.toLowerCase().includes(query),
      );
      return (
        project.name.toLowerCase().includes(query) ||
        project.slug.toLowerCase().includes(query) ||
        repoMatch
      );
    });
  }, [projects, repoFilter, searchTerm, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredProjects.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginatedProjects = filteredProjects.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE,
  );

  const resetFilters = () => {
    setSearchTerm("");
    setStatusFilter("all");
    setRepoFilter("all");
    setPage(1);
    if (searchParams.get("q")) {
      router.replace("/projects");
    }
  };

  const openCreateModal = (prefillName = "") => {
    setCreateInitialName(prefillName);
    setCreateOpen(true);
  };

  const handleCopySlug = async (slug: string) => {
    setOpenMenuId(null);
    try {
      await navigator.clipboard.writeText(slug);
      setCopiedNotice(`Copied slug '${slug}' to clipboard.`);
    } catch {
      setCopiedNotice(`Slug: ${slug}`);
    }
  };

  const hasActiveFilters = Boolean(
    searchTerm.trim() || statusFilter !== "all" || repoFilter !== "all",
  );
  const errorStatus = isApiHttpError(projectsQuery.error)
    ? projectsQuery.error.status
    : 500;
  const errorTraceId =
    (isApiHttpError(projectsQuery.error) && projectsQuery.error.requestId) ||
    fallbackTraceId;
  const errorMessageText =
    projectsQuery.error instanceof Error
      ? projectsQuery.error.message
      : "Failed to fetch /api/v1/projects from backend.";

  const handleCopyTraceId = async () => {
    try {
      await navigator.clipboard.writeText(errorTraceId);
      setCopiedTrace(true);
      window.setTimeout(() => setCopiedTrace(false), 1800);
    } catch {
      setCopiedNotice(`Trace ID: ${errorTraceId}`);
    }
  };

  return (
    <div
      className="min-h-full w-full min-w-0 space-y-6 p-4 sm:p-6 lg:p-8"
    >
      <GovernancePageHeader
        breadcrumbs={[{ label: "Workspace" }, { label: "Projects" }]}
        breadcrumbLabel="Page Breadcrumb"
        title="Projects"
        help={{
          summary:
            "Manage engineering projects, linked GitHub repositories, and delivery configuration.",
          points: [
            {
              label: "Project Status",
              detail:
                "Active projects receive telemetry; Setup Required projects still need linked repositories.",
            },
            {
              label: "Repository Linking",
              detail:
                "Open any project to link GitHub repositories, deployment signals, and health checks.",
            },
            {
              label: "Settings",
              detail:
                "Configure Slack/Discord alerts, SLA thresholds, and WIP limits per project.",
            },
          ],
        }}
        action={
          <button
            type="button"
            onClick={() => openCreateModal("")}
            disabled={!isTenantAdmin}
            aria-disabled={!isTenantAdmin}
            title={
              !isTenantAdmin
                ? "Only Tenant Administrators can create projects"
                : "Create a new project workspace"
            }
            data-testid="create-project-button"
            className="inline-flex h-[40px] shrink-0 items-center justify-center gap-2 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f131d] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Plus className="size-4" aria-hidden="true" />
            <span>Create Project</span>
          </button>
        }
      />

      {projectsQuery.isLoading ? (
        <ProjectsDirectorySkeleton />
      ) : projectsQuery.isError ? (
        <div
          role="alert"
          data-testid="projects-error-state"
          className="overflow-hidden rounded-xl border border-[#f87171]/40 bg-[#111522]"
        >
          <div
            className="flex flex-wrap items-center justify-between gap-3.5 border-b border-[#f87171]/25 px-5 py-4"
            style={{
              background: GOVERNANCE_TONE_STYLES.red.cardBackground,
            }}
          >
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-[#f87171]/40 bg-[#f87171]/10 text-[#f87171]">
                <AlertCircle className="size-[18px]" aria-hidden="true" />
              </div>
              <div>
                <div className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/40 bg-[#f87171]/15 px-2 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.6px] text-[#fca5a5]">
                  <span
                    className="size-[5px] rounded-full bg-[#f87171]"
                    aria-hidden="true"
                  />
                  <span>Project Registry Error · HTTP {errorStatus}</span>
                </div>
                <h2 className="mt-1.5 text-[0.9375rem] font-semibold text-[#e2e8f0]">
                  Unable to load workspace projects
                </h2>
                <p className="mt-0.5 text-xs text-[#929bad]">
                  Last cached project snapshot unavailable · Please verify backend connectivity
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowDiagnostics((prev) => !prev)}
                data-testid="projects-error-details-toggle"
                className="inline-flex h-[34px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3 text-xs font-medium text-[#cbd5e1] transition-colors hover:border-[#3b455e] hover:text-white"
              >
                {showDiagnostics ? (
                  <>
                    <ChevronUp className="size-[13px]" aria-hidden="true" />
                    <span>Hide error details</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="size-[13px]" aria-hidden="true" />
                    <span>Show error details</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => projectsQuery.refetch()}
                disabled={projectsQuery.isFetching}
                data-testid="projects-retry-button"
                className="inline-flex h-[34px] items-center gap-1.5 rounded-lg border border-[#00e599]/45 bg-[#103c32] px-3.5 text-xs font-semibold text-[#00e599] transition-colors hover:bg-[#144a3d] disabled:cursor-not-allowed disabled:opacity-60"
              >
                <RefreshCw
                  className={cn(
                    "size-[13px]",
                    projectsQuery.isFetching && "animate-spin",
                  )}
                  aria-hidden="true"
                />
                <span>
                  {projectsQuery.isFetching ? "Retrying..." : "Retry Connection"}
                </span>
              </button>
            </div>
          </div>

          {showDiagnostics && (
            <div
              data-testid="projects-diagnostic-trace"
              className="bg-[#0e121e] px-5 py-4"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.7px] text-[#929bad]">
                  Diagnostic Trace · Tenant Admin View
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyTraceId()}
                  className="inline-flex items-center gap-1 rounded border border-[#252d3d] bg-[#191e2b] px-2 py-1 font-mono text-[0.6875rem] text-[#cbd5e1] hover:border-[#3b455e] hover:text-white"
                >
                  {copiedTrace ? (
                    <Check className="size-[11px] text-[#00e599]" aria-hidden="true" />
                  ) : (
                    <Copy className="size-[11px]" aria-hidden="true" />
                  )}
                  <span>{copiedTrace ? "Copied" : "Copy Trace ID"}</span>
                </button>
              </div>
              <div className="space-y-1 rounded-lg border border-[#252d3d] bg-[#111522] p-3 font-mono text-[0.6875rem] leading-[1.125rem] text-[#cbd5e1]">
                <div className="text-[#fca5a5]">
                  <span className="text-[#929bad]">ERROR: </span>
                  {errorMessageText}
                </div>
                <div>
                  <span className="text-[#929bad]">TRACE ID: </span>
                  {errorTraceId}
                </div>
                <div>
                  <span className="text-[#929bad]">ENDPOINT: </span>
                  GET /api/v1/projects
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* 4-Card Status Summary Strip */}
          <section
            aria-label="Projects status summary"
            data-testid="projects-summary-strip"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
          >
            <GovernanceKpiCard
              tone="slate"
              label="TOTAL PROJECTS"
              badge="WORKSPACE"
              value={summary.total}
              unit={summary.total === 1 ? "project" : "projects"}
              description={`${summary.totalRepos} linked repos`}
            />

            <GovernanceKpiCard
              tone="mint"
              label="ACTIVE"
              badge="OPERATIONAL"
              value={summary.activeCount}
              unit="active"
            />

            <GovernanceKpiCard
              tone="amber"
              label="AWAITING REPOS"
              badge="SETUP REQ"
              value={summary.setupCount}
              unit="awaiting repos"
            />

            <GovernanceKpiCard
              tone={summary.inactiveCount > 0 ? "red" : "slate"}
              label="INACTIVE"
              badge={summary.inactiveCount > 0 ? "ATTENTION" : "CLEAR"}
              value={summary.inactiveCount}
              unit="inactive"
              valueColor={summary.inactiveCount > 0 ? "#f87171" : "#e2e8f0"}
            />
          </section>

          {/* Directory Card */}
          <div className="flex w-full flex-col overflow-visible rounded-xl border border-[#292e3d] bg-[#111522]">
            {/* Toolbar */}
            <div className="flex min-h-[50px] w-full shrink-0 flex-wrap items-center justify-between gap-3 rounded-t-xl border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
              <div className="flex items-center gap-2.5">
                <FolderKanban className="h-5 w-5 text-[#39d5e0]" aria-hidden="true" />
                <h2 className="text-base font-semibold text-[#e2e8f0]">
                  Workspace Projects
                </h2>
                {projects.length > 0 && filteredProjects.length === 0 ? (
                  <span
                    data-testid="projects-filtered-zero-badge"
                    className="flex items-start rounded-full border border-[#f4bd58]/40 bg-[#382d20] px-2 py-0.5 font-mono text-[0.6875rem] font-bold leading-normal text-[#f4bd58]"
                  >
                    0 of {projects.length}
                  </span>
                ) : (
                  <span className="flex items-start rounded-full border border-[#103c32] bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-bold leading-normal text-[#00e599]">
                    {filteredProjects.length}
                  </span>
                )}
              </div>

              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                <div className="relative flex h-[32px] w-full items-center gap-2 rounded-lg border border-[#252d3d] bg-[#0e121e] px-2.5 transition-colors focus-within:border-[#00e599] sm:w-[236px] sm:shrink-0">
                  <Search
                    className="size-[14px] shrink-0 text-[#929bad]"
                    aria-hidden="true"
                  />
                  <label htmlFor={searchInputId} className="sr-only">
                    Search projects or repositories
                  </label>
                  <input
                    id={searchInputId}
                    type="text"
                    value={searchTerm}
                    onChange={(e) => {
                      setSearchTerm(e.target.value);
                      setPage(1);
                    }}
                    placeholder="Search projects or repos..."
                    data-testid="projects-filter-input"
                    className="w-full border-0 border-none bg-transparent p-0 font-sans text-xs font-normal leading-normal text-[#e1e6f0] placeholder-[#69778f] shadow-none outline-none ring-0 focus:border-none focus:outline-none focus:ring-0"
                    style={{ border: "none", outline: "none", boxShadow: "none" }}
                  />
                  {searchTerm && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchTerm("");
                        setPage(1);
                      }}
                      aria-label="Clear search"
                      className="text-[#929bad] hover:text-white"
                    >
                      &times;
                    </button>
                  )}
                </div>

                <div>
                  <label htmlFor={statusSelectId} className="sr-only">
                    Filter by project status
                  </label>
                  <FilterDropdown
                    selectId={statusSelectId}
                    testId="projects-status-filter"
                    triggerTestId="projects-status-filter-trigger"
                    popoverTestId="projects-status-filter-popover"
                    ariaLabel="Filter projects by status"
                    headerLabel="FILTER BY PROJECT STATUS"
                    value={statusFilter}
                    onChange={(next) => {
                      setStatusFilter(next);
                      setPage(1);
                    }}
                    options={statusOptions}
                    triggerLabel={
                      activeStatusOption.triggerText ?? activeStatusOption.label
                    }
                    isActive={statusFilter !== "all"}
                    popoverWidthClassName="w-[min(236px,calc(100vw-24px))]"
                  />
                </div>

                <div>
                  <label htmlFor={repoSelectId} className="sr-only">
                    Filter by linked repositories
                  </label>
                  <FilterDropdown
                    selectId={repoSelectId}
                    testId="projects-repo-filter"
                    triggerTestId="projects-repo-filter-trigger"
                    popoverTestId="projects-repo-filter-popover"
                    ariaLabel="Filter projects by linked repositories"
                    headerLabel="FILTER BY REPOSITORIES"
                    value={repoFilter}
                    onChange={(next) => {
                      setRepoFilter(next);
                      setPage(1);
                    }}
                    options={repoOptions}
                    triggerLabel={
                      activeRepoOption.triggerText ?? activeRepoOption.label
                    }
                    isActive={repoFilter !== "all"}
                    popoverWidthClassName="w-[min(236px,calc(100vw-24px))]"
                  />
                </div>
              </div>
            </div>

            {/* Active Filter Chips Bar (Figma 1D) */}
            {projects.length > 0 && hasActiveFilters && (
              <div
                data-testid="projects-active-filters-bar"
                className="flex flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] bg-[#0e121e] px-5 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.12em] text-[#929bad]">
                    Active Filters:
                  </span>
                  {searchTerm.trim() && (
                    <button
                      type="button"
                      data-testid="filter-chip-search"
                      onClick={() => {
                        setSearchTerm("");
                        setPage(1);
                        if (searchParams.get("q")) router.replace("/projects");
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#103c32] bg-[#103c32] px-2 py-1 font-mono text-[0.6875rem] text-[#00e599] hover:bg-[#144a3d]"
                    >
                      <span>Search: &ldquo;{searchTerm.trim()}&rdquo;</span>
                      <X className="size-[11px]" aria-hidden="true" />
                    </button>
                  )}
                  {statusFilter !== "all" && (
                    <button
                      type="button"
                      data-testid="filter-chip-status"
                      onClick={() => {
                        setStatusFilter("all");
                        setPage(1);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#252d3d] bg-[#191e2b] px-2 py-1 font-mono text-[0.6875rem] text-[#cbd5e1] hover:border-[#39d5e0]/40 hover:text-white"
                    >
                      <span>Status: {activeStatusOption.label}</span>
                      <X className="size-[11px]" aria-hidden="true" />
                    </button>
                  )}
                  {repoFilter !== "all" && (
                    <button
                      type="button"
                      data-testid="filter-chip-repo"
                      onClick={() => {
                        setRepoFilter("all");
                        setPage(1);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#252d3d] bg-[#191e2b] px-2 py-1 font-mono text-[0.6875rem] text-[#cbd5e1] hover:border-[#39d5e0]/40 hover:text-white"
                    >
                      <span>Repos: {activeRepoOption.label}</span>
                      <X className="size-[11px]" aria-hidden="true" />
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={resetFilters}
                  className="font-mono text-[0.6875rem] text-[#929bad] underline-offset-2 hover:text-[#00e599] hover:underline"
                >
                  Reset all filters
                </button>
              </div>
            )}

            {/* Cards / Empty States */}
            {projects.length === 0 ? (
              <div className="p-6">
                <div
                  data-testid="projects-empty-state"
                  className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[#292e3d] bg-[#0e121e] px-6 py-14 text-center"
                >
                  <div className="flex size-12 items-center justify-center rounded-xl border border-[#103c32] bg-[#103c32] text-[#00e599]">
                    <FolderPlus className="size-5" aria-hidden="true" />
                  </div>
                  <h3 className="mt-4 text-base font-semibold text-[#e0e4ef]">
                    No engineering projects yet
                  </h3>
                  <p className="mt-1.5 max-w-[440px] text-xs leading-5 text-[#8998b0]">
                    Create your first project workspace in{" "}
                    {tenantName && tenantName !== "Unknown Tenant"
                      ? tenantName
                      : "this workspace"}{" "}
                    to connect GitHub repositories, ingest webhook events, and
                    track DORA engineering metrics.
                  </p>
                  <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => openCreateModal("")}
                      disabled={!isTenantAdmin}
                      aria-disabled={!isTenantAdmin}
                      title={
                        !isTenantAdmin
                          ? "Only Tenant Administrators can create projects"
                          : undefined
                      }
                      data-testid="create-first-project-button"
                      className="inline-flex h-[38px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <Plus className="size-3.5" aria-hidden="true" />
                      <span>Create First Project</span>
                    </button>
                    <Link
                      href="/integrations"
                      className="inline-flex h-[38px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-4 text-xs font-medium text-[#cbd5e1] transition-colors hover:border-[#3b455e] hover:text-white"
                    >
                      <span>View Integrations</span>
                      <span aria-hidden="true">&rarr;</span>
                    </Link>
                  </div>
                </div>
              </div>
            ) : filteredProjects.length === 0 ? (
              <div className="p-6">
                <div
                  data-testid="projects-filter-empty-state"
                  className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[#292e3d] bg-[#0e121e] px-6 py-12 text-center"
                >
                  <div className="flex size-11 items-center justify-center rounded-xl border border-[#f4bd58]/35 bg-[#382d20] text-[#f4bd58]">
                    <Search className="size-[18px]" aria-hidden="true" />
                  </div>
                  <h3 className="mt-3 text-base font-semibold text-[#e0e4ef]">
                    No matching workspace projects found
                  </h3>
                  <p className="mt-1 max-w-[440px] text-xs text-[#8998b0]">
                    No workspace projects matched your active search or filter criteria.
                  </p>
                  <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={resetFilters}
                      data-testid="projects-reset-filters-button"
                      className="inline-flex h-[34px] items-center rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-medium text-[#cbd5e1] hover:border-[#00e599]/50 hover:text-white"
                    >
                      Clear search &amp; filters
                    </button>
                    {searchTerm.trim() && isTenantAdmin && (
                      <button
                        type="button"
                        onClick={() => openCreateModal(searchTerm.trim())}
                        data-testid="projects-create-from-search-button"
                        className="inline-flex h-[34px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-3.5 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
                      >
                        <Plus className="size-[13px]" aria-hidden="true" />
                        <span>Create &ldquo;{searchTerm.trim()}&rdquo;</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3.5 p-5 md:grid-cols-2 xl:grid-cols-3">
                  {paginatedProjects.map((project) => {
                    const status = getProjectStatus(project);
                    const repoCount = project.repositories.length;
                    const signalKey =
                      project.authoritative_deployment_signal ||
                      project.authoritative_cd_signal;
                    const signalShort =
                      SIGNAL_SHORT_LABELS[signalKey] || signalKey;
                    const signalPill =
                      SIGNAL_PILL_LABELS[signalKey] || signalShort;
                    const summaryCopy =
                      project.description?.trim() ||
                      `SLA ${project.tier_sla_hours}h · WIP limit ${project.wip_limit_per_dev}/dev · PR stale ${project.pr_stale_threshold_hours}h`;

                    const cardBorder =
                      status === "inactive"
                        ? "border-[#f87171]/35 hover:border-[#f87171]/65"
                        : status === "setup"
                          ? "border-[#f4bd58]/35 hover:border-[#f4bd58]/65"
                          : "border-[#252d3d] hover:border-[#00e599]/45";

                    return (
                      <article
                        key={project.id}
                        data-testid={`project-card-${project.slug}`}
                        className={`relative flex min-w-0 flex-col justify-between rounded-lg border bg-[#191e2b] p-4 transition-colors hover:bg-[#202636] ${cardBorder}`}
                      >
                        <div>
                          <div className="flex items-start justify-between gap-2">
                            <Link
                              href={`/projects/${project.slug}/settings`}
                              className="group flex min-w-0 items-center gap-2.5"
                            >
                              <div
                                className={cn(
                                  "flex size-[34px] shrink-0 items-center justify-center rounded-full border font-mono text-[0.6875rem] font-semibold",
                                  status === "inactive"
                                    ? "border-[#f87171]/35 bg-[#2b1018] text-[#fca5a5]"
                                    : status === "setup"
                                      ? "border-[#f4bd58]/35 bg-[#382d20] text-[#f4bd58]"
                                      : "border-[#103c32] bg-[#103c32] text-[#00e599]",
                                )}
                              >
                                {getProjectInitials(project.name)}
                              </div>
                              <div className="min-w-0">
                                <h3 className="truncate text-sm font-semibold text-[#e1e6f0] group-hover:text-[#00e599]">
                                  {project.name}
                                </h3>
                                <p className="truncate font-mono text-[0.6875rem] text-[#36d5df]">
                                  /projects/{project.slug} · Updated{" "}
                                  {formatRelativeTime(project.updated_at)}
                                </p>
                              </div>
                            </Link>

                            <div
                              className="relative shrink-0"
                              data-project-card-menu
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setOpenMenuId((prev) =>
                                    prev === project.id ? null : project.id,
                                  )
                                }
                                aria-label={`Actions for ${project.name}`}
                                aria-expanded={openMenuId === project.id}
                                aria-haspopup="menu"
                                data-testid={`project-card-menu-${project.slug}`}
                                className="flex size-7 items-center justify-center rounded-md border border-transparent bg-transparent text-[#929bad] transition-colors hover:border-[#292e3d] hover:bg-[#111522] hover:text-white"
                              >
                                <MoreVertical
                                  className="size-[13px]"
                                  aria-hidden="true"
                                />
                              </button>

                              {openMenuId === project.id && (
                                <div
                                  role="menu"
                                  className="absolute right-0 top-[calc(100%+4px)] z-20 w-[200px] rounded-lg border border-[#292e3d] bg-[#1d2230] p-1 shadow-xl"
                                >
                                  <Link
                                    href={`/projects/${project.slug}/settings`}
                                    role="menuitem"
                                    onClick={() => setOpenMenuId(null)}
                                    className="flex items-center gap-2 rounded-md px-2 py-2 text-xs text-[#e2e8f0] hover:bg-white/[0.06]"
                                  >
                                    <Settings
                                      className="size-[13px] text-[#00e599]"
                                      aria-hidden="true"
                                    />
                                    <span>Open Settings &amp; Repos</span>
                                  </Link>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => handleCopySlug(project.slug)}
                                    className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs text-[#e2e8f0] hover:bg-white/[0.06]"
                                  >
                                    <Copy
                                      className="size-[13px] text-[#929bad]"
                                      aria-hidden="true"
                                    />
                                    <span>Copy Project Slug</span>
                                  </button>
                                  {(() => {
                                    const archiveDisabled =
                                      !isTenantAdmin || !project.is_active;
                                    const archiveTitle = !isTenantAdmin
                                      ? "Only Tenant Administrators can archive projects"
                                      : !project.is_active
                                        ? "Project is already archived"
                                        : "Archive this project";
                                    return (
                                      <button
                                        type="button"
                                        role="menuitem"
                                        disabled={archiveDisabled}
                                        aria-disabled={archiveDisabled || undefined}
                                        title={archiveTitle}
                                        data-testid={`archive-project-action-${project.slug}`}
                                        onClick={() => {
                                          if (archiveDisabled) return;
                                          setOpenMenuId(null);
                                          setArchiveTarget(project);
                                        }}
                                        className={cn(
                                          "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs transition-colors",
                                          archiveDisabled
                                            ? "cursor-not-allowed text-[#69778f] opacity-55"
                                            : "cursor-pointer text-[#fca5a5] hover:bg-[#f87171]/15",
                                        )}
                                      >
                                        <Trash2
                                          className="size-[13px]"
                                          aria-hidden="true"
                                        />
                                        <span>
                                          {project.is_active
                                            ? "Archive Project"
                                            : "Archived"}
                                        </span>
                                      </button>
                                    );
                                  })()}
                                </div>
                              )}
                            </div>
                          </div>

                          <p className="mt-2.5 line-clamp-2 min-h-[36px] text-xs leading-[1.125rem] text-[#a0aabc]">
                            {summaryCopy}
                          </p>
                        </div>

                        <div className="mt-3.5 flex items-center justify-between gap-2">
                          <Link
                            href={`/projects/${project.slug}/settings?tab=repositories`}
                            title={`${repoCount} ${repoCount === 1 ? "repository" : "repositories"} · ${signalShort}`}
                            className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-[#252d3d] bg-[#0e121e] px-2.5 py-1 font-mono text-[0.6875rem] text-[#cbd5e1] transition-colors hover:border-[#00e599]/45 hover:text-white"
                          >
                            <span
                              className={cn(
                                "size-[5px] shrink-0 rounded-full",
                                repoCount > 0 ? "bg-[#00e599]" : "bg-[#39d5e0]",
                              )}
                              aria-hidden="true"
                            />
                            <span className="truncate">
                              {repoCount === 0
                                ? "0 repos"
                                : `${repoCount} ${repoCount === 1 ? "repo" : "repos"}`}{" "}
                              · {signalPill}
                            </span>
                          </Link>

                          {status === "active" ? (
                            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#103c32] bg-[#103c32] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#00e599]">
                              <span
                                className="size-[5px] rounded-full bg-[#00e599]"
                                aria-hidden="true"
                              />
                              <span>Active</span>
                            </span>
                          ) : status === "setup" ? (
                            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#f4bd58]/40 bg-[#382d20] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#f4bd58]">
                              <span
                                className="size-[5px] rounded-full bg-[#f4bd58]"
                                aria-hidden="true"
                              />
                              <span>Setup required</span>
                            </span>
                          ) : (
                            <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#f87171]/40 bg-[#2b1018] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#fca5a5]">
                              <span
                                className="size-[5px] rounded-full bg-[#f87171]"
                                aria-hidden="true"
                              />
                              <span>Inactive</span>
                            </span>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>

                {/* Pagination Footer */}
                <div className="flex min-h-[50px] w-full shrink-0 flex-wrap items-center justify-between gap-2 rounded-b-xl border-t border-[#292e3d] bg-[#0e121e] px-5 py-3 text-[0.6875rem] font-normal leading-normal text-[#929bad]">
                  <span>
                    Showing {(safePage - 1) * PAGE_SIZE + 1}-
                    {Math.min(safePage * PAGE_SIZE, filteredProjects.length)} of{" "}
                    {filteredProjects.length} workspace projects
                  </span>

                  <div className="flex items-center gap-1 font-mono text-[0.6875rem] leading-normal">
                    <button
                      type="button"
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      disabled={safePage <= 1}
                      className={cn(
                        "flex h-6 items-center justify-center rounded-md border px-2 font-medium transition-colors",
                        safePage <= 1
                          ? "cursor-not-allowed border-[#252d3d]/60 bg-[#111522] text-[#475569]"
                          : "cursor-pointer border-[#292e3d] bg-[#191e2b] text-[#cbd5e1] hover:bg-[#202636] hover:text-white",
                      )}
                    >
                      Prev
                    </button>
                    {Array.from({ length: totalPages }, (_, i) => i + 1).map(
                      (p) => {
                        const isCurrent = p === safePage;
                        return (
                          <button
                            key={p}
                            type="button"
                            onClick={() => setPage(p)}
                            className={cn(
                              "flex h-6 min-w-6 cursor-pointer items-center justify-center rounded-md border px-2 font-bold transition-colors",
                              isCurrent
                                ? "border-[#00e599]/40 bg-[#103c32] text-[#00e599]"
                                : "border-[#252d3d]/60 bg-[#111522] text-[#929bad] hover:bg-[#202636] hover:text-white",
                            )}
                          >
                            {p}
                          </button>
                        );
                      },
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        setPage((p) => Math.min(totalPages, p + 1))
                      }
                      disabled={safePage >= totalPages}
                      className={cn(
                        "flex h-6 items-center justify-center rounded-md border px-2 font-medium transition-colors",
                        safePage >= totalPages
                          ? "cursor-not-allowed border-[#252d3d]/60 bg-[#111522] text-[#475569]"
                          : "cursor-pointer border-[#292e3d] bg-[#191e2b] text-[#cbd5e1] hover:bg-[#202636] hover:text-white",
                      )}
                    >
                      Next
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </>
      )}

      <div aria-live="polite" className="min-h-[1px]">
        {copiedNotice && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-[10px] border border-[#00e599]/35 bg-[#0e1a24] px-[14px] py-[10px] text-[0.75rem] text-[#e2e8f0]"
          >
            <CheckCircle2
              className="size-[15px] shrink-0 text-[#00e599]"
              aria-hidden="true"
            />
            <span>{copiedNotice}</span>
          </div>
        )}
      </div>

      <CreateProjectModal
        open={createOpen}
        onClose={() => {
          setCreateOpen(false);
          setCreateInitialName("");
        }}
        existingProjects={projects}
        initialName={createInitialName}
      />

      <ArchiveProjectModal
        open={Boolean(archiveTarget)}
        onClose={() => setArchiveTarget(null)}
        project={archiveTarget}
        onArchived={(archived) => {
          setCopiedNotice(`Archived project "${archived.name}".`);
        }}
      />
    </div>
  );
}
