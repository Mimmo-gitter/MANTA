"use client";

import { Loader2, RefreshCw } from "lucide-react";

import { FilterDropdown, type FilterDropdownOption } from "@/components/ui/filter-dropdown";
import { REVIEW_STATUS_LABELS, severityTitle, sprintTriggerText } from "@/lib/scope-creep";
import { cn } from "@/lib/utils";
import type {
  ScopeAlertFilters,
  ScopeFacetProject,
  ScopeFacetSprint,
  ScopePeriod,
  ScopeReviewStatus,
  ScopeSeverity,
} from "@/types/scope-creep";

const CHIP =
  "h-[32px] rounded-[8px] border-[#323a46] bg-[#1d2630] px-[12px] text-[12.5px] font-normal text-[#e6edf3] hover:border-[#4a5563]";

const PERIOD_OPTIONS: FilterDropdownOption<ScopePeriod>[] = [
  { value: "7d", label: "Last 7 days" },
  { value: "14d", label: "Last 14 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "all", label: "All time" },
];

const SEVERITY_OPTIONS: FilterDropdownOption<ScopeSeverity | "ALL">[] = [
  { value: "ALL", label: "All" },
  { value: "CRITICAL", label: "Critical", dotClassName: "bg-[#ff4d4d]" },
  { value: "HIGH", label: "High", dotClassName: "bg-[#fcd34d]" },
  { value: "NONE", label: "None", dotClassName: "bg-[#8b949e]" },
];

const STATUS_OPTIONS: FilterDropdownOption<ScopeReviewStatus | "ALL">[] = [
  { value: "ALL", label: "All" },
  { value: "PENDING_REVIEW", label: REVIEW_STATUS_LABELS.PENDING_REVIEW, dotClassName: "bg-[#fcd34d]" },
  { value: "REVIEWED", label: REVIEW_STATUS_LABELS.REVIEWED, dotClassName: "bg-[#00e599]" },
  { value: "NOT_REQUIRED", label: REVIEW_STATUS_LABELS.NOT_REQUIRED },
];

interface ScopeFilterBarProps {
  filters: ScopeAlertFilters;
  projects: ScopeFacetProject[];
  sprints: ScopeFacetSprint[];
  onChange: (patch: Partial<ScopeAlertFilters>) => void;
  onRefresh: () => void;
  isLoading: boolean;
  isRefreshing: boolean;
  disabled: boolean;
}

export function ScopeFilterBar({
  filters,
  projects,
  sprints,
  onChange,
  onRefresh,
  isLoading,
  isRefreshing,
  disabled,
}: ScopeFilterBarProps) {
  const allProjects = projects.length > 0 ? `All Projects (${projects.length})` : "All Projects";
  const projectOptions: FilterDropdownOption[] = [
    { value: "ALL", label: allProjects, triggerText: allProjects },
    ...projects.map((p) => ({ value: p.id, label: p.name })),
  ];
  const visibleSprints =
    filters.projectId === "ALL" ? sprints : sprints.filter((s) => s.project_id === filters.projectId);
  const sprintOptions: FilterDropdownOption[] = [
    { value: "active", label: "Active sprints" },
    { value: "all", label: "All sprints" },
    ...visibleSprints.map((s) => ({
      value: s.id,
      label: s.state === "active" ? `${s.name} (Active)` : `${s.name} · ${s.state}`,
    })),
  ];
  const projectName =
    filters.projectId === "ALL"
      ? allProjects
      : (projects.find((p) => p.id === filters.projectId)?.name ?? "Selected project");
  const periodLabel = PERIOD_OPTIONS.find((o) => o.value === filters.period)?.label ?? "Last 7 days";
  const severityLabel = filters.severity === "ALL" ? "All" : severityTitle(filters.severity);
  const statusLabel =
    filters.reviewStatus === "ALL" ? "All" : REVIEW_STATUS_LABELS[filters.reviewStatus];

  return (
    <div
      data-testid="scope-filter-bar"
      className="flex w-full flex-wrap items-center gap-[10px] rounded-[12px] border border-[#2a3441] bg-[#171e26] p-[12px]"
    >
      <FilterDropdown
        value={filters.projectId}
        onChange={(projectId) => onChange({ projectId, sprint: "active", page: 1 })}
        options={projectOptions}
        headerLabel="Project"
        triggerLabel={`Project: ${projectName}`}
        ariaLabel="Filter by project"
        testId="scope-filter-project"
        align="left"
        hideChevron
        disabled={disabled}
        triggerClassName={CHIP}
        isActive={filters.projectId !== "ALL"}
      />
      <FilterDropdown
        value={filters.sprint}
        onChange={(sprint) => onChange({ sprint, page: 1 })}
        options={sprintOptions}
        headerLabel="Sprint"
        triggerLabel={`Sprint: ${sprintTriggerText(filters.sprint, visibleSprints)}`}
        ariaLabel="Filter by sprint"
        testId="scope-filter-sprint"
        align="left"
        hideChevron
        disabled={disabled}
        triggerClassName={CHIP}
        isActive={filters.sprint !== "active"}
      />
      <FilterDropdown
        value={filters.period}
        onChange={(period) => onChange({ period, page: 1 })}
        options={PERIOD_OPTIONS}
        headerLabel="Period"
        triggerLabel={`Period: ${periodLabel}`}
        ariaLabel="Filter by period"
        testId="scope-filter-period"
        align="left"
        hideChevron
        disabled={disabled}
        triggerClassName={CHIP}
        isActive={filters.period !== "7d"}
      />
      <FilterDropdown
        value={filters.severity}
        onChange={(severity) => onChange({ severity, page: 1 })}
        options={SEVERITY_OPTIONS}
        headerLabel="Severity"
        triggerLabel={`Severity: ${severityLabel}`}
        ariaLabel="Filter by severity"
        testId="scope-filter-severity"
        align="left"
        hideChevron
        disabled={disabled}
        triggerClassName={CHIP}
        isActive={filters.severity !== "ALL"}
      />
      <FilterDropdown
        value={filters.reviewStatus}
        onChange={(reviewStatus) => onChange({ reviewStatus, page: 1 })}
        options={STATUS_OPTIONS}
        headerLabel="Review status"
        triggerLabel={`Status: ${statusLabel}`}
        ariaLabel="Filter by review status"
        testId="scope-filter-status"
        align="left"
        disabled={disabled}
        triggerClassName={cn(CHIP, "min-w-[132px]")}
        isActive={filters.reviewStatus !== "ALL"}
      />

      <div className="ml-auto">
        {isLoading ? (
          <span
            role="status"
            data-testid="scope-loading-indicator"
            className="inline-flex h-[32px] items-center gap-[8px] rounded-[8px] border border-[rgba(56,189,248,0.45)] bg-[rgba(56,189,248,0.06)] px-[12px] font-mono text-[12px] text-[#38bdf8]"
          >
            <Loader2 className="size-[14px] animate-spin" aria-hidden="true" />
            Loading data...
          </span>
        ) : (
          <button
            type="button"
            data-testid="scope-refresh"
            onClick={onRefresh}
            disabled={isRefreshing}
            className="inline-flex h-[32px] items-center gap-[8px] rounded-[8px] border border-[#323a46] px-[12px] text-[12.5px] font-semibold text-[#8b949e] transition-colors hover:border-[#4a5563] hover:text-[#e6edf3] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:cursor-wait disabled:opacity-70"
          >
            <RefreshCw
              className={cn("size-[13px]", isRefreshing && "animate-spin")}
              aria-hidden="true"
            />
            Refresh
          </button>
        )}
      </div>
    </div>
  );
}
