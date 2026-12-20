"use client";

import { FilterX, Search, X } from "lucide-react";

import {
  FilterDropdown,
  type FilterDropdownOption,
} from "@/components/ui/filter-dropdown";
import { hasActiveFilters, DEFAULT_RISK_FILTERS } from "@/lib/risks-alerts";
import { cn } from "@/lib/utils";
import type { ProjectItem } from "@/types/project";
import type {
  RiskCounts,
  RiskFilters,
  SeverityFilter,
  StatusFilter,
} from "@/types/risks-alerts";

const TRIGGER_CLASS =
  "h-[42px] gap-[8px] rounded-[4px] border-[#222838] bg-[#0d111a] pl-[14px] pr-[12px] hover:border-[#323a50]";

function TriggerLabel({
  prefix,
  value,
  valueClassName = "text-[#e2e8f0]",
}: {
  prefix: string;
  value: string;
  valueClassName?: string;
}) {
  return (
    <span className="flex items-center gap-[8px] truncate">
      <span className="font-mono text-[0.6875rem] uppercase tracking-[1px] text-[#8b95a5]">
        {prefix}:
      </span>
      <span className={cn("text-[0.78125rem] font-medium", valueClassName)}>
        {value}
      </span>
    </span>
  );
}

interface RiskFiltersBarProps {
  filters: RiskFilters;
  onChange: (next: RiskFilters) => void;
  projects: ProjectItem[];
  counts: RiskCounts;
  /** Number of OPEN / ACKNOWLEDGED alerts in the loaded feed. */
  statusCounts: { open: number; acknowledged: number; all: number };
  disabled?: boolean;
}

