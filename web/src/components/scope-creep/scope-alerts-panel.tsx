
"use client";

import {
  CircleAlert,
  CloudOff,
  FileStack,
  FilterX,
  Loader2,
  RefreshCw,
  Search,
  SearchX,
  SquareMenu,
} from "lucide-react";

import {
  MonoTag,
  ReviewBadge,
  SeverityBadge,
  VerdictBadge,
} from "@/components/scope-creep/scope-badges";
import {
  formatTableTimestamp,
  pageLabel,
  REVIEW_STATUS_LABELS,
  severityTitle,
  STAGE2_VIEW_TABS,
} from "@/lib/scope-creep";
import { SCOPE_SEARCH_MAX_LENGTH } from "@/lib/scope-creep-api";
import { cn } from "@/lib/utils";
import type {
  ScopeAlertFilters,
  ScopeAlertListItem,
  ScopeAlertListResponse,
} from "@/types/scope-creep";

// Projects page palette
const PANEL =
  "w-full overflow-hidden rounded-[12px] border border-[#272B38] bg-[#151C28]";

const OUTLINE_BUTTON =
  "inline-flex h-[30px] items-center justify-center gap-[6px] rounded-[7px] border border-[#292E3B] bg-[#111522] px-[12px] text-[0.78125rem] font-semibold text-[#AEB6C8] transition-colors hover:border-[#353B4A] hover:bg-[#1A1E2B] hover:text-[#E5E7EB] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#39C5D5] disabled:cursor-not-allowed disabled:opacity-45";

const PRIMARY_BUTTON =
  "inline-flex h-[34px] items-center justify-center gap-[8px] rounded-[8px] bg-[#00D69B] px-[18px] text-[0.84375rem] font-semibold text-[#06251D] transition-colors hover:bg-[#19E3AA] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00D69B] focus-visible:ring-offset-2 focus-visible:ring-offset-[#151C28] disabled:cursor-wait disabled:opacity-70";

const COLUMNS = [
  { key: "key", label: "Issue Key", width: "7%" },
  { key: "title", label: "Issue Title", width: "15%" },
  { key: "project", label: "Project", width: "10%" },
  { key: "sprint", label: "Sprint", width: "11%" },
  { key: "modified", label: "Modified At", width: "8%" },
  { key: "type", label: "Change Type", width: "10%" },
  { key: "severity", label: "Severity", width: "8%" },
  { key: "verification", label: "Verification", width: "14%" },
  { key: "review", label: "Review Status", width: "10%" },
  { key: "action", label: "Action", width: "7%", align: "right" },
] satisfies {
  key: string;
  label: string;
  width: string;
  align?: "right";
}[];

export type ScopePanelState =
  | { kind: "loading" }
  | {
      kind: "error";
      statusLabel: string | null;
      code: string;
      isRetrying: boolean;
    }
  | { kind: "ready"; data: ScopeAlertListResponse };

interface ScopeAlertsPanelProps {
  state: ScopePanelState;
  filters: ScopeAlertFilters;
  searchInput: string;
  onSearchInput: (value: string) => void;
  onClearFilters: () => void;
  onPageChange: (page: number) => void;
  onInspect: (item: ScopeAlertListItem) => void;
  onRetry: () => void;
  selectedId: string | null;
  isFetching: boolean;
}

function ColGroup() {
  return (
    <colgroup>
      {COLUMNS.map((c) => (
        <col key={c.key} style={{ width: c.width }} />
      ))}
    </colgroup>
  );
}

function HeaderRow() {
  return (
    <thead>
      <tr className="border-y border-[#272B38] bg-[#151C28]">
        {COLUMNS.map((c) => (
          <th
            key={c.key}
            scope="col"
            className={cn(
              "whitespace-nowrap px-[10px] py-[13px] text-[0.71875rem] font-semibold uppercase leading-[1rem] tracking-[0.3px] text-[#8B93A7]",
              c.align === "right" ? "text-right" : "text-left",
            )}
          >
            {c.label}
          </th>
        ))}
      </tr>
    </thead>
  );
}

