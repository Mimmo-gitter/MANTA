"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { FilterX, RefreshCw, Search, SearchX, ShieldCheck, X } from "lucide-react";
import { FilterDropdown, type FilterDropdownOption } from "@/components/ui/filter-dropdown";
import { formatAuditUtcTimestamp } from "@/lib/audit-log-api";
import {
  filterContributors,
  formatProviderLabel,
  getContributorDisplayName,
  getContributorSecondaryLabel,
  getContributorStatus,
  getPseudonymShortRef,
  listDistinctProviders,
} from "@/lib/contributors-api";
import { cn } from "@/lib/utils";
import type {
  ContributorStatusFilter,
  ContributorSummaryResponse,
} from "@/types/contributors";
import {
  ContributorStatusBadge,
  PRIVACY_FOCUS_RING,
  SECONDARY_BUTTON_CLASS,
} from "@/components/privacy-erasure/privacy-primitives";

export const CONTRIBUTORS_PAGE_SIZE = 10;

const TOOLBAR_BUTTON_CLASS = cn(
  "inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#2b3344] bg-[#161b27] px-3 text-[0.8125rem] text-[#cbd5e1] transition-colors hover:border-[#475569] hover:text-white disabled:cursor-not-allowed disabled:opacity-50",
  PRIVACY_FOCUS_RING,
);

const FILTER_TRIGGER_CLASS =
  "h-9 rounded-lg border-[#2b3344] bg-[#161b27] text-[0.8125rem] text-[#cbd5e1]";

interface ContributorsTableProps {
  contributors: readonly ContributorSummaryResponse[];
  isLoading: boolean;
  isFetching: boolean;
  error: Error | null;
  onRetry: () => void;
  selectedId: string | null;
  onInspect: (contributor: ContributorSummaryResponse) => void;
}

const COLUMNS = [
  "Pseudonym",
  "Contributor",
  "Provider",
  "External ID",
  "Status",
  "Erased At",
  "Action",
] as const;

