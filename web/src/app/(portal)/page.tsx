/* eslint-disable @next/next/no-img-element */
"use client";

import { useState } from "react";
import Link from "next/link";
import { useAuth } from "@/providers/auth-provider";
import { usePermissions } from "@/hooks/use-permissions";
import { useProjectsQuery } from "@/hooks/use-projects";
import { CreateProjectModal } from "@/components/projects/create-project-modal";
import { useDashboardStates } from "@/hooks/use-dashboard-state";
import { useDashboardStream } from "@/hooks/use-dashboard-stream";
import { cn } from "@/lib/utils";
import { getEarliestStreamId, parseStreamId } from "@/lib/stream-seq";

function getEarliestStreamSeq(
  sequences: Array<string | undefined>,
): string | undefined {
  const validSequences = sequences.filter((seq): seq is string => {
    if (!seq) return false;
    try {
      parseStreamId(seq);
      return true;
    } catch {
      return false;
    }
  });

  if (validSequences.length === 0) return undefined;

  try {
    return getEarliestStreamId(validSequences) ?? undefined;
  } catch {
    return undefined;
  }
}

function getValidTimestamp(value: string): number {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function formatRiskDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown date" : date.toLocaleString();
}

function formatMetric(value: number | null | undefined, suffix: string) {
  return value == null ? "—" : `${Number(value.toFixed(2))}${suffix}`;
}