export function RiskFiltersBar({
  filters,
  onChange,
  projects,
  counts,
  statusCounts,
  disabled = false,
}: RiskFiltersBarProps) {
  const severityOptions: FilterDropdownOption<SeverityFilter>[] = [
    {
      value: "ALL",
      label: "All severities",
      triggerText: "All Severities",
      count: counts.active,
    },
    {
      value: "CRITICAL",
      label: "Critical",
      triggerText: "Critical",
      count: counts.CRITICAL,
      dotClassName: "bg-[#ef4444]",
    },
    {
      value: "HIGH",
      label: "High",
      triggerText: "High",
      count: counts.HIGH,
      dotClassName: "bg-[#f59e0b]",
    },
    {
      value: "MEDIUM",
      label: "Medium",
      triggerText: "Medium",
      count: counts.MEDIUM,
      dotClassName: "bg-[#22d3ee]",
    },
    {
      value: "LOW",
      label: "Low",
      triggerText: "Low",
      count: counts.LOW,
      dotClassName: "bg-[#3b82f6]",
    },
  ];

  const projectOptions: FilterDropdownOption<string>[] = [
    { value: "ALL", label: "All projects", triggerText: "All Projects" },
    ...projects.map((project) => ({
      value: project.id,
      label: project.name,
      triggerText: project.name,
    })),
  ];

  const statusOptions: FilterDropdownOption<StatusFilter>[] = [
    {
      value: "OPEN",
      label: "Unacknowledged",
      triggerText: "Unacknowledged",
      count: statusCounts.open,
      dotClassName: "bg-[#fb7185]",
    },
    {
      value: "ACKNOWLEDGED",
      label: "Acknowledged",
      triggerText: "Acknowledged",
      count: statusCounts.acknowledged,
      dotClassName: "bg-[#00e599]",
    },
    {
      value: "ALL",
      label: "All statuses",
      triggerText: "All Statuses",
      count: statusCounts.all,
    },
  ];

  const severityOption = severityOptions.find(
    (o) => o.value === filters.severity,
  );
  const projectOption = projectOptions.find(
    (o) => o.value === filters.projectId,
  );
  const statusOption = statusOptions.find((o) => o.value === filters.status);

  const filtersActive = hasActiveFilters(filters);

  return (
    <div
      data-testid="risk-filters"
      className="flex w-full flex-wrap items-center gap-[10px]"
    >
      <label className="relative flex h-[42px] min-w-[200px] flex-1 items-center">
        <span className="sr-only">Search risks</span>
        <Search
          className="pointer-events-none absolute left-[14px] size-[15px] text-[#aab2c3]"
          aria-hidden="true"
        />
        <input
          type="search"
          data-testid="risk-search-input"
          value={filters.search}
          disabled={disabled}
          onChange={(event) =>
            onChange({ ...filters, search: event.target.value })
          }
          placeholder="Search risk type, project, subject or ID..."
          className="h-full w-full rounded-[4px] border border-[#222838] bg-[#0d111a] pl-[40px] pr-[30px] text-[0.78125rem] text-[#e2e8f0] placeholder:text-[#8b95a5] focus-visible:border-[#00e599]/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:opacity-50 [&::-webkit-search-cancel-button]:hidden"
        />
        {filters.search && (
          <button
            type="button"
            aria-label="Clear search"
            data-testid="risk-search-clear"
            onClick={() => onChange({ ...filters, search: "" })}
            className="absolute right-[6px] flex size-[18px] items-center justify-center rounded-[4px] text-[#94a3b8] hover:text-[#f8fafc] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
          >
            <X className="size-[12px]" aria-hidden="true" />
          </button>
        )}
      </label>

      <FilterDropdown<SeverityFilter>
        value={filters.severity}
        onChange={(severity) => onChange({ ...filters, severity })}
        options={severityOptions}
        headerLabel="FILTER BY SEVERITY"
        triggerLabel={
          <TriggerLabel
            prefix="SEV"
            value={severityOption?.triggerText ?? "All Severities"}
            valueClassName={
              filters.severity === "CRITICAL"
                ? "text-[#f87171]"
                : filters.severity === "HIGH"
                  ? "text-[#fbbf24]"
                  : filters.severity === "MEDIUM"
                    ? "text-[#22d3ee]"
                    : filters.severity === "LOW"
                      ? "text-[#60a5fa]"
                      : undefined
            }
          />
        }
        ariaLabel="Filter by severity"
        testId="risk-severity-select"
        triggerTestId="risk-severity-trigger"
        popoverTestId="risk-severity-popover"
        triggerClassName={TRIGGER_CLASS}
        align="left"
        popoverWidthClassName="w-[220px]"
        disabled={disabled}
      />

      <FilterDropdown<string>
        value={filters.projectId}
        onChange={(projectId) => onChange({ ...filters, projectId })}
        options={projectOptions}
        headerLabel="FILTER BY PROJECT"
        triggerLabel={
          <TriggerLabel
            prefix="PROJ"
            value={projectOption?.triggerText ?? "All Projects"}
          />
        }
        ariaLabel="Filter by project"
        testId="risk-project-select"
        triggerTestId="risk-project-trigger"
        popoverTestId="risk-project-popover"
        align="left"
        popoverWidthClassName="w-[260px]"
        triggerClassName={cn(TRIGGER_CLASS, "max-w-[240px]")}
        disabled={disabled}
      />

      <FilterDropdown<StatusFilter>
        value={filters.status}
        onChange={(status) => onChange({ ...filters, status })}
        options={statusOptions}
        headerLabel="FILTER BY STATUS"
        triggerLabel={
          <TriggerLabel
            prefix="STATUS"
            value={statusOption?.triggerText ?? "Unacknowledged"}
            valueClassName="text-[#2dd4bf]"
          />
        }
        ariaLabel="Filter by status"
        testId="risk-status-select"
        triggerTestId="risk-status-trigger"
        popoverTestId="risk-status-popover"
        triggerClassName={TRIGGER_CLASS}
        align="left"
        popoverWidthClassName="w-[240px]"
        disabled={disabled}
      />

      <button
        type="button"
        data-testid="risk-filters-reset"
        aria-label="Reset filters"
        title="Reset filters"
        disabled={!filtersActive || disabled}
        onClick={() => onChange(DEFAULT_RISK_FILTERS)}
        className={cn(
          "flex size-[42px] items-center justify-center rounded-[4px] border border-transparent bg-transparent text-[#c3cad8] transition-colors hover:border-[#64748b]/60 hover:text-[#f8fafc] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-40",
        )}
      >
        <FilterX className="size-[16px]" aria-hidden="true" />
      </button>
    </div>
  );
}