export function ContributorsTable({
  contributors,
  isLoading,
  isFetching,
  error,
  onRetry,
  selectedId,
  onInspect,
}: ContributorsTableProps) {
  const searchId = useId();
  const captionId = useId();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<ContributorStatusFilter>("ALL");
  const [provider, setProvider] = useState("");
  const [page, setPage] = useState(0);

  const providers = useMemo(() => listDistinctProviders(contributors), [contributors]);
  const filtered = useMemo(
    () => filterContributors(contributors, { query, status, provider }),
    [contributors, query, status, provider],
  );

  const totalPages = Math.max(1, Math.ceil(filtered.length / CONTRIBUTORS_PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  useEffect(() => {
    if (page !== safePage) setPage(safePage);
  }, [page, safePage]);

  const pageRows = filtered.slice(
    safePage * CONTRIBUTORS_PAGE_SIZE,
    safePage * CONTRIBUTORS_PAGE_SIZE + CONTRIBUTORS_PAGE_SIZE,
  );
  const hasFilters = Boolean(query.trim()) || status !== "ALL" || Boolean(provider);

  const clearFilters = () => {
    setQuery("");
    setStatus("ALL");
    setProvider("");
    setPage(0);
  };

  const statusOptions = [
    { value: "ALL" as const, label: "All statuses", triggerText: "All" },
    { value: "ACTIVE" as const, label: "Active", triggerText: "Active" },
    { value: "ERASED" as const, label: "Erased", triggerText: "Erased" },
  ];
  const providerOptions: FilterDropdownOption<string>[] = [
    { value: "", label: "All providers", triggerText: "All" },
    ...providers.map((p) => ({ value: p, label: formatProviderLabel(p) })),
  ];
  const providerTrigger = provider ? formatProviderLabel(provider) : "All";

  const isEmptyDirectory = !isLoading && !error && contributors.length === 0;

  return (
    <section
      aria-label="Contributor directory"
      data-testid="contributors-directory"
      className="overflow-visible rounded-xl border border-[#262d3d] bg-[#1a1f2b]"
    >
      {!isEmptyDirectory && (
        <div className="flex flex-wrap items-center gap-2.5 rounded-t-xl border-b border-[#262d3d] px-4 py-3">
          <div className="relative w-full sm:w-[256px]">
            <label htmlFor={searchId} className="sr-only">
              Search contributors by pseudonym, name, email or handle
            </label>
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[#64748b]"
              aria-hidden="true"
            />
            <input
              id={searchId}
              type="search"
              value={query}
              disabled={isLoading}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
              placeholder="Search pseudonym or name…"
              data-testid="contributors-search"
              autoComplete="off"
              spellCheck={false}
              className={cn(
                "h-9 w-full rounded-lg border bg-[#131824] pl-9 pr-3 text-[0.8125rem] text-[#e2e8f0] placeholder:text-[#64748b] focus:outline-none",
                query.trim()
                  ? "border-[#38bdf8]/70 ring-1 ring-[#38bdf8]/40"
                  : "border-[#2b3344] focus:border-[#00e599]/60 focus:ring-1 focus:ring-[#00e599]",
              )}
            />
          </div>

          {query.trim() && (
            <span className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[#0e2a3a] pl-2.5 pr-1 font-mono text-[0.75rem] text-[#38bdf8]">
              Query: <span className="max-w-[160px] truncate">{query.trim()}</span>
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search query"
                className={cn("rounded p-0.5 hover:bg-[#38bdf8]/15", PRIVACY_FOCUS_RING)}
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </span>
          )}

          <FilterDropdown<ContributorStatusFilter>
            value={status}
            onChange={(next) => {
              setStatus(next);
              setPage(0);
            }}
            options={statusOptions}
            headerLabel="Status"
            ariaLabel="Filter contributors by status"
            testId="contributors-status-filter"
            triggerLabel={`Status: ${statusOptions.find((o) => o.value === status)?.triggerText ?? "All"}`}
            isActive={status !== "ALL"}
            align="left"
            disabled={isLoading}
            triggerClassName={FILTER_TRIGGER_CLASS}
          />

          <FilterDropdown<string>
            value={provider}
            onChange={(next) => {
              setProvider(next);
              setPage(0);
            }}
            options={providerOptions}
            headerLabel="Provider"
            ariaLabel="Filter contributors by provider"
            testId="contributors-provider-filter"
            triggerLabel={`Provider: ${providerTrigger}`}
            isActive={Boolean(provider)}
            align="left"
            disabled={isLoading || providers.length === 0}
            hideChevron
            triggerClassName={FILTER_TRIGGER_CLASS}
          />

          <div className="ml-auto flex flex-wrap items-center gap-2">
            {isLoading ? (
              <span className="font-mono text-[0.75rem] text-[#38bdf8]" role="status">
                Fetching records…
              </span>
            ) : (
              <>
                {hasFilters && (
                  <button
                    type="button"
                    onClick={clearFilters}
                    data-testid="contributors-clear-filters"
                    className={TOOLBAR_BUTTON_CLASS}
                  >
                    <FilterX className="size-4" aria-hidden="true" />
                    Clear Filters
                  </button>
                )}
                <button
                  type="button"
                  onClick={onRetry}
                  disabled={isFetching}
                  data-testid="contributors-refresh"
                  className={TOOLBAR_BUTTON_CLASS}
                >
                  <RefreshCw
                    className={cn("size-4", isFetching && "animate-spin")}
                    aria-hidden="true"
                  />
                  Refresh
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {isLoading ? (
        <div aria-busy="true" data-testid="contributors-loading">
          {[0, 1, 2, 3].map((row) => (
            <div
              key={row}
              className="flex items-center gap-6 border-b border-[#262d3d] px-4 py-5 last:border-b-0"
            >
              <div className="h-4 w-24 animate-pulse rounded bg-[#262d3d]" />
              <div className="h-4 w-32 animate-pulse rounded bg-[#262d3d]" />
              <div className="h-4 w-16 animate-pulse rounded bg-[#262d3d]" />
              <div className="hidden h-4 w-28 animate-pulse rounded bg-[#262d3d] md:block" />
              <div className="h-4 w-20 animate-pulse rounded bg-[#262d3d]" />
              <div className="ml-auto h-7 w-16 animate-pulse rounded bg-[#262d3d]" />
            </div>
          ))}
        </div>
      ) : error ? (
        <div role="alert" data-testid="contributors-error" className="px-6 py-10 text-center">
          <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">
            Failed to load contributor directory
          </h2>
          <p className="mx-auto mt-1.5 max-w-[520px] text-[0.8125rem] text-[#94a3b8]">
            {error.message || "Unexpected error querying /api/v1/contributors."}
          </p>
          <button type="button" onClick={onRetry} className={cn(SECONDARY_BUTTON_CLASS, "mt-4")}>
            <RefreshCw className="size-4" aria-hidden="true" />
            Retry
          </button>
        </div>
      ) : isEmptyDirectory ? (
        <div data-testid="contributors-empty" className="flex flex-col items-center px-6 py-14 text-center">
          <span className="flex size-12 items-center justify-center rounded-xl border border-[#2b3344] bg-[#131824]">
            <ShieldCheck className="size-5 text-[#94a3b8]" aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-[1rem] font-semibold text-[#e2e8f0]">No Contributors</h2>
          <p className="mt-1.5 max-w-[440px] text-[0.84375rem] leading-5 text-[#94a3b8]">
            No contributor identities have been recorded for this tenant. They appear here once
            connected integrations ingest activity.
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div data-testid="contributors-no-results" className="flex flex-col items-center px-6 py-14 text-center">
          <span className="flex size-12 items-center justify-center rounded-xl border border-[#2b3344] bg-[#131824]">
            <SearchX className="size-5 text-[#94a3b8]" aria-hidden="true" />
          </span>
          <h2 className="mt-4 text-[1rem] font-semibold text-[#e2e8f0]">No Matching Contributors</h2>
          <p className="mt-1.5 text-[0.84375rem] text-[#94a3b8]">
            Try a different pseudonym, name, email or handle.
          </p>
          <button type="button" onClick={clearFilters} className={cn(SECONDARY_BUTTON_CLASS, "mt-5")}>
            Clear Filters
          </button>
        </div>
      ) : (
        <>
          <div className="max-h-[clamp(240px,calc(100dvh-21rem),560px)] overflow-auto manta-scrollbar">
            <table aria-describedby={captionId} className="w-full min-w-[940px] border-collapse text-left">
              <caption id={captionId} className="sr-only">
                Tenant contributors with GDPR erasure status. Select Inspect to view details.
              </caption>
              <thead className="sticky top-0 z-10 bg-[#1a1f2b]">
                <tr className="border-b border-[#262d3d]">
                  {COLUMNS.map((column) => (
                    <th
                      key={column}
                      scope="col"
                      className={cn(
                        "bg-[#1a1f2b] px-4 py-3 text-[0.75rem] font-medium uppercase tracking-[0.05em] text-[#94a3b8] shadow-[inset_0_-1px_0_#262d3d]",
                        column === "Action" && "text-right",
                      )}
                    >
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((contributor) => {
                  const isSelected = contributor.pseudonym_id === selectedId;
                  const secondary = getContributorSecondaryLabel(contributor);
                  return (
                    <tr
                      key={contributor.pseudonym_id}
                      data-testid="contributor-row"
                      aria-selected={isSelected}
                      onClick={() => onInspect(contributor)}
                      className={cn(
                        "cursor-pointer border-b border-[#262d3d] transition-colors last:border-b-0 hover:bg-[#1e2432]",
                        isSelected && "bg-[#1c2333]",
                      )}
                    >
                      <td
                        className={cn(
                          "whitespace-nowrap px-4 py-3.5 font-mono text-[0.78125rem]",
                          isSelected
                            ? "border-l-2 border-[#38bdf8] text-[#38bdf8]"
                            : "border-l-2 border-transparent text-[#e2e8f0]",
                        )}
                        title={contributor.pseudonym_id}
                      >
                        #{getPseudonymShortRef(contributor.pseudonym_id)}
                      </td>
                      <td className="max-w-[260px] px-4 py-3.5">
                        <div
                          className={cn(
                            "truncate text-[0.8125rem]",
                            contributor.is_erased
                              ? "font-mono text-[#64748b]"
                              : "font-medium text-[#e2e8f0]",
                          )}
                        >
                          {getContributorDisplayName(contributor)}
                        </div>
                        {secondary && (
                          <div className="truncate text-[0.71875rem] text-[#7c879b]">{secondary}</div>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-[0.8125rem] text-[#94a3b8]">
                        {formatProviderLabel(contributor.provider)}
                      </td>
                      <td
                        className={cn(
                          "max-w-[160px] truncate px-4 py-3.5 font-mono text-[0.75rem]",
                          contributor.is_erased
                            ? "text-[#64748b]"
                            : "text-[#94a3b8]",
                        )}
                        title={
                          contributor.is_erased
                            ? "[DELETED]"
                            : contributor.external_actor_id
                        }
                      >
                        {contributor.is_erased
                          ? "[DELETED]"
                          : contributor.external_actor_id}
                      </td>
                      <td className="px-4 py-3.5">
                        <ContributorStatusBadge status={getContributorStatus(contributor)} />
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 font-mono text-[0.75rem] text-[#94a3b8]">
                        {contributor.is_erased ? formatAuditUtcTimestamp(contributor.erased_at) : "—"}
                      </td>
                      <td className="px-4 py-3.5 text-right">
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            onInspect(contributor);
                          }}
                          aria-label={`Inspect contributor #${getPseudonymShortRef(contributor.pseudonym_id)}`}
                          data-testid="contributor-inspect"
                          className={cn(
                            "inline-flex h-8 items-center rounded-md px-3 text-[0.78125rem] font-medium transition-colors",
                            PRIVACY_FOCUS_RING,
                            isSelected
                              ? "bg-[#00e599] text-[#06231a] hover:bg-[#2aebb0]"
                              : "border border-[#2b3344] bg-[#161b27] text-[#cbd5e1] hover:border-[#475569] hover:text-white",
                          )}
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-b-xl border-t border-[#262d3d] px-4 py-3">
            <span className="font-mono text-[0.75rem] text-[#94a3b8]" aria-live="polite">
              Showing {pageRows.length} of {filtered.length}{" "}
              {filtered.length === 1 ? "contributor" : "contributors"}
              {hasFilters ? ` (filtered from ${contributors.length})` : ""}
            </span>
            <nav aria-label="Contributor pagination" className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPage(Math.max(0, safePage - 1))}
                disabled={safePage === 0}
                className={cn(TOOLBAR_BUTTON_CLASS, "h-8 px-3")}
              >
                Prev
              </button>
              <span className="inline-flex h-8 items-center rounded-lg border border-[#2b3344] px-3 font-mono text-[0.75rem] text-[#e2e8f0]">
                {safePage + 1} / {totalPages}
              </span>
              <button
                type="button"
                onClick={() => setPage(Math.min(totalPages - 1, safePage + 1))}
                disabled={safePage >= totalPages - 1}
                className={cn(TOOLBAR_BUTTON_CLASS, "h-8 px-3")}
              >
                Next
              </button>
            </nav>
          </div>
        </>
      )}
    </section>
  );
}