function Row({
  item,
  selected,
  onInspect,
}: {
  item: ScopeAlertListItem;
  selected: boolean;
  onInspect: (item: ScopeAlertListItem) => void;
}) {
  return (
    <tr
      data-testid="scope-alert-row"
      data-change-id={item.id}
      aria-selected={selected}
      onClick={() => onInspect(item)}
      className={cn(
        "group cursor-pointer border-b border-[#272B38] align-middle transition-colors duration-150 last:border-b-0",
        selected
          ? "bg-[#242735]"
          : "bg-[#1E232F] hover:bg-[#232735]",
      )}
    >
      <td className="overflow-hidden px-[10px] py-4">
        <span
          title={item.issue_key}
          className={cn(
            "block truncate font-mono text-[0.6875rem] transition-colors",
            selected
              ? "text-[#B9C4D8]"
              : "text-[#8B93A7] group-hover:text-[#B9C4D8]",
          )}
        >
          {item.issue_key}
        </span>
      </td>

      <td className="px-[10px] py-4 text-sm leading-5 text-[#E5E7EB] [overflow-wrap:anywhere]">
        {item.issue_title}
      </td>

      <td className="overflow-hidden px-[10px] py-4 text-sm leading-5 text-[#C1C7D4]">
        <span className="block truncate" title={item.project_name}>
          {item.project_name}
        </span>
      </td>

      <td className="overflow-hidden px-[10px] py-4 font-mono text-[0.6875rem] text-[#8B93A7]">
        <span
          className="block truncate"
          title={item.sprint_name ?? undefined}
        >
          {item.sprint_name ?? "—"}
        </span>
      </td>

      <td className="overflow-hidden whitespace-nowrap px-[10px] py-4 font-mono text-[0.6875rem] text-[#8B93A7]">
        <time className="block truncate font-mono" dateTime={item.changed_at}>
          {formatTableTimestamp(item.changed_at)}
        </time>
      </td>

      <td className="px-[10px] py-4 text-[0.78125rem] leading-[1.125rem] text-[#A0A8BA] [overflow-wrap:anywhere]">
        {item.change_type_label}
        {item.change_types.length > 1 && (
          <span className="ml-[4px] font-mono text-[0.6875rem] text-[#737D92]">
            +{item.change_types.length - 1}
          </span>
        )}
      </td>

      <td className="px-[10px] py-4">
        <SeverityBadge severity={item.severity} />
      </td>

      <td className="px-[10px] py-4">
        <span className="inline-flex flex-wrap items-center gap-[6px]">
          <VerdictBadge verdict={item.verdict} />
          {(item.stage2_status === "PENDING" ||
            item.stage2_status === "IN_PROGRESS") && (
            <Loader2
              className="size-[12px] animate-spin text-[#39C5D5]"
              aria-label="Semantic verification in progress"
            />
          )}
        </span>
      </td>

      <td className="px-[10px] py-4">
        <ReviewBadge status={item.review_status} />
      </td>

      <td className="px-[10px] py-4 text-right">
        <button
          type="button"
          data-testid="scope-inspect"
          onClick={(event) => {
            event.stopPropagation();
            onInspect(item);
          }}
          aria-label={`Inspect ${item.issue_key}`}
          className="inline-flex h-[26px] items-center rounded-[6px] border border-[#303647] bg-[#111522] px-[10px] text-[0.75rem] font-medium text-[#AEB6C8] transition-colors hover:border-[#3B4558] hover:bg-[#202433] hover:text-[#E5E7EB] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#39C5D5]"
        >
          Inspect
        </button>
      </td>
    </tr>
  );
}

function Bar({ className }: { className: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block animate-pulse rounded-full bg-[#303647]",
        className,
      )}
    />
  );
}

