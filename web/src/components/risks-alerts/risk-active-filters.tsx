"use client";

import { FilterX, X } from "lucide-react";

import {
  DEFAULT_RISK_FILTERS,
  formatStatusLabel,
  hasActiveFilters,
} from "@/lib/risks-alerts";
import { cn } from "@/lib/utils";
import type { ProjectItem } from "@/types/project";
import type { RiskFilters } from "@/types/risks-alerts";
import {
  getSeverityLabel,
  getSeverityTheme,
} from "@/components/risks-alerts/risk-severity-badge";
import { normalizeSeverity } from "@/lib/risks-alerts";

interface RiskActiveFiltersProps {
  filters: RiskFilters;
  onChange: (next: RiskFilters) => void;
  projects: ProjectItem[];
  shownCount: number;
  /** Alerts matching the status scope only (denominator of "Showing X of Y"). */
  scopeCount: number;
}

interface Chip {
  key: string;
  label: string;
  className: string;
  dotClassName?: string;
  onRemove: () => void;
}

const NEUTRAL_CHIP = "border-[#2a3145] bg-[#1b2130] text-[#e2e8f0]";

export function RiskActiveFilters({
  filters,
  onChange,
  projects,
  shownCount,
  scopeCount,
}: RiskActiveFiltersProps) {
  if (!hasActiveFilters(filters)) return null;

  const chips: Chip[] = [];
  const query = filters.search.trim();

  if (query) {
    chips.push({
      key: "search",
      label: `Search: “${query}”`,
      className: NEUTRAL_CHIP,
      onRemove: () => onChange({ ...filters, search: "" }),
    });
  }

  if (filters.severity !== "ALL") {
    const theme = getSeverityTheme(filters.severity);
    chips.push({
      key: "severity",
      label: `Severity: ${getSeverityLabel(filters.severity).toUpperCase()}`,
      className: cn(
        theme.chip,
        normalizeSeverity(filters.severity) && "bg-[#1b2130]",
      ),
      dotClassName: theme.dot,
      onRemove: () => onChange({ ...filters, severity: "ALL" }),
    });
  }

  if (filters.projectId !== "ALL") {
    const project = projects.find((item) => item.id === filters.projectId);
    chips.push({
      key: "project",
      label: `Project: ${project?.name ?? "Unknown"}`,
      className: NEUTRAL_CHIP,
      onRemove: () => onChange({ ...filters, projectId: "ALL" }),
    });
  }

  if (filters.status !== DEFAULT_RISK_FILTERS.status) {
    chips.push({
      key: "status",
      label:
        filters.status === "ALL"
          ? "Status: ALL"
          : `Status: ${formatStatusLabel(filters.status)}`,
      className: NEUTRAL_CHIP,
      onRemove: () =>
        onChange({ ...filters, status: DEFAULT_RISK_FILTERS.status }),
    });
  }

  return (
    <div
      data-testid="risk-active-filters"
      className="flex w-full flex-wrap items-center justify-between gap-x-[16px] gap-y-[8px]"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-[10px]">
        <span className="font-mono text-[0.6875rem] uppercase tracking-[1.2px] text-[#aab2c3]">
          Active Filter:
        </span>

        {chips.map((chip) => (
          <span
            key={chip.key}
            data-testid={`risk-chip-${chip.key}`}
            className={cn(
              "inline-flex max-w-full items-center gap-[7px] rounded-full border border-solid py-[3px] pl-[10px] pr-[8px] font-mono text-[0.6875rem] font-semibold leading-[0.875rem]",
              chip.className,
            )}
          >
            {chip.dotClassName && (
              <span
                aria-hidden="true"
                className={cn("size-[6px] rounded-full", chip.dotClassName)}
              />
            )}
            <span className="truncate">{chip.label}</span>
            <button
              type="button"
              aria-label={`Remove filter ${chip.label}`}
              onClick={chip.onRemove}
              className="flex size-[14px] items-center justify-center rounded-full hover:bg-white/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
            >
              <X className="size-[10px]" aria-hidden="true" />
            </button>
          </span>
        ))}

        <button
          type="button"
          data-testid="risk-clear-filters"
          onClick={() => onChange(DEFAULT_RISK_FILTERS)}
          className="inline-flex items-center gap-[6px] text-[0.75rem] font-medium text-[#2dd4bf] hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
        >
          <FilterX className="size-[13px]" aria-hidden="true" />
          Clear Filters
        </button>
      </div>

      <span
        data-testid="risk-showing-count"
        className="font-mono text-[0.6875rem] text-[#c3cad8]"
      >
        Showing <span className="text-[#2dd4bf]">{shownCount}</span> of{" "}
        {scopeCount} active {scopeCount === 1 ? "alert" : "alerts"}
      </span>
    </div>
  );
}
