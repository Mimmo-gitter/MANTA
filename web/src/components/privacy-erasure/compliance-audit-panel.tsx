"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useState } from "react";
import {
  ExternalLink,
  Lock,
  RefreshCw,
  Search,
  ShieldAlert,
} from "lucide-react";
import { AuditOutcomeBadge } from "@/components/audit-log/audit-outcome-badge";
import { FilterDropdown } from "@/components/ui/filter-dropdown";
import {
  formatAuditUtcTimestamp,
  isAuditForbiddenError,
} from "@/lib/audit-log-api";
import {
  CONTRIBUTOR_ERASURE_AUDIT_OPERATION,
  getPseudonymShortRef,
  summarizeErasureAuditPayload,
} from "@/lib/contributors-api";
import { cn } from "@/lib/utils";
import type { AuditLogListResponse, AuditOutcome } from "@/types/audit-log";
import {
  PRIVACY_FOCUS_RING,
  SECONDARY_BUTTON_CLASS,
} from "./privacy-primitives";

export const COMPLIANCE_AUDIT_PAGE_SIZE = 10;

type OutcomeFilter = "" | AuditOutcome;

export interface ComplianceAuditQueryState {
  actor: string;
  outcome: OutcomeFilter;
  page: number;
}

interface ComplianceAuditPanelProps {
  canView: boolean;
  data: AuditLogListResponse | undefined;
  isPending: boolean;
  isFetching: boolean;
  error: Error | null;
  query: ComplianceAuditQueryState;
  onQueryChange: (next: ComplianceAuditQueryState) => void;
  onRefresh: () => void;
}

function humanizeOperation(operation: string): string {
  if (operation.toLowerCase().includes(CONTRIBUTOR_ERASURE_AUDIT_OPERATION)) {
    return "Contributor Anonymized";
  }
  return operation;
}

/**
 * Compact, privacy-safe view of GDPR erasure audit events (GET /api/v1/audit-log,
 * operation filter). Raw payloads are never rendered; only whitelisted numeric/boolean
 * metrics are summarized.
 */
