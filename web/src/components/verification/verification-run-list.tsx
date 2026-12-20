"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId, useMemo, useState } from "react";
import {
  ArrowRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Search,
  ShieldAlert,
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
import { useVerificationRunsQuery } from "@/hooks/use-verification";
import {
  formatRelativeIndexedAt,
  formatShortSha,
} from "@/lib/scip-index-api";
import {
  VERIFICATION_DEFAULT_LIMIT,
  VERIFICATION_PAGE_SIZE_OPTIONS,
  computeVerificationRunsSummary,
  formatVerificationDuration,
  isVerificationForbiddenError,
  normalizeVerificationVerdict,
} from "@/lib/verification-api";
import { cn } from "@/lib/utils";
import type { VerificationVerdict } from "@/types/verification";
import { VerificationVerdictBadge } from "./verification-verdict-badge";

type VerdictFilter = "" | VerificationVerdict;

function parsePage(raw: string | null): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function parsePageSize(raw: string | null): number {
  const n = Number(raw);
  return VERIFICATION_PAGE_SIZE_OPTIONS.includes(
    n as (typeof VERIFICATION_PAGE_SIZE_OPTIONS)[number],
  )
    ? n
    : VERIFICATION_DEFAULT_LIMIT;
}

function isVerdictFilter(raw: string): raw is VerificationVerdict {
  return (
    raw === "UNVERIFIED" ||
    raw === "VERIFIED_AGAINST_DEFINED_CHECKS" ||
    raw === "VERIFICATION_FAILED"
  );
}

/** Engineering workspace for browsing verification runs & launching §9.5 Evidence Matrix views. */
export function VerificationRunList() {
  const tableCaptionId = useId();
  const searchInputId = useId();
  const pageSizeId = useId();

  const router = useRouter();
  const searchParams = useSearchParams();
  const { can } = usePermissions();
  const canView = can("VIEW_VERIFICATION_EVIDENCE");

  const projectsQuery = useProjectsQuery(canView);

  const rawVerdict = searchParams.get("verdict") ?? "";
  const urlProjectId = searchParams.get("project") ?? "";
  const urlVerdict: VerdictFilter = isVerdictFilter(rawVerdict) ? rawVerdict : "";
  const urlPage = parsePage(searchParams.get("page"));
  const urlPageSize = parsePageSize(searchParams.get("limit"));

  const [selectedProjectId, setSelectedProjectId] = useState(urlProjectId);
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>(urlVerdict);
  const [searchTerm, setSearchTerm] = useState("");
  const [page, setPage] = useState(urlPage);
  const [pageSize, setPageSize] = useState(urlPageSize);

  // Sync local filter/pagination state when navigating via browser Back/Forward
  useEffect(() => {
    setSelectedProjectId(urlProjectId);
    setVerdictFilter(urlVerdict);
    setPage(urlPage);
    setPageSize(urlPageSize);
  }, [urlProjectId, urlVerdict, urlPage, urlPageSize]);

  const syncUrlParams = (next: {
    projectId: string;
    verdict: VerdictFilter;
    page: number;
    pageSize: number;
  }) => {
    const qs = new URLSearchParams();
    if (next.projectId) qs.set("project", next.projectId);
    if (next.verdict) qs.set("verdict", next.verdict);
    if (next.page > 0) qs.set("page", String(next.page));
    if (next.pageSize !== VERIFICATION_DEFAULT_LIMIT) {
      qs.set("limit", String(next.pageSize));
    }
    const queryStr = qs.toString();
    router.replace(queryStr ? `/verification?${queryStr}` : "/verification", {
      scroll: false,
    });
  };

  const runsQuery = useVerificationRunsQuery(
    {
      project_id: selectedProjectId || undefined,
      verdict: verdictFilter || undefined,
      limit: pageSize,
      offset: page * pageSize,
    },
    canView,
  );

  const isForbidden =
    !canView ||
    (runsQuery.isError && isVerificationForbiddenError(runsQuery.error));

  const projectMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const proj of projectsQuery.data ?? []) {
      map.set(proj.id, proj.name);
    }
    return map;
  }, [projectsQuery.data]);

  const projectOptions: FilterDropdownOption<string>[] = useMemo(() => {
    const base: FilterDropdownOption<string>[] = [
      { value: "", label: "All Projects", triggerText: "All Projects" },
    ];
    for (const proj of projectsQuery.data ?? []) {
      base.push({ value: proj.id, label: proj.name, triggerText: proj.name });
    }
    return base;
  }, [projectsQuery.data]);

  const selectedProjectLabel = selectedProjectId
    ? projectMap.get(selectedProjectId) ?? `Project ${selectedProjectId.slice(0, 8)}`
    : "All Projects";

  const runs = useMemo(
    () => runsQuery.data?.items ?? [],
    [runsQuery.data?.items],
  );
  const totalCount = runsQuery.data?.total ?? 0;

  const visibleRuns = useMemo(() => {
    const needle = searchTerm.trim().toLowerCase();
    if (!needle) return runs;
    return runs.filter((run) => {
      const haystack = [
        run.id,
        run.commit_sha ?? "",
        run.kind,
        run.failure_code ?? "",
        run.sandbox_runtime ?? "",
        run.project_id ? projectMap.get(run.project_id) ?? "" : "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [runs, searchTerm, projectMap]);

  const summary = useMemo(
    () => computeVerificationRunsSummary(runs, totalCount),
    [runs, totalCount],
  );

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const currentOffset = page * pageSize;
  const rangeStart = totalCount === 0 ? 0 : currentOffset + 1;
  const rangeEnd = Math.min(totalCount, currentOffset + runs.length);

  const hasActiveFilters = Boolean(
    selectedProjectId || verdictFilter || searchTerm.trim(),
  );

  return (
    <div
      data-testid="verification-runs-workspace"
      className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8"
    >
      <GovernancePageHeader
        breadcrumbs={[
          { label: "Engineering" },
          { label: "Verification Evidence" },
        ]}
        title="Verification Evidence"
        help={{
          summary:
            "Inspect ephemeral sandbox verification runs, canonical verdicts, Stage-0 static gates, Tiers 1–3 tests, and Tier-4 AST mutation scores.",
          points: [
            {
              label: "Canonical Verdicts",
              detail:
                "VERIFIED_AGAINST_DEFINED_CHECKS means all Stage-0, Tiers 1–3, and mutation baseline gates passed. VERIFICATION_FAILED identifies the exact failing stage.",
            },
            {
              label: "Evidence Matrix",
              detail:
                "Click any run or Evidence Matrix → to inspect Stage-0 SAST/Mypy/CVE cards, flaky quarantined tests, mutation gauge vs baseline, and surviving mutants.",
            },
            {
              label: "RBAC & ABAC",
              detail:
                "Accessible to QA Engineer, Solution Architect, Developer, and Tenant Admin scoped to assigned workspace projects.",
            },
          ],
        }}
        action={
          !isForbidden ? (
            <button
              type="button"
              onClick={() => void runsQuery.refetch()}
              disabled={runsQuery.isFetching}
              data-testid="verification-refresh-button"
              className="inline-flex h-[36px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:bg-[#242b3d] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:opacity-50"
            >
              <RefreshCw
                className={cn("size-3.5", runsQuery.isFetching && "animate-spin")}
                aria-hidden="true"
              />
              <span>Refresh Runs</span>
            </button>
          ) : undefined
        }
      />

      {isForbidden ? (
        <section
          role="alert"
          data-testid="verification-rbac-restricted"
          className="flex flex-col items-center rounded-xl border border-[#f87171]/40 px-8 py-12 text-center"
          style={{
            background: "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
          }}
        >
          <span className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/45 bg-[#f87171]/15 px-2.5 py-1 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#f87171]">
            <ShieldAlert className="size-3.5" aria-hidden="true" />
            <span>Permission Required · VIEW_VERIFICATION_EVIDENCE</span>
          </span>
          <h2 className="mt-3 text-[1.0625rem] font-semibold text-[#e2e8f0]">
            Verification Evidence Access Restricted
          </h2>
          <p className="mt-1.5 max-w-[580px] text-xs leading-5 text-[#cbd5e1]">
            Inspecting sandbox verification runs and Architecture §9.5 evidence
            matrices requires QA Engineer, Solution Architect, Developer, or
            Tenant Admin permissions.
          </p>
          <Link
            href="/"
            className="mt-5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
          >
            Back to Overview →
          </Link>
        </section>
      ) : (
        <>
          {/* 4-Card KPI Strip */}
          <section
            aria-label="Verification run summary metrics"
            data-testid="verification-kpi-strip"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
          >
            <GovernanceKpiCard
              tone="slate"
              label="TOTAL RUNS"
              badge="SANDBOX"
              valueTestId="verification-kpi-total"
              value={runsQuery.data ? summary.totalMatching : "—"}
              unit={summary.totalMatching === 1 ? "run" : "runs"}
            />

            <GovernanceKpiCard
              tone="mint"
              label="VERIFIED"
              badge="PASSED"
              valueTestId="verification-kpi-verified"
              value={runsQuery.data ? summary.verifiedInView : "—"}
              unit="in view"
            />

            <GovernanceKpiCard
              tone={
                runsQuery.data && summary.failedInView > 0 ? "red" : "slate"
              }
              label="FAILED"
              badge={
                runsQuery.data && summary.failedInView > 0
                  ? "ACTION REQ"
                  : "CLEAR"
              }
              valueTestId="verification-kpi-failed"
              value={runsQuery.data ? summary.failedInView : "—"}
              unit="in view"
              valueColor={
                runsQuery.data && summary.failedInView > 0
                  ? "#f87171"
                  : "#e2e8f0"
              }
            />

            <GovernanceKpiCard
              tone={
                runsQuery.data && summary.unverifiedInView > 0
                  ? "amber"
                  : "slate"
              }
              label="UNVERIFIED"
              badge="PENDING"
              valueTestId="verification-kpi-unverified"
              value={runsQuery.data ? summary.unverifiedInView : "—"}
              unit="in view"
            />
          </section>

          {/* Filter Toolbar */}
          <section
            aria-label="Verification run filters"
            data-testid="verification-filter-bar"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#292e3d] bg-[#111522] p-4"
          >
            <div className="flex min-w-[230px] flex-1 items-center gap-2 rounded-lg border border-[#292e3d] bg-[#0c111b] px-3 py-1.5 focus-within:border-[#00e599]/60">
              <Search
                className="size-3.5 shrink-0 text-[#69778f]"
                aria-hidden="true"
              />
              <label htmlFor={searchInputId} className="sr-only">
                Search verification runs by run ID, commit SHA, or failure code
              </label>
              <input
                id={searchInputId}
                type="search"
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                placeholder="Filter by run ID, commit SHA, kind, or failure code..."
                data-testid="verification-filter-search"
                className="min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-xs text-[#e2e8f0] placeholder:font-sans placeholder:text-[#69778f] focus:outline-none focus:ring-0"
                style={{ border: "none", outline: "none", boxShadow: "none" }}
              />
              {searchTerm.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSearchTerm("")}
                  aria-label="Clear verification search"
                  className="rounded p-0.5 text-[#9aa8bf] hover:text-white"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <FilterDropdown
                value={selectedProjectId}
                onChange={(nextProj) => {
                  setSelectedProjectId(nextProj);
                  setPage(0);
                  syncUrlParams({
                    projectId: nextProj,
                    verdict: verdictFilter,
                    page: 0,
                    pageSize,
                  });
                }}
                options={projectOptions}
                headerLabel="Filter by Project"
                triggerLabel={`Project: ${selectedProjectLabel}`}
                ariaLabel="Filter verification runs by project"
                testId="verification-filter-project"
                triggerTestId="verification-filter-project-trigger"
                isActive={Boolean(selectedProjectId)}
                align="right"
              />

              <div
                role="group"
                aria-label="Filter by canonical verdict"
                className="flex flex-wrap items-center gap-1 rounded-lg border border-[#292e3d] bg-[#0c111b] p-1"
              >
                {(
                  [
                    { value: "", label: "All", testId: "verification-verdict-all" },
                    {
                      value: "VERIFIED_AGAINST_DEFINED_CHECKS",
                      label: "VERIFIED",
                      testId: "verification-verdict-verified",
                    },
                    {
                      value: "VERIFICATION_FAILED",
                      label: "FAILED",
                      testId: "verification-verdict-failed",
                    },
                    {
                      value: "UNVERIFIED",
                      label: "UNVERIFIED",
                      testId: "verification-verdict-unverified",
                    },
                  ] as const
                ).map((option) => {
                  const active = verdictFilter === option.value;
                  return (
                    <button
                      key={option.label}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setVerdictFilter(option.value);
                        setPage(0);
                        syncUrlParams({
                          projectId: selectedProjectId,
                          verdict: option.value,
                          page: 0,
                          pageSize,
                        });
                      }}
                      data-testid={option.testId}
                      className={cn(
                        "rounded-md px-2.5 py-1 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] transition-colors",
                        active && option.value === "VERIFICATION_FAILED"
                          ? "bg-[#f87171]/20 text-[#f87171]"
                          : active && option.value === "UNVERIFIED"
                            ? "bg-[#382d20] text-[#f4bd58]"
                            : active
                              ? "bg-[#103c32] text-[#00e599]"
                              : "text-[#9aa8bf] hover:text-white",
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>

              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedProjectId("");
                    setVerdictFilter("");
                    setSearchTerm("");
                    setPage(0);
                    syncUrlParams({
                      projectId: "",
                      verdict: "",
                      page: 0,
                      pageSize,
                    });
                  }}
                  data-testid="verification-clear-filters"
                  className="inline-flex h-[34px] items-center gap-1 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3 text-xs font-semibold text-[#cbd5e1] hover:text-white"
                >
                  <X className="size-3.5" aria-hidden="true" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          </section>

          {/* Table States */}
          {runsQuery.isPending && !runsQuery.data ? (
            <div
              data-testid="verification-loading-skeleton"
              aria-busy="true"
              className="space-y-3"
            >
              <div className="h-12 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
              <div className="h-64 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
            </div>
          ) : runsQuery.isError ? (
            <div
              role="alert"
              data-testid="verification-error-alert"
              className="rounded-xl border border-[#f87171]/40 bg-[#111522] p-5"
            >
              <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">
                Failed to load verification runs
              </h2>
              <p className="mt-1 text-xs text-[#cbd5e1]">
                {runsQuery.error instanceof Error
                  ? runsQuery.error.message
                  : "Unexpected error querying /api/v1/verification/runs."}
              </p>
              <button
                type="button"
                onClick={() => void runsQuery.refetch()}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>Retry</span>
              </button>
            </div>
          ) : visibleRuns.length === 0 ? (
            <section
              data-testid="verification-empty-state"
              className="flex flex-col items-center rounded-xl border border-[#292e3d] bg-[#111522] px-8 py-12 text-center"
            >
              <span className="rounded border border-[#293651] bg-[#182033] px-2.5 py-1 font-mono text-[0.6875rem] font-semibold uppercase text-[#9aa8bf]">
                No Verification Runs
              </span>
              <h2 className="mt-3 text-base font-semibold text-[#e0e4ef]">
                {hasActiveFilters
                  ? "No verification runs match the active filters"
                  : "No sandbox verification runs recorded yet"}
              </h2>
              <p className="mt-1.5 max-w-[520px] text-xs leading-5 text-[#8998b0]">
                Trigger verification from AI Refactoring proposals or CI
                pipelines to inspect Stage-0 gates, Tiers 1–3 tests, and Tier-4
                mutation evidence matrices.
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2.5">
                <Link
                  href="/refactoring-verification?view=proposals"
                  className="rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
                >
                  Open AI Refactoring →
                </Link>
              </div>
            </section>
          ) : (
            <section className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
              <div
                tabIndex={0}
                role="region"
                aria-labelledby={tableCaptionId}
                className="max-h-[620px] overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <table
                  data-testid="verification-runs-table"
                  className="w-full min-w-[900px] border-separate border-spacing-0 text-left"
                >
                  <caption id={tableCaptionId} className="sr-only">
                    Sandbox verification runs and canonical verdicts
                  </caption>
                  <thead className="sticky top-0 z-10 bg-[#151a28]">
                    <tr className="border-b border-[#292e3d] font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#8998b0]">
                      <th scope="col" className="border-b border-[#292e3d] px-4 py-3">
                        Verdict
                      </th>
                      <th scope="col" className="border-b border-[#292e3d] px-4 py-3">
                        Run &amp; Pipeline
                      </th>
                      <th scope="col" className="border-b border-[#292e3d] px-4 py-3">
                        Commit SHA
                      </th>
                      <th scope="col" className="border-b border-[#292e3d] px-4 py-3">
                        Project / Sandbox
                      </th>
                      <th scope="col" className="border-b border-[#292e3d] px-4 py-3">
                        Duration &amp; Executed
                      </th>
                      <th
                        scope="col"
                        className="border-b border-[#292e3d] px-4 py-3 text-right"
                      >
                        Evidence
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRuns.map((run) => {
                      const verdict = normalizeVerificationVerdict(
                        run.verdict || run.status,
                      );
                      const isFailed = verdict === "VERIFICATION_FAILED";
                      const projLabel = run.project_id
                        ? projectMap.get(run.project_id) ??
                          `Project ${run.project_id.slice(0, 8)}`
                        : `Repo ${run.repository_id.slice(0, 8)}`;

                      return (
                        <tr
                          key={run.id}
                          data-testid={`verification-run-row-${run.id}`}
                          onClick={() =>
                            router.push(`/verification/${encodeURIComponent(run.id)}`)
                          }
                          className={cn(
                            "cursor-pointer transition-colors",
                            isFailed
                              ? "bg-[#f87171]/[0.04] hover:bg-[#f87171]/[0.09]"
                              : "hover:bg-[#191e2b]",
                          )}
                        >
                          <td className="border-b border-[#1e293b] px-4 py-3.5 align-top whitespace-nowrap">
                            <VerificationVerdictBadge
                              verdict={verdict}
                              testId={`verification-row-verdict-${run.id}`}
                            />
                            {run.failure_code && (
                              <p className="mt-1 font-mono text-[0.6875rem] text-[#f87171]">
                                {run.failure_code}
                              </p>
                            )}
                          </td>

                          <td className="border-b border-[#1e293b] px-4 py-3.5 align-top">
                            <p className="font-mono text-xs font-semibold text-[#e2e8f0]">
                              {run.kind} · #{run.run_index}
                            </p>
                            <p className="mt-0.5 font-mono text-[0.6875rem] text-[#8998b0]">
                              run:{run.id.slice(0, 8)}
                            </p>
                          </td>

                          <td className="border-b border-[#1e293b] px-4 py-3.5 align-top whitespace-nowrap">
                            <code className="rounded border border-[#292e3d] bg-[#0c111b] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-[#36d5df]">
                              {formatShortSha(run.commit_sha)}
                            </code>
                          </td>

                          <td className="border-b border-[#1e293b] px-4 py-3.5 align-top">
                            <p className="text-xs font-medium text-[#e2e8f0]">
                              {projLabel}
                            </p>
                            <p className="mt-0.5 font-mono text-[0.6875rem] text-[#8998b0]">
                              {run.sandbox_runtime ?? "runsc"} · exit{" "}
                              {run.exit_code ?? "—"}
                            </p>
                          </td>

                          <td className="border-b border-[#1e293b] px-4 py-3.5 align-top whitespace-nowrap">
                            <p className="font-mono text-xs text-[#e2e8f0]">
                              {formatVerificationDuration(run.duration_ms)}
                            </p>
                            <p className="mt-0.5 font-mono text-[0.6875rem] text-[#8998b0]">
                              {formatRelativeIndexedAt(
                                run.completed_at ?? run.created_at,
                              )}
                            </p>
                          </td>

                          <td className="border-b border-[#1e293b] px-4 py-3.5 text-right align-top whitespace-nowrap">
                            <Link
                              href={`/verification/${encodeURIComponent(run.id)}`}
                              onClick={(event) => event.stopPropagation()}
                              data-testid={`verification-open-matrix-${run.id}`}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3 py-1.5 text-[0.6875rem] font-semibold text-[#00e599] transition-colors hover:border-[#00e599]/50 hover:bg-[#103c32]/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                            >
                              <span>Evidence Matrix</span>
                              <ArrowRight
                                className="size-3.5"
                                aria-hidden="true"
                              />
                            </Link>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Pagination Footer */}
              <div
                data-testid="verification-pagination"
                className="flex flex-wrap items-center justify-between gap-3 border-t border-[#292e3d] bg-[#151a28] px-4 py-3"
              >
                <p className="font-mono text-[0.6875rem] text-[#9aa8bf]">
                  {searchTerm.trim()
                    ? `Showing ${visibleRuns.length} matching of ${runs.length} runs on page (${totalCount} total)`
                    : `Showing ${rangeStart}–${rangeEnd} of ${totalCount} ${totalCount === 1 ? "run" : "runs"}`}
                </p>

                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor={pageSizeId}
                      className="font-mono text-[0.6875rem] uppercase tracking-[0.06em] text-[#8998b0]"
                    >
                      Rows
                    </label>
                    <div className="relative">
                      <select
                        id={pageSizeId}
                        value={pageSize}
                        onChange={(event) => {
                          const nextSize = Number(event.target.value);
                          setPageSize(nextSize);
                          setPage(0);
                          syncUrlParams({
                            projectId: selectedProjectId,
                            verdict: verdictFilter,
                            page: 0,
                            pageSize: nextSize,
                          });
                        }}
                        data-testid="verification-page-size"
                        style={{ backgroundImage: "none" }}
                        className="h-[32px] min-w-[68px] cursor-pointer appearance-none rounded-md border border-[#292e3d] bg-[#0c111b] py-0 pl-3 pr-8 font-mono text-xs text-[#e2e8f0] [color-scheme:dark] focus:border-[#00e599] focus:outline-none focus:ring-1 focus:ring-[#00e599]"
                      >
                        {VERIFICATION_PAGE_SIZE_OPTIONS.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                      <ChevronDown
                        className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-[#9aa8bf]"
                        aria-hidden="true"
                      />
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        const prev = Math.max(0, page - 1);
                        setPage(prev);
                        syncUrlParams({
                          projectId: selectedProjectId,
                          verdict: verdictFilter,
                          page: prev,
                          pageSize,
                        });
                      }}
                      disabled={page <= 0}
                      data-testid="verification-page-prev"
                      className="inline-flex h-[30px] items-center gap-1 rounded-md border border-[#292e3d] bg-[#1d2230] px-2.5 text-xs font-medium text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <ChevronLeft className="size-3.5" aria-hidden="true" />
                      <span>Prev</span>
                    </button>

                    <span className="px-2 font-mono text-[0.6875rem] text-[#cbd5e1]">
                      Page {page + 1} of {totalPages}
                    </span>

                    <button
                      type="button"
                      onClick={() => {
                        const next = page + 1 < totalPages ? page + 1 : page;
                        setPage(next);
                        syncUrlParams({
                          projectId: selectedProjectId,
                          verdict: verdictFilter,
                          page: next,
                          pageSize,
                        });
                      }}
                      disabled={page + 1 >= totalPages}
                      data-testid="verification-page-next"
                      className="inline-flex h-[30px] items-center gap-1 rounded-md border border-[#292e3d] bg-[#1d2230] px-2.5 text-xs font-medium text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <span>Next</span>
                      <ChevronRight className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