function SkeletonRows() {
  const widths = [
    "w-[80%]",
    "w-[85%]",
    "w-[80%]",
    "w-[80%]",
    "w-[85%]",
    "w-[85%]",
    "w-[70%]",
    "w-[75%]",
    "w-[80%]",
    "w-[60%]",
  ];

  return (
    <tbody aria-busy="true">
      {[0, 1, 2, 3].map((row) => (
        <tr
          key={row}
          className="border-b border-[#272B38] bg-[#1E232F]"
        >
          {widths.map((w, i) => (
            <td key={i} className="px-[10px] py-[22px]">
              <Bar
                className={cn(
                  "h-[14px]",
                  row % 2 ? w.replace("8", "7") : w,
                  i === 9 && "ml-auto",
                )}
              />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}

function CenteredState({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-[250px] flex-col items-center justify-center gap-[6px] bg-[#1E232F] px-[24px] py-[56px] text-center">
      {children}
    </div>
  );
}

function IconBox({
  tone,
  children,
}: {
  tone: "neutral" | "cyan" | "red";
  children: React.ReactNode;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "mb-[12px] flex size-[44px] items-center justify-center rounded-[10px] border",
        tone === "neutral" &&
          "border-[#303647] bg-[#111522] text-[#8B93A7]",
        tone === "cyan" &&
          "border-[#303647] bg-[#111522] text-[#39C5D5]",
        tone === "red" &&
          "border-[rgba(255,77,77,0.55)] bg-[rgba(255,77,77,0.12)] text-[#ff4d4d]",
      )}
    >
      {children}
    </span>
  );
}

function activeChips(
  filters: ScopeAlertFilters,
): { key: string; text: string; tone: "cyan" | "yellow" }[] {
  const chips: { key: string; text: string; tone: "cyan" | "yellow" }[] = [];

  if (filters.search.trim())
    chips.push({
      key: "q",
      text: `Query: “${filters.search.trim()}”`,
      tone: "cyan",
    });

  if (filters.severity !== "ALL")
    chips.push({
      key: "sev",
      text: `Severity: ${severityTitle(filters.severity)}`,
      tone: "yellow",
    });

  if (filters.reviewStatus !== "ALL")
    chips.push({
      key: "st",
      text: `Status: ${REVIEW_STATUS_LABELS[filters.reviewStatus]}`,
      tone: "yellow",
    });

  if (filters.stage2Status !== "ALL") {
    const label =
      STAGE2_VIEW_TABS.find((t) => t.value === filters.stage2Status)?.label ??
      filters.stage2Status;
    chips.push({ key: "s2", text: `Stage 2: ${label}`, tone: "yellow" });
  }

  return chips;
}

export function ScopeAlertsPanel({
  state,
  filters,
  searchInput,
  onSearchInput,
  onClearFilters,
  onPageChange,
  onInspect,
  onRetry,
  selectedId,
  isFetching,
}: ScopeAlertsPanelProps) {
  const isError = state.kind === "error";
  const chips = activeChips(filters);
  const hasChips = chips.length > 0;

  let body: React.ReactNode;
  let footer: React.ReactNode = null;

  if (state.kind === "loading") {
    body = (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1240px] table-fixed border-collapse">
          <ColGroup />
          <HeaderRow />
          <SkeletonRows />
        </table>
      </div>
    );

    footer = (
      <div className="flex h-[48px] items-center justify-between border-t border-[#272B38] bg-[#151C28] px-[16px]">
        <Bar className="h-[14px] w-[144px]" />
        <div className="flex gap-[8px]">
          <Bar className="h-[24px] w-[48px] rounded-[6px]" />
          <Bar className="h-[24px] w-[48px] rounded-[6px]" />
          <Bar className="h-[24px] w-[48px] rounded-[6px]" />
        </div>
      </div>
    );
  } else if (state.kind === "error") {
    body = (
      <div
        role="alert"
        className="flex min-h-[320px] flex-col items-center justify-center gap-[6px] bg-[#1E232F] px-[24px] py-[48px] text-center"
      >
        <IconBox tone="red">
          <CloudOff className="size-[20px]" />
        </IconBox>

        <h3 className="text-[1.125rem] font-semibold leading-[1.5rem] text-[#E5E7EB]">
          Unable to Load Scope Creep Data
        </h3>

        <p className="text-[0.8125rem] text-[#8B93A7]">
          The alert data could not be retrieved. Please try again.
        </p>

        <code
          data-testid="scope-error-code"
          className="mt-[14px] block w-full max-w-[512px] whitespace-pre-wrap break-words rounded-[8px] border border-[#303647] bg-[#111522] px-[12px] py-[10px] text-left font-mono text-[0.75rem] leading-[1.125rem] text-[#ff6b6b]"
        >
          {state.code}
        </code>

        <button
          type="button"
          onClick={onRetry}
          disabled={state.isRetrying}
          className={cn(PRIMARY_BUTTON, "mt-[16px]")}
          data-testid="scope-retry"
        >
          <RefreshCw
            className={cn("size-[15px]", state.isRetrying && "animate-spin")}
            aria-hidden="true"
          />
          Retry
        </button>
      </div>
    );
  } else {
    const { data } = state;

    if (data.items.length > 0) {
      body = (
        <div className="overflow-x-auto">
          <table
            data-testid="scope-alerts-table"
            className={cn(
              "w-full min-w-[1240px] table-fixed border-collapse",
              isFetching && "opacity-80",
            )}
          >
            <caption className="sr-only">Scope creep alerts</caption>
            <ColGroup />
            <HeaderRow />
            <tbody>
              {data.items.map((item) => (
                <Row
                  key={item.id}
                  item={item}
                  selected={item.id === selectedId}
                  onInspect={onInspect}
                />
              ))}
            </tbody>
          </table>
        </div>
      );
    } else if (hasChips) {
      body = (
        <CenteredState>
          <IconBox tone="cyan">
            <SearchX className="size-[20px]" />
          </IconBox>

          <h3 className="text-[1.125rem] font-semibold leading-[1.5rem] text-[#E5E7EB]">
            No Matching Results
          </h3>

          <p className="text-[0.8125rem] text-[#8B93A7]">
            Try adjusting your search query or filters to find relevant scope
            creep alerts.
          </p>

          <button
            type="button"
            onClick={onClearFilters}
            className={cn(
              PRIMARY_BUTTON,
              "mt-[14px] h-[32px] px-[14px] text-[0.78125rem]",
            )}
            data-testid="scope-clear-filters-empty"
          >
            <FilterX className="size-[14px]" aria-hidden="true" />
            Clear Filters
          </button>
        </CenteredState>
      );
    } else {
      body = (
        <CenteredState>
          <IconBox tone="neutral">
            <FileStack className="size-[20px]" />
          </IconBox>

          <h3 className="text-[1.125rem] font-semibold leading-[1.5rem] text-[#E5E7EB]">
            No Scope Creep Alerts
          </h3>

          <p className="max-w-[440px] text-[0.8125rem] leading-[1.125rem] text-[#8B93A7]">
            No acceptance criteria changes have been detected for the selected
            project and sprint.
          </p>
        </CenteredState>
      );
    }

    const shown = data.items.length;
    const summaryText = hasChips
      ? `Showing ${shown} matching of ${data.scope_total} revisions`
      : `Showing ${shown} of ${data.total} revisions`;

    footer = (
      <div className="flex min-h-[48px] flex-wrap items-center justify-between gap-[8px] border-t border-[#272B38] bg-[#151C28] px-[16px] py-[8px]">
        <p
          data-testid="scope-showing"
          className="font-mono text-[0.75rem] text-[#8B93A7]"
          aria-live="polite"
        >
          {summaryText}
        </p>

        <nav aria-label="Pagination" className="flex items-center gap-[8px]">
          <button
            type="button"
            className={OUTLINE_BUTTON}
            disabled={data.page <= 1 || data.pages === 0}
            onClick={() => onPageChange(data.page - 1)}
            data-testid="scope-prev"
          >
            Prev
          </button>

          <span
            className="inline-flex h-[30px] items-center rounded-[7px] border border-[#303647] bg-[#111522] px-[12px] font-mono text-[0.75rem] text-[#AEB6C8]"
            data-testid="scope-page"
          >
            {pageLabel(data)}
          </span>

          <button
            type="button"
            className={OUTLINE_BUTTON}
            disabled={data.page >= data.pages}
            onClick={() => onPageChange(data.page + 1)}
            data-testid="scope-next"
          >
            Next
          </button>
        </nav>
      </div>
    );
  }

  return (
    <section
      data-testid="scope-alerts-panel"
      aria-labelledby="scope-alerts-title"
      className={cn(
        PANEL,
        isError ? "border-[rgba(255,77,77,0.55)]" : "border-[#272B38]",
      )}
    >
      <div className="flex min-h-[58px] flex-wrap items-center gap-[12px] bg-[#151C28] px-[16px] py-[12px]">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-[10px]">
          {isError ? (
            <CircleAlert
              className="size-[17px] text-[#ff4d4d]"
              aria-hidden="true"
            />
          ) : (
            <SquareMenu
              className="size-[17px] text-[#39C5D5]"
              aria-hidden="true"
            />
          )}

          <h2
            id="scope-alerts-title"
            className="text-[1rem] font-semibold leading-[1.375rem] text-[#E5E7EB]"
          >
            Scope Creep Alerts
          </h2>

          {!isError &&
            chips.map((chip) => (
              <MonoTag key={chip.key} tone={chip.tone} className="normal-case">
                {chip.text}
              </MonoTag>
            ))}
        </div>

        {isError ? (
          state.statusLabel && (
            <MonoTag tone="red" testId="scope-error-status">
              {state.statusLabel}
            </MonoTag>
          )
        ) : (
          <div className="flex w-full max-w-full flex-wrap items-center gap-[8px] sm:w-auto">
            <label className="relative block w-full min-w-0 max-w-full sm:w-[256px]">
              <span className="sr-only">Search by issue key or title</span>

              {state.kind !== "loading" && (
                <Search
                  className="pointer-events-none absolute left-[12px] top-1/2 size-[14px] -translate-y-1/2 text-[#8B93A7]"
                  aria-hidden="true"
                />
              )}

              <input
                type="search"
                data-testid="scope-search"
                value={searchInput}
                maxLength={SCOPE_SEARCH_MAX_LENGTH}
                disabled={state.kind === "loading"}
                onChange={(event) => onSearchInput(event.target.value)}
                placeholder={
                  state.kind === "loading"
                    ? ""
                    : "Search by issue key or title..."
                }
                className={cn(
                  "h-[32px] w-full rounded-[8px] border border-[#292E3B] bg-[#111522] pl-[34px] pr-[10px] text-[0.8125rem] text-[#E5E7EB] placeholder:text-[#737D92] transition-colors focus:border-[#3B4558] focus:bg-[#171B29] focus:outline-none focus:ring-1 focus:ring-[#39C5D5] disabled:cursor-not-allowed",
                  filters.search.trim()
                    ? "border-[#39C5D5] font-mono text-[0.78125rem]"
                    : "",
                )}
              />
            </label>

            {hasChips && (
              <button
                type="button"
                onClick={onClearFilters}
                className={cn(OUTLINE_BUTTON, "shrink-0 whitespace-nowrap")}
                data-testid="scope-clear-filters"
              >
                <FilterX className="size-[14px]" aria-hidden="true" />
                Clear Filters
              </button>
            )}
          </div>
        )}
      </div>

      {body}
      {footer}
    </section>
  );
}