function MetricCard({
  label,
  value,
  note,
  icon,
  accent = "mint",
}: {
  label: string;
  value: string | number;
  note: string;
  icon: string;
  accent?: "mint" | "cyan" | "amber";
}) {
  const accentStyles = {
    mint: {
      card: "bg-[linear-gradient(135deg,#182A27_0%,#171E26_58%)]",
      icon: "border text-[#34D399]",
      value: "text-[#34D399]",
    },
    cyan: {
      card: "bg-[linear-gradient(135deg,#192A33_0%,#171E26_58%)]",
      icon: "border  text-[#38BDF8]",
      value: "text-[#7DD3FC]",
    },
    amber: {
      card: "bg-[linear-gradient(135deg,#30291F_0%,#171E26_58%)]",
      icon: "border text-[#FBBF24]",
      value: "text-[#FBBF24]",
    },
  };

  return (
    <article
      className={cn(
        "group relative overflow-hidden rounded-xl border p-5 transition-colors hover:brightness-95",
        accentStyles[accent].card,
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <p className="text-xs font-medium uppercase tracking-[0.12em] text-[#B2B7BD]">
          {label}
        </p>
        <span
          className={cn(
            "flex size-9 items-center justify-center rounded-lg",
            accentStyles[accent].icon,
          )}
        >
          <img
            src={icon}
            alt=""
            aria-hidden="true"
            className="size-[17px] opacity-100"
          />
        </span>
      </div>
      <p
        className={cn(
          "mt-5 font-mono text-[2rem] font-semibold leading-none tracking-tight",
          accentStyles[accent].value,
        )}
      >
        {value}
      </p>
      {note && <p className="mt-2 text-xs text-[#8B949E]">{note}</p>}
    </article>
  );
}

function SectionHeading({
  eyebrow,
  title,
  description,
  action,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div>
        {eyebrow && (
          <p className="mb-1 font-mono text-[0.6875rem] uppercase tracking-[0.16em] text-[#10B981]">
            {eyebrow}
          </p>
        )}
        <h2 className="text-base font-semibold tracking-[-0.02em] text-[#E6EDF3]">
          {title}
        </h2>
        {description && (
          <p className="mt-1 text-xs text-[#8B949E]">{description}</p>
        )}
      </div>
      {action}
    </div>
  );
}

export default function OverviewPage() {
  const { isAuthenticated, tenantName } = useAuth();
  const { can } = usePermissions();
  const isTenantAdmin = can("MANAGE_WEBHOOK_INTEGRATIONS");

  const {
    data: projects,
    isLoading,
    isFetching,
    isError,
    error,
    refetch,
  } = useProjectsQuery(isAuthenticated);

  const projectList = projects ?? [];
  const dashboardQueries = useDashboardStates(
    projectList.map((project) => project.id),
    isAuthenticated && projectList.length > 0,
  );

  const dashboardSnapshotsReady =
    projectList.length > 0 &&
    dashboardQueries.every((query) => query.data !== undefined);

  const initialLastSeq = dashboardSnapshotsReady
    ? getEarliestStreamSeq(
        dashboardQueries.map((query) => query.data?.last_seq),
      )
    : undefined;

  const stream = useDashboardStream({
    projectIds: projectList.map((project) => project.id),
    enabled: isAuthenticated && dashboardSnapshotsReady,
    initialLastSeq,
  });
  // The hook owns the live connection; reading the value is not required here.
  void stream;

  const [errorTooltipOpen, setErrorTooltipOpen] = useState(false);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);

  const errorDetailsText =
    error instanceof Error
      ? error.message
      : "The overview metrics could not be loaded. Retry the request. If the problem persists, contact your administrator.";

  if (isLoading) {
    return (
      <div
        data-testid="overview-loading-state"
        aria-label="Loading Overview Telemetry"
        aria-busy="true"
        className="mx-auto flex min-h-[calc(100vh-48px)] w-full max-w-[1600px] flex-col gap-7 p-5 md:p-8"
      >
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-2">
            <div className="h-3 w-28 animate-pulse rounded bg-[#26323D]" />
            <div className="h-7 w-64 max-w-full animate-pulse rounded bg-[#26323D]" />
            <div className="h-3 w-80 max-w-full animate-pulse rounded bg-[#1D2630]" />
          </div>
          <div className="hidden h-9 w-28 animate-pulse rounded-lg bg-[#1D2630] sm:block" />
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {[1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-36 animate-pulse rounded-xl border border-[#26323D] bg-[#171E26]"
            />
          ))}
        </div>
        <div className="h-72 animate-pulse rounded-xl border border-[#26323D] bg-[#171E26]" />
        <div className="h-56 animate-pulse rounded-xl border border-[#26323D] bg-[#171E26]" />
      </div>
    );
  }

  if (isError) {
    return (
      <div
        data-testid="overview-error-state"
        aria-label="Error State: Unable to load overview"
        className="flex min-h-[calc(100vh-48px)] items-center justify-center p-5"
      >
        <section className="w-full max-w-lg rounded-2xl border border-[#3A2A2D] bg-[#171E26] p-7 text-center shadow-[0_24px_70px_rgba(0,0,0,0.28)]">
          <div className="mx-auto flex size-12 items-center justify-center rounded-xl border border-[#5B3034] bg-[#351E22]">
            <img
              src="/icons/shell/a1d53.svg"
              alt=""
              aria-hidden="true"
              className="size-6"
            />
          </div>
          <h1 className="mt-5 text-lg font-semibold text-[#E6EDF3]">
            Unable to load overview
          </h1>
          <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-[#8B949E]">
            We couldn&apos;t load your project metrics. Please try again.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              data-testid="error-retry-button"
              onClick={() => void refetch()}
              disabled={isFetching}
              className="inline-flex h-10 items-center gap-2 rounded-lg bg-[#10B981] px-4 text-sm font-semibold text-[#071B15] transition hover:bg-[#34D399] disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E6EDF3] focus-visible:ring-offset-2 focus-visible:ring-offset-[#171E26]"
            >
              <img
                src="/icons/shell/91fa3.svg"
                alt=""
                aria-hidden="true"
                className={cn("size-4", isFetching && "animate-spin")}
              />
              {isFetching ? "Retrying..." : "Retry"}
            </button>
            <button
              type="button"
              data-testid="error-details-button"
              aria-controls="error-details-tooltip"
              aria-expanded={errorTooltipOpen}
              onClick={() => setErrorTooltipOpen((prev) => !prev)}
              className="h-10 rounded-lg border border-[#34414D] px-4 text-sm font-medium text-[#B1BAC4] transition hover:border-[#536170] hover:text-[#E6EDF3] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E6EDF3]"
            >
              Error details
            </button>
          </div>
          {errorTooltipOpen && (
            <p
              id="error-details-tooltip"
              role="status"
              className="mt-4 break-words rounded-lg border border-[#34414D] bg-[#182028] p-3 text-left text-xs leading-5 text-[#B1BAC4]"
            >
              {errorDetailsText}
            </p>
          )}
        </section>
      </div>
    );
  }

  if (projectList.length === 0) {
    return (
      <div
        data-testid="overview-empty-state"
        aria-label="Empty State: No projects created"
        className="flex min-h-[calc(100vh-48px)] items-center justify-center p-5"
      >
        <section className="w-full max-w-md text-center">
          <div className="mx-auto flex size-14 items-center justify-center rounded-2xl border border-[#285442] bg-[#13382E]">
            <img
              src="/icons/shell/16065.svg"
              alt=""
              aria-hidden="true"
              className="size-6"
            />
          </div>
          <p className="mt-6 font-mono text-[0.6875rem] uppercase tracking-[0.18em] text-[#10B981]">
            Workspace setup
          </p>
          <h1 className="mt-2 text-xl font-semibold tracking-tight text-[#E6EDF3]">
            No projects yet
          </h1>
          <p className="mx-auto mt-2 max-w-xs text-sm leading-6 text-[#8B949E]">
            Create a project or import an existing repository to start
            collecting engineering telemetry.
          </p>
          <button
            type="button"
            data-testid="create-project-button"
            disabled={!isTenantAdmin}
            aria-disabled={!isTenantAdmin}
            title={
              isTenantAdmin
                ? "Create a new engineering project"
                : "Only Tenant Administrators can create projects"
            }
            onClick={() => {
              if (isTenantAdmin) setIsCreateModalOpen(true);
            }}
            className={cn(
              "mt-6 inline-flex h-10 items-center justify-center rounded-lg px-5 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E6EDF3]",
              isTenantAdmin
                ? "bg-[#10B981] text-[#071B15] hover:bg-[#34D399]"
                : "cursor-not-allowed border border-[#34414D] bg-[#1D2630] text-[#6E7681]",
            )}
          >
            + Create Project
          </button>
          <div className="mt-4">
            <Link
              href="/integrations"
              className="text-xs font-medium text-[#8B949E] underline decoration-[#536170] underline-offset-4 transition hover:text-[#38BDF8]"
            >
              or import existing repositories
            </Link>
          </div>
          <CreateProjectModal
            open={isCreateModalOpen}
            onClose={() => setIsCreateModalOpen(false)}
            existingProjects={projectList}
          />
        </section>
      </div>
    );
  }

  const totalRepos = projectList.reduce(
    (sum, project) => sum + (project.repositories?.length ?? 0),
    0,
  );

  const activeRisks = dashboardQueries.flatMap((query, index) =>
    (query.data?.active_risks ?? []).map((risk) => ({
      ...risk,
      projectName: projectList[index].name,
    })),
  );

  const sortedActiveRisks = [...activeRisks].sort(
    (a, b) => getValidTimestamp(b.created_at) - getValidTimestamp(a.created_at),
  );

  const criticalRisks = activeRisks.filter(
    (risk) => risk.severity.toUpperCase() === "CRITICAL",
  ).length;

  return (
    <div className="min-h-[calc(100vh-48px)] w-full bg-[#0F1419]">
      <section
        data-testid="overview-default-state"
        aria-label="Workspace Canvas"
        className="mx-auto flex w-full max-w-[1600px] flex-col gap-8 p-5 md:p-8"
      >
        <header className="flex flex-col justify-between gap-5 border-b border-[#26323D] pb-6 lg:flex-row lg:items-end">
          <div>
            <h1 className="text-2xl font-semibold tracking-[-0.04em] text-[#E6EDF3] md:text-[1.875rem]">
              Engineering Overview
            </h1>
            <p className="mt-2 text-sm text-[#8B949E]">
              Live delivery health and engineering signals for{" "}
              <span className="font-medium text-[#E6EDF3]">
                {tenantName || "your organization"}
              </span>
              .
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/projects"
              className="inline-flex h-10 items-center rounded-lg border border-[#34414D] bg-[#171E26] px-4 text-sm font-medium text-[#B1BAC4] transition hover:border-[#536170] hover:bg-[#1D2630] hover:text-[#E6EDF3] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E6EDF3]"
            >
              View all projects
            </Link>
            <button
              type="button"
              data-testid="create-project-button"
              disabled={!isTenantAdmin}
              aria-disabled={!isTenantAdmin}
              title={
                isTenantAdmin
                  ? "Create a new engineering project"
                  : "Only Tenant Administrators can create projects"
              }
              onClick={() => {
                if (isTenantAdmin) setIsCreateModalOpen(true);
              }}
              className={cn(
                "inline-flex h-10 items-center rounded-lg px-4 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E6EDF3]",
                isTenantAdmin
                  ? "bg-[#10B981] text-[#071B15] hover:bg-[#34D399]"
                  : "cursor-not-allowed border border-[#34414D] bg-[#1D2630] text-[#6E7681]",
              )}
            >
              + Create project
            </button>
          </div>
        </header>

        <section
          aria-label="Workspace metrics"
          className="grid gap-4 md:grid-cols-3"
        >
          <MetricCard
            label="Active projects"
            value={projectList.length}
            note="Projects in this workspace"
            icon="/icons/shell/16065.svg"
            accent="mint"
          />
          <MetricCard
            label="Linked repositories"
            value={totalRepos}
            note="Connected code repositories"
            icon="/icons/shell/fb356.svg"
            accent="cyan"
          />
          <MetricCard
            label="Active risks"
            value={activeRisks.length}
            note={
              criticalRisks > 0
                ? `${criticalRisks} critical items need attention`
                : "Risks detected across projects"
            }
            icon="/icons/shell/a1d53.svg"
            accent={criticalRisks > 0 ? "amber" : "mint"}
          />
        </section>

        <section className="flex flex-col gap-4">
          <SectionHeading
            eyebrow="Delivery performance"
            title="Project DORA telemetry"
          />

          <div className="grid gap-4 xl:grid-cols-2">
            {projectList.map((project, index) => {
              const query = dashboardQueries[index];
              const state = query.data;
              const metrics = [
                {
                  label: "Lead time for changes",
                  value: state?.dora.aggregates.lead_time_hours,
                  suffix: " h",
                },
                {
                  label: "Deployment frequency",
                  value: state?.dora.aggregates.deployment_frequency_per_day,
                  suffix: " /day",
                },
                {
                  label: "Change failure rate",
                  value: state?.dora.aggregates.change_failure_rate_pct,
                  suffix: "%",
                },
                {
                  label: "Mean time to recovery",
                  value: state?.dora.aggregates.mttr_hours,
                  suffix: " h",
                },
              ];

              return (
                <article
                  key={project.id}
                  className="overflow-hidden rounded-xl border"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-4">
                    <div className="flex min-w-0 items-center gap-3">
                      <h3 className="truncate text-sm font-semibold text-[#E6EDF3]">
                        {project.name}
                      </h3>
                    </div>
                    <span
                      className={cn(
                        "rounded-md border px-2 py-1 font-mono text-[0.6875rem] tracking-wide",
                        query.isError
                          ? "border-[#5B3034] bg-[#351E22] text-[#FF8585]"
                          : query.isLoading
                            ? "border-[#34414D] bg-[#1D2630] text-[#B1BAC4]"
                            : "border-[#285442] bg-[#18382E] text-[#34D399]",
                      )}
                    >
                      {query.isLoading
                        ? "Syncing"
                        : query.isError
                          ? "Unavailable"
                          : (state?.dora.window ?? "—")}
                    </span>
                  </div>

                  {query.isError ? (
                    <p className="m-5 rounded-lg border border-[#5B3034] bg-[#351E22]/60 p-4 text-xs text-[#FF8585]">
                      Could not load DORA metrics for this project.
                    </p>
                  ) : query.isLoading ? (
                    <div className="grid grid-cols-1 gap-3 p-5 sm:grid-cols-2">
                      {[1, 2, 3, 4].map((item) => (
                        <div
                          key={item}
                          className="h-[88px] animate-pulse rounded-lg bg-[#1D2630]"
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
                      {metrics.map((metric, metricIndex) => (
                        <div
                          key={metric.label}
                          className={cn(
                            "rounded-lg border p-4",
                            metricIndex === 0
                              ? "bg-[#19332B]/60"
                              : metricIndex === 1
                                ? "bg-[#192D38]/60"
                                : metricIndex === 2
                                  ? "bg-[#30291F]/60"
                                  : "bg-[#1C2A35]/60",
                          )}
                        >
                          <p
                            className={cn(
                              "text-[0.6875rem] font-medium",
                              metricIndex === 0
                                ? "text-[#A7E6C7]"
                                : metricIndex === 1
                                  ? "text-[#A5DDF4]"
                                  : metricIndex === 2
                                    ? "text-[#F4D18A]"
                                    : "text-[#B9D2E5]",
                            )}
                          >
                            {metric.label}
                          </p>
                          <p
                            className={cn(
                              "mt-3 font-mono text-xl font-semibold tracking-tight",
                              metricIndex === 0
                                ? "text-[#34D399]"
                                : metricIndex === 1
                                  ? "text-[#7DD3FC]"
                                  : metricIndex === 2
                                    ? "text-[#FBBF24]"
                                    : "text-[#C4E4F7]",
                            )}
                          >
                            {formatMetric(metric.value, metric.suffix)}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>

        <section className="flex flex-col gap-4">
          <SectionHeading
            eyebrow="Operational monitoring"
            title="Active risks & alerts"
          />

          {sortedActiveRisks.length === 0 ? (
            <div className="rounded-xl border border-[#285442] bg-[#171E26] px-5 py-10 text-center">
              <div className="mx-auto flex size-11 items-center justify-center rounded-full border border-[#285442] bg-[#13382E]">
                <span className="text-lg text-[#10B981]">✓</span>
              </div>
              <p className="mt-4 text-sm font-semibold text-[#E6EDF3]">
                No active engineering risks detected
              </p>
              <p className="mt-1 text-xs text-[#8B949E]">
                All projects are currently clear of reported active risks.
              </p>
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-[#26323D] bg-[#171E26]">
              <div className="hidden grid-cols-[minmax(0,1fr)_120px_130px] gap-4 border-b border-[#26323D] bg-[#1D2630] px-5 py-3 text-[0.6875rem] font-medium uppercase tracking-[0.12em] text-[#6E7681] sm:grid">
                <span>Risk / project</span>
                <span>Severity</span>
                <span>Status</span>
              </div>
              {sortedActiveRisks.map((risk) => {
                const severity = risk.severity.toUpperCase();
                const severityClass =
                  severity === "CRITICAL"
                    ? "border-[#743B40] bg-[#3A2024] text-[#FF8585]"
                    : severity === "HIGH"
                      ? "border-[#72502B] bg-[#382B16] text-[#F7B955]"
                      : severity === "MEDIUM"
                        ? "border-[#66572D] bg-[#332D19] text-[#FCD34D]"
                        : "border-[#3B6170] bg-[#1D3540] text-[#A5DDF4]";

                return (
                  <article
                    key={risk.id}
                    className="grid gap-3 border-b border-[#26323D] px-5 py-4 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_120px_130px] sm:items-center sm:gap-4"
                  >
                    <div className="flex min-w-0 items-start gap-3">
                      <span
                        className={cn(
                          "mt-1.5 size-2 shrink-0 rounded-full",
                          severity === "CRITICAL"
                            ? "bg-[#FF4D4D]"
                            : severity === "HIGH"
                              ? "bg-[#F59E0B]"
                              : severity === "MEDIUM"
                                ? "bg-[#FCD34D]"
                                : "bg-[#8B949E]",
                        )}
                      />
                      <div className="min-w-0">
                        <p className="break-words text-sm font-medium capitalize text-[#E6EDF3]">
                          {risk.type.replaceAll("_", " ").toLowerCase()}
                        </p>
                        <p className="mt-1 truncate text-xs text-[#8B949E]">
                          {risk.projectName}{" "}
                          <span className="px-1 text-[#536170]">/</span>{" "}
                          {risk.subject_type}: {risk.subject_id}
                        </p>
                        <p className="mt-1 font-mono text-[0.6875rem] text-[#6E7681]">
                          {formatRiskDate(risk.created_at)}
                        </p>
                      </div>
                    </div>
                    <div className="sm:pl-0">
                      <span className="text-[0.6875rem] uppercase tracking-wider text-[#6E7681] sm:hidden">
                        Severity ·{" "}
                      </span>
                      <span
                        className={cn(
                          "inline-flex rounded-md border px-2.5 py-1 font-mono text-[0.6875rem] font-semibold tracking-wide",
                          severityClass,
                        )}
                      >
                        {severity}
                      </span>
                    </div>
                    <div>
                      <span className="text-[0.6875rem] uppercase tracking-wider text-[#6E7681] sm:hidden">
                        Status ·{" "}
                      </span>
                      <span className="inline-flex rounded-md border border-[#3B6170] bg-[#1D3540] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#B9DFF0]">
                        {risk.status}
                      </span>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </section>

      <CreateProjectModal
        open={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        existingProjects={projectList}
      />
    </div>
  );
}