export function ComplianceAuditPanel({
  canView,
  data,
  isPending,
  isFetching,
  error,
  query,
  onQueryChange,
  onRefresh,
}: ComplianceAuditPanelProps) {
  const searchId = useId();
  const [actorInput, setActorInput] = useState(query.actor);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (actorInput.trim() !== query.actor) {
        onQueryChange({ ...query, actor: actorInput.trim(), page: 0 });
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [actorInput, onQueryChange, query]);

  const items = useMemo(() => data?.items ?? [], [data?.items]);
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / COMPLIANCE_AUDIT_PAGE_SIZE));

  if (!canView || (error && isAuditForbiddenError(error))) {
    return (
      <section
        role="alert"
        data-testid="compliance-audit-restricted"
        className="flex flex-col items-center rounded-xl border border-[#262d3d] bg-[#1a1f2b] px-6 py-12 text-center"
      >
        <span className="flex size-12 items-center justify-center rounded-xl border border-[#ef4444]/40 bg-[#3b1418]">
          <ShieldAlert className="size-5 text-[#f87171]" aria-hidden="true" />
        </span>
        <h2 className="mt-4 text-[1rem] font-semibold text-[#e2e8f0]">
          Compliance Audit Restricted
        </h2>
        <p className="mt-1.5 max-w-[460px] text-[0.84375rem] text-[#94a3b8]">
          Viewing erasure audit events requires the{" "}
          <span className="font-mono">VIEW_AUDIT_LOG</span> permission.
        </p>
      </section>
    );
  }

  const outcomeOptions = [
    { value: "" as const, label: "All results", triggerText: "All" },
    { value: "ALLOWED" as const, label: "Allowed", triggerText: "Allowed" },
    { value: "DENIED" as const, label: "Denied", triggerText: "Denied" },
  ];

  return (
    <section
      aria-label="Compliance audit events"
      data-testid="compliance-audit-panel"
      className="overflow-visible rounded-xl border border-[#262d3d] bg-[#1a1f2b]"
    >
      <div className="flex flex-wrap items-center gap-2.5 rounded-t-xl border-b border-[#262d3d] px-4 py-3">
        <div className="relative w-full sm:w-[256px]">
          <label htmlFor={searchId} className="sr-only">
            Search audit events by actor email or name
          </label>
          <Search
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[#64748b]"
            aria-hidden="true"
          />
          <input
            id={searchId}
            type="search"
            value={actorInput}
            onChange={(event) => setActorInput(event.target.value)}
            placeholder="Search actor (email or name)…"
            autoComplete="off"
            data-testid="compliance-audit-actor"
            className="h-9 w-full rounded-lg border border-[#2b3344] bg-[#131824] pl-9 pr-3 text-[0.8125rem] text-[#e2e8f0] placeholder:text-[#64748b] focus:border-[#00e599]/60 focus:outline-none focus:ring-1 focus:ring-[#00e599]"
          />
        </div>
        <FilterDropdown<OutcomeFilter>
          value={query.outcome}
          onChange={(next) =>
            onQueryChange({ ...query, outcome: next, page: 0 })
          }
          options={outcomeOptions}
          headerLabel="Result"
          ariaLabel="Filter audit events by result"
          triggerLabel={`Result: ${outcomeOptions.find((o) => o.value === query.outcome)?.triggerText ?? "All"}`}
          isActive={Boolean(query.outcome)}
          align="left"
          triggerClassName="h-9 rounded-lg border-[#2b3344] bg-[#161b27] text-[0.8125rem] text-[#cbd5e1]"
        />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onRefresh}
            disabled={isFetching}
            aria-label="Refresh compliance audit events"
            className={cn(
              "inline-flex size-9 items-center justify-center rounded-lg border border-[#2b3344] bg-[#161b27] text-[#cbd5e1] hover:text-white disabled:opacity-50",
              PRIVACY_FOCUS_RING,
            )}
          >
            <RefreshCw
              className={cn("size-4", isFetching && "animate-spin")}
              aria-hidden="true"
            />
          </button>
          <span className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#00e599]/45 bg-[#0d2a24] px-3 font-mono text-[0.71875rem] font-semibold uppercase text-[#00e599]">
            <Lock className="size-3.5" aria-hidden="true" />
            Append-only
          </span>
        </div>
      </div>

      {isPending && !data ? (
        <div aria-busy="true" className="space-y-0">
          {[0, 1, 2].map((row) => (
            <div
              key={row}
              className="flex gap-6 border-b border-[#262d3d] px-4 py-5 last:border-b-0"
            >
              <div className="h-4 w-40 animate-pulse rounded bg-[#262d3d]" />
              <div className="h-4 w-36 animate-pulse rounded bg-[#262d3d]" />
              <div className="h-4 w-32 animate-pulse rounded bg-[#262d3d]" />
            </div>
          ))}
        </div>
      ) : error ? (
        <div role="alert" className="px-6 py-10 text-center">
          <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">
            Failed to load compliance audit events
          </h2>
          <p className="mt-1.5 text-[0.8125rem] text-[#94a3b8]">{error.message}</p>
          <button
            type="button"
            onClick={onRefresh}
            className={cn(SECONDARY_BUTTON_CLASS, "mt-4")}
          >
            Retry
          </button>
        </div>
      ) : items.length === 0 ? (
        <div
          data-testid="compliance-audit-empty"
          className="px-6 py-12 text-center"
        >
          <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">
            No Erasure Audit Events
          </h2>
          <p className="mt-1.5 text-[0.8125rem] text-[#94a3b8]">
            {query.actor || query.outcome
              ? "No events match the current filters."
              : "No contributor erasures have been recorded for this tenant."}
          </p>
        </div>
      ) : (
        <>
          <div className="max-h-[clamp(240px,calc(100dvh-21rem),560px)] overflow-auto manta-scrollbar">
            <table className="w-full min-w-[860px] border-collapse text-left">
              <caption className="sr-only">
                GDPR contributor erasure audit events
              </caption>
              <thead className="sticky top-0 z-10 bg-[#1a1f2b]">
                <tr className="border-b border-[#262d3d]">
                  {[
                    "Timestamp",
                    "Action",
                    "Actor / System",
                    "Target",
                    "Result",
                  ].map((col) => (
                    <th
                      key={col}
                      scope="col"
                      className={cn(
                        "bg-[#1a1f2b] px-4 py-3 text-[0.75rem] font-medium uppercase tracking-[0.05em] text-[#94a3b8] shadow-[inset_0_-1px_0_#262d3d]",
                        col === "Result" && "text-right",
                      )}
                    >
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {items.map((entry) => {
                  const summary = summarizeErasureAuditPayload(
                    entry.payload_after,
                  );
                  return (
                    <tr
                      key={entry.id}
                      data-testid="compliance-audit-row"
                      className="border-b border-[#262d3d] last:border-b-0"
                    >
                      <td className="whitespace-nowrap px-4 py-3.5 font-mono text-[0.75rem] text-[#94a3b8]">
                        {formatAuditUtcTimestamp(entry.occurred_at)}
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="font-mono text-[0.78125rem] font-medium text-[#e2e8f0]">
                          {humanizeOperation(entry.operation)}
                        </div>
                        {summary.length > 0 && (
                          <div className="text-[0.71875rem] text-[#7c879b]">
                            {summary.join(" · ")}
                          </div>
                        )}
                      </td>
                      <td
                        className="max-w-[220px] truncate px-4 py-3.5 font-mono text-[0.75rem] text-[#94a3b8]"
                        title={entry.actor}
                      >
                        {entry.actor_name || entry.actor || "system"}
                      </td>
                      <td
                        className="px-4 py-3.5 font-mono text-[0.75rem] text-[#38bdf8]"
                        title={entry.entity_id}
                      >
                        #{getPseudonymShortRef(entry.entity_id)}
                      </td>
                      <td className="px-4 py-3.5 text-right">
                        <AuditOutcomeBadge outcome={entry.outcome} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-b-xl border-t border-[#262d3d] px-4 py-3">
            <span className="font-mono text-[0.75rem] text-[#94a3b8]">
              Showing {items.length} of {total} immutable audit{" "}
              {total === 1 ? "event" : "events"}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <Link
                href={`/audit-log?operation=${encodeURIComponent(CONTRIBUTOR_ERASURE_AUDIT_OPERATION)}`}
                className={cn(
                  "mr-2 inline-flex items-center gap-1 text-[0.78125rem] text-[#38bdf8] hover:underline",
                  PRIVACY_FOCUS_RING,
                )}
              >
                Open in Audit Log
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </Link>
              <button
                type="button"
                onClick={() =>
                  onQueryChange({ ...query, page: Math.max(0, query.page - 1) })
                }
                disabled={query.page === 0 || isFetching}
                className={cn(SECONDARY_BUTTON_CLASS, "h-8 px-3")}
              >
                Prev
              </button>
              <span className="inline-flex h-8 items-center rounded-lg border border-[#2b3344] px-3 font-mono text-[0.75rem] text-[#e2e8f0]">
                {Math.min(query.page + 1, totalPages)} / {totalPages}
              </span>
              <button
                type="button"
                onClick={() =>
                  onQueryChange({ ...query, page: query.page + 1 })
                }
                disabled={query.page >= totalPages - 1 || isFetching}
                className={cn(SECONDARY_BUTTON_CLASS, "h-8 px-3")}
              >
                Next
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
