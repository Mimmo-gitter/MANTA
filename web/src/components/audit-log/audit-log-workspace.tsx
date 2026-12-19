"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId, useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  Filter,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  GovernanceKpiCard,
  GovernancePageHeader,
} from "@/components/ui/governance-theme";
import { useAuditLogsQuery } from "@/hooks/use-audit-logs";
import { usePermissions } from "@/hooks/use-permissions";
import {
  AUDIT_LOG_DEFAULT_LIMIT,
  AUDIT_LOG_PAGE_SIZE_OPTIONS,
  COMMON_AUDIT_OPERATIONS,
  computeAuditWindowSummary,
  downloadAuditLogCsv,
  fetchAllFilteredAuditLogs,
  formatAuditRelativeTime,
  formatAuditUtcTimestamp,
  isAuditForbiddenError,
  isDateRangeInverted,
  isValidOutcomeFilter,
  toUtcDateBoundary,
} from "@/lib/audit-log-api";
import { cn } from "@/lib/utils";
import type { AuditLogEntry, AuditOutcome } from "@/types/audit-log";
import { AuditDatePicker } from "./audit-date-picker";
import { AuditDetailDrawer } from "./audit-detail-drawer";
import { AuditOutcomeBadge } from "./audit-outcome-badge";

type OutcomeFilter = "" | AuditOutcome;

function parseInitialPageSize(raw: string | null): number {
  const numeric = Number(raw);
  if (
    AUDIT_LOG_PAGE_SIZE_OPTIONS.includes(
      numeric as (typeof AUDIT_LOG_PAGE_SIZE_OPTIONS)[number],
    )
  ) {
    return numeric;
  }
  return AUDIT_LOG_DEFAULT_LIMIT;
}

function parseInitialPage(raw: string | null): number {
  const numeric = Number(raw);
  if (Number.isInteger(numeric) && numeric >= 0) {
    return numeric;
  }
  return 0;
}

/** Tenant Admin security audit trail workspace wired to GET /api/v1/audit-log. */
export function AuditLogWorkspace() {
  const tableCaptionId = useId();
  const actorInputId = useId();
  const operationInputId = useId();
  const operationListId = useId();
  const fromDateId = useId();
  const toDateId = useId();
  const pageSizeId = useId();

  const router = useRouter();
  const searchParams = useSearchParams();
  const { can } = usePermissions();
  const canView = can("VIEW_AUDIT_LOG");

  const initialActor = searchParams.get("actor") ?? "";
  const initialOperation = searchParams.get("operation") ?? "";
  const rawOutcome = searchParams.get("outcome") ?? "";
  const initialOutcome: OutcomeFilter = isValidOutcomeFilter(rawOutcome)
    ? rawOutcome
    : "";
  const initialFromDate = searchParams.get("from") ?? "";
  const initialToDate = searchParams.get("to") ?? "";
  const initialPage = parseInitialPage(searchParams.get("page"));
  const initialPageSize = parseInitialPageSize(searchParams.get("limit"));

  const [actorInput, setActorInput] = useState(initialActor);
  const [debouncedActor, setDebouncedActor] = useState(initialActor);
  const [operationInput, setOperationInput] = useState(initialOperation);
  const [debouncedOperation, setDebouncedOperation] =
    useState(initialOperation);
  const [outcomeFilter, setOutcomeFilter] =
    useState<OutcomeFilter>(initialOutcome);
  const [fromDate, setFromDate] = useState(initialFromDate);
  const [toDate, setToDate] = useState(initialToDate);
  const [page, setPage] = useState(initialPage);
  const [pageSize, setPageSize] = useState(initialPageSize);

  const [selectedEntry, setSelectedEntry] = useState<AuditLogEntry | null>(
    null,
  );
  const [isExporting, setIsExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState<{
    kind: "success" | "error";
    message: string;
  } | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedActor(actorInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [actorInput]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedOperation(operationInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [operationInput]);

  // Sync active filters to URL query parameters without scroll jump
  useEffect(() => {
    const next = new URLSearchParams();
    if (debouncedActor) next.set("actor", debouncedActor);
    if (debouncedOperation) next.set("operation", debouncedOperation);
    if (outcomeFilter) next.set("outcome", outcomeFilter);
    if (fromDate) next.set("from", fromDate);
    if (toDate) next.set("to", toDate);
    if (page > 0) next.set("page", String(page));
    if (pageSize !== AUDIT_LOG_DEFAULT_LIMIT) {
      next.set("limit", String(pageSize));
    }
    const qs = next.toString();
    const targetUrl = qs ? `/audit-log?${qs}` : "/audit-log";
    const currentQs =
      typeof window !== "undefined"
        ? window.location.search.replace(/^\?/, "")
        : "";
    if (qs !== currentQs) {
      router.replace(targetUrl, { scroll: false });
    }
  }, [
    debouncedActor,
    debouncedOperation,
    outcomeFilter,
    fromDate,
    toDate,
    page,
    pageSize,
    router,
  ]);

  const dateRangeInverted = isDateRangeInverted(fromDate, toDate);
  const fromDateIso = toUtcDateBoundary(fromDate, "start");
  const toDateIso = toUtcDateBoundary(toDate, "end");

  const queryParams = useMemo(
    () => ({
      actor: debouncedActor || undefined,
      operation: debouncedOperation || undefined,
      outcome: outcomeFilter || undefined,
      from_date: fromDateIso,
      to_date: toDateIso,
      limit: pageSize,
      offset: page * pageSize,
    }),
    [
      debouncedActor,
      debouncedOperation,
      outcomeFilter,
      fromDateIso,
      toDateIso,
      pageSize,
      page,
    ],
  );

  const auditQuery = useAuditLogsQuery(
    queryParams,
    canView && !dateRangeInverted,
  );

  const isForbidden =
    !canView || (auditQuery.isError && isAuditForbiddenError(auditQuery.error));

  const entries = useMemo(
    () => auditQuery.data?.items ?? [],
    [auditQuery.data?.items],
  );
  const totalCount = auditQuery.data?.total ?? 0;

  const summary = useMemo(
    () => computeAuditWindowSummary(entries, totalCount),
    [entries, totalCount],
  );

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const currentOffset = page * pageSize;
  const rangeStart = totalCount === 0 ? 0 : currentOffset + 1;
  const rangeEnd = Math.min(totalCount, currentOffset + entries.length);

  const hasActiveFilters = Boolean(
    actorInput.trim() ||
      operationInput.trim() ||
      outcomeFilter ||
      fromDate ||
      toDate,
  );

  const handleClearFilters = () => {
    setActorInput("");
    setDebouncedActor("");
    setOperationInput("");
    setDebouncedOperation("");
    setOutcomeFilter("");
    setFromDate("");
    setToDate("");
    setPage(0);
    setExportStatus(null);
  };

  const handleExportCsv = async () => {
    if (isExporting || !canView || totalCount === 0 || dateRangeInverted) {
      return;
    }
    setIsExporting(true);
    setExportStatus(null);
    try {
      const { items, total, truncated } = await fetchAllFilteredAuditLogs({
        actor: debouncedActor || undefined,
        operation: debouncedOperation || undefined,
        outcome: outcomeFilter || undefined,
        from_date: fromDateIso,
        to_date: toDateIso,
      });
      if (items.length === 0) {
        setExportStatus({
          kind: "error",
          message: "No matching audit events found to export.",
        });
        return;
      }
      downloadAuditLogCsv(items);
      setExportStatus({
        kind: "success",
        message: truncated
          ? `Exported ${items.length} of ${total} matching audit events (capped at ${items.length} rows).`
          : `Exported ${items.length} matching audit ${items.length === 1 ? "event" : "events"} to CSV.`,
      });
    } catch (error) {
      setExportStatus({
        kind: "error",
        message:
          error instanceof Error
            ? error.message
            : "Failed to export audit log CSV.",
      });
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <>
      <div
        data-testid="audit-log-workspace"
        className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8"
      >
      <GovernancePageHeader
        breadcrumbs={[
          { label: "Administration" },
          { label: "Audit Log" },
        ]}
        title="Audit Log"
        help={{
          summary:
            "Inspect tenant-scoped security audit events, RBAC denial records, and before/after JSON state mutations.",
          points: [
            {
              label: "Filters",
              detail:
                "Filter events by actor identity (email, name, or UUID), operation name, outcome (ALLOWED / DENIED), and UTC date window.",
            },
            {
              label: "JSON Diff Drawer",
              detail:
                "Click any row or Inspect to review dot-path field mutations and raw before/after JSON snapshots.",
            },
            {
              label: "CSV Export",
              detail:
                "Download the active filtered trail as RFC 4180 CSV with spreadsheet formula-injection protection.",
            },
            {
              label: "RBAC Policy",
              detail:
                "Restricted strictly to Tenant Admin (VIEW_AUDIT_LOG). Non-admin roles are denied access.",
            },
          ],
        }}
        action={
          !isForbidden ? (
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void handleExportCsv()}
                disabled={
                  isExporting ||
                  dateRangeInverted ||
                  auditQuery.isPending ||
                  totalCount === 0
                }
                data-testid="audit-export-csv"
                className="inline-flex h-[36px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#00e599]/50 hover:bg-[#242b3d] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isExporting ? (
                  <Loader2
                    className="size-3.5 animate-spin text-[#00e599]"
                    aria-hidden="true"
                  />
                ) : (
                  <Download
                    className="size-3.5 text-[#00e599]"
                    aria-hidden="true"
                  />
                )}
                <span>{isExporting ? "Exporting..." : "Export CSV"}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  void auditQuery.refetch();
                }}
                disabled={auditQuery.isFetching || dateRangeInverted}
                data-testid="audit-refresh-button"
                className="inline-flex h-[36px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:bg-[#242b3d] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw
                  className={cn(
                    "size-3.5",
                    auditQuery.isFetching && "animate-spin",
                  )}
                  aria-hidden="true"
                />
                <span>Refresh</span>
              </button>
            </div>
          ) : undefined
        }
      />

      {exportStatus && (
        <div
          role="status"
          data-testid="audit-export-status"
          className={cn(
            "flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs",
            exportStatus.kind === "success"
              ? "border-[#00e599]/35 bg-[#103c32]/40 text-[#cbd5e1]"
              : "border-[#f87171]/40 bg-[#f87171]/10 text-[#fecaca]",
          )}
        >
          <span>{exportStatus.message}</span>
          <button
            type="button"
            onClick={() => setExportStatus(null)}
            aria-label="Dismiss export status"
            className="rounded p-1 text-[#9aa8bf] hover:text-white"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {isForbidden ? (
        <section
          role="alert"
          data-testid="audit-rbac-restricted"
          className="flex flex-col items-center rounded-xl border border-[#f87171]/40 px-8 py-12 text-center"
          style={{
            background: "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
          }}
        >
          <span className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/45 bg-[#f87171]/15 px-2.5 py-1 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#f87171]">
            <ShieldAlert className="size-3.5" aria-hidden="true" />
            <span>Permission Required · VIEW_AUDIT_LOG</span>
          </span>
          <h2 className="mt-3 text-[1.0625rem] font-semibold text-[#e2e8f0]">
            Audit Log Access Restricted to Tenant Admins
          </h2>
          <p className="mt-1.5 max-w-[580px] text-xs leading-5 text-[#cbd5e1]">
            Inspecting tenant security audit trails, RBAC denial logs, and
            before/after state payloads is restricted to Tenant Admin roles.
            Developer and delivery roles are blocked by policy.
          </p>

          <div className="mt-5 flex flex-wrap justify-center gap-2.5">
            <Link
              href="/"
              className="rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
            >
              Back to Overview →
            </Link>
          </div>
        </section>
      ) : (
        <>
          {/* 4-Card KPI Strip */}
          <section
            aria-label="Security audit summary metrics"
            data-testid="audit-kpi-strip"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
          >
            <GovernanceKpiCard
              tone="slate"
              label="TOTAL EVENTS"
              badge="MATCHING"
              valueTestId="audit-kpi-total"
              value={auditQuery.data ? summary.totalMatching : "—"}
              unit={summary.totalMatching === 1 ? "event" : "events"}
            />

            <GovernanceKpiCard
              tone="mint"
              label="ALLOWED"
              badge="VERIFIED"
              valueTestId="audit-kpi-allowed"
              value={auditQuery.data ? summary.allowedInView : "—"}
              unit="in view"
            />

            <GovernanceKpiCard
              tone={
                auditQuery.data && summary.deniedInView > 0 ? "red" : "slate"
              }
              label="DENIED"
              badge={
                auditQuery.data && summary.deniedInView > 0
                  ? "SECURITY"
                  : "CLEAR"
              }
              valueTestId="audit-kpi-denied"
              value={auditQuery.data ? summary.deniedInView : "—"}
              unit="in view"
              valueColor={
                auditQuery.data && summary.deniedInView > 0
                  ? "#f87171"
                  : "#e2e8f0"
              }
            />

            <GovernanceKpiCard
              tone="slate"
              label="UNIQUE ACTORS"
              badge="IDENTITIES"
              valueTestId="audit-kpi-actors"
              value={auditQuery.data ? summary.uniqueActorsInView : "—"}
              unit="in view"
            />
          </section>

          {/* Search & Filter Toolbar */}
          <section
            aria-label="Audit log filters"
            data-testid="audit-filter-bar"
            className="rounded-xl border border-[#292e3d] bg-[#111522] p-4"
          >
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-12">
              {/* Actor Search */}
              <div className="xl:col-span-3">
                <label
                  htmlFor={actorInputId}
                  className="mb-1.5 block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#9aa8bf]"
                >
                  Actor (email / name / UUID)
                </label>
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[#69778f]"
                    aria-hidden="true"
                  />
                  <input
                    id={actorInputId}
                    type="search"
                    value={actorInput}
                    onChange={(event) => {
                      setActorInput(event.target.value);
                      setPage(0);
                    }}
                    placeholder="e.g. admin@acme.io"
                    data-testid="audit-filter-actor"
                    className="h-[38px] w-full rounded-lg border border-[#292e3d] bg-[#0c111b] pl-9 pr-3 font-mono text-xs text-[#e2e8f0] placeholder:text-[#69778f] focus:border-[#00e599]/60 focus:outline-none focus:ring-1 focus:ring-[#00e599]"
                  />
                </div>
              </div>

              {/* Operation Filter */}
              <div className="xl:col-span-3">
                <label
                  htmlFor={operationInputId}
                  className="mb-1.5 block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#9aa8bf]"
                >
                  Operation
                </label>
                <div className="relative">
                  <Filter
                    className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[#69778f]"
                    aria-hidden="true"
                  />
                  <input
                    id={operationInputId}
                    list={operationListId}
                    type="search"
                    value={operationInput}
                    onChange={(event) => {
                      setOperationInput(event.target.value);
                      setPage(0);
                    }}
                    placeholder="e.g. tenant.settings.updated"
                    data-testid="audit-filter-operation"
                    className="h-[38px] w-full rounded-lg border border-[#292e3d] bg-[#0c111b] pl-9 pr-3 font-mono text-xs text-[#e2e8f0] placeholder:text-[#69778f] focus:border-[#00e599]/60 focus:outline-none focus:ring-1 focus:ring-[#00e599]"
                  />
                  <datalist id={operationListId}>
                    {COMMON_AUDIT_OPERATIONS.map((op) => (
                      <option key={op} value={op} />
                    ))}
                  </datalist>
                </div>
              </div>

              {/* Outcome Filter Pills */}
              <div className="xl:col-span-3">
                <span className="mb-1.5 block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#9aa8bf]">
                  Outcome
                </span>
                <div
                  role="group"
                  aria-label="Outcome filter"
                  className="grid h-[38px] grid-cols-3 gap-1 rounded-lg border border-[#292e3d] bg-[#0c111b] p-1"
                >
                  {(
                    [
                      { value: "", label: "All", testId: "audit-outcome-all" },
                      {
                        value: "ALLOWED",
                        label: "ALLOWED",
                        testId: "audit-outcome-allowed",
                      },
                      {
                        value: "DENIED",
                        label: "DENIED",
                        testId: "audit-outcome-denied",
                      },
                    ] as const
                  ).map((option) => {
                    const active = outcomeFilter === option.value;
                    return (
                      <button
                        key={option.label}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setOutcomeFilter(option.value);
                          setPage(0);
                        }}
                        data-testid={option.testId}
                        className={cn(
                          "rounded-md px-2 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] transition-colors",
                          active && option.value === "DENIED"
                            ? "bg-[#f87171]/20 text-[#f87171]"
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
              </div>

              {/* UTC Date Window */}
              <div className="grid grid-cols-2 gap-2 xl:col-span-3">
                <div>
                  <label
                    htmlFor={fromDateId}
                    className="mb-1.5 block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#9aa8bf]"
                  >
                    From (UTC)
                  </label>
                  <AuditDatePicker
                    id={fromDateId}
                    value={fromDate}
                    onChange={(nextIso) => {
                      setFromDate(nextIso);
                      setPage(0);
                    }}
                    ariaLabel="From date UTC"
                    testId="audit-filter-from-date"
                  />
                </div>
                <div>
                  <label
                    htmlFor={toDateId}
                    className="mb-1.5 block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#9aa8bf]"
                  >
                    To (UTC)
                  </label>
                  <AuditDatePicker
                    id={toDateId}
                    value={toDate}
                    onChange={(nextIso) => {
                      setToDate(nextIso);
                      setPage(0);
                    }}
                    ariaLabel="To date UTC"
                    testId="audit-filter-to-date"
                  />
                </div>
              </div>
            </div>

            {(hasActiveFilters || dateRangeInverted) && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#1e293b] pt-3">
                {dateRangeInverted ? (
                  <p
                    role="alert"
                    data-testid="audit-date-range-error"
                    className="inline-flex items-center gap-1.5 text-xs text-[#f87171]"
                  >
                    <AlertTriangle className="size-3.5" aria-hidden="true" />
                    <span>
                      Start date must be on or before end date to query audit
                      logs.
                    </span>
                  </p>
                ) : (
                  <span className="font-mono text-[0.6875rem] text-[#8998b0]">
                    Active filter query applied
                  </span>
                )}

                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={handleClearFilters}
                    data-testid="audit-clear-filters"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3 py-1.5 text-xs font-semibold text-[#cbd5e1] transition-colors hover:border-[#64748b]/60 hover:text-white"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                    <span>Clear Filters</span>
                  </button>
                )}
              </div>
            )}
          </section>

          {/* Main Data States */}
          {auditQuery.isPending && !auditQuery.data && !dateRangeInverted ? (
            <div
              data-testid="audit-loading-skeleton"
              aria-busy="true"
              className="space-y-3"
            >
              <div className="h-12 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
              <div className="h-72 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
            </div>
          ) : auditQuery.isError ? (
            <div
              role="alert"
              data-testid="audit-error-alert"
              className="rounded-xl border border-[#f87171]/40 bg-[#111522] p-5"
            >
              <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">
                Failed to load security audit logs
              </h2>
              <p className="mt-1 text-xs text-[#cbd5e1]">
                {auditQuery.error instanceof Error
                  ? auditQuery.error.message
                  : "Unexpected error querying /api/v1/audit-log."}
              </p>
              <button
                type="button"
                onClick={() => {
                  void auditQuery.refetch();
                }}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>Retry</span>
              </button>
            </div>
          ) : entries.length === 0 ? (
            <section
              data-testid="audit-empty-state"
              className="flex flex-col items-center rounded-xl border border-[#292e3d] bg-[#111522] px-8 py-12 text-center"
            >
              <span className="rounded border border-[#293651] bg-[#182033] px-2.5 py-1 font-mono text-[0.6875rem] font-semibold uppercase text-[#9aa8bf]">
                {page > 0 && totalCount > 0 && page >= totalPages
                  ? `Page ${page + 1} Out of Range`
                  : "No Matching Audit Events"}
              </span>
              <h2 className="mt-3 text-base font-semibold text-[#e0e4ef]">
                {page > 0 && totalCount > 0 && page >= totalPages
                  ? `Page ${page + 1} exceeds available results (${totalPages} ${totalPages === 1 ? "page" : "pages"})`
                  : hasActiveFilters
                    ? "No audit log entries match the active filters"
                    : "No security audit events recorded yet"}
              </h2>
              <p className="mt-1.5 max-w-[520px] text-xs leading-5 text-[#8998b0]">
                {page > 0 && totalCount > 0 && page >= totalPages
                  ? `Showing page ${page + 1} of ${totalPages}. Return to page 1 to inspect the ${totalCount} matching audit ${totalCount === 1 ? "event" : "events"}.`
                  : hasActiveFilters
                    ? "Adjust or clear your actor, operation, outcome, or UTC date filters to inspect recorded tenant events."
                    : "Tenant settings updates, RBAC denials, role mutations, and compliance events appear here automatically."}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {page > 0 && totalCount > 0 && page >= totalPages && (
                  <button
                    type="button"
                    data-testid="audit-return-page-1"
                    onClick={() => setPage(0)}
                    className="rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
                  >
                    Return to Page 1
                  </button>
                )}
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={handleClearFilters}
                    className={cn(
                      "rounded-lg px-4 py-2 text-xs font-semibold transition-colors",
                      page > 0 && totalCount > 0 && page >= totalPages
                        ? "border border-[#292e3d] bg-[#1d2230] text-[#cbd5e1] hover:border-[#64748b]/60 hover:text-white"
                        : "bg-[#16d99b] text-[#071b17] hover:bg-[#2aebb0]",
                    )}
                  >
                    Clear Filters
                  </button>
                )}
              </div>
            </section>
          ) : (
            <section className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
              {/* Semantic Responsive Scrollable Table Region */}
              <div
                tabIndex={0}
                role="region"
                aria-labelledby={tableCaptionId}
                className="max-h-[620px] overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <table
                  data-testid="audit-log-table"
                  className="w-full min-w-[880px] border-separate border-spacing-0 text-left"
                >
                  <caption id={tableCaptionId} className="sr-only">
                    Tenant security audit log entries
                  </caption>
                  <thead className="sticky top-0 z-10 bg-[#151a28]">
                    <tr className="border-b border-[#292e3d] font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#8998b0]">
                      <th
                        scope="col"
                        className="border-b border-[#292e3d] px-4 py-3"
                      >
                        Timestamp
                      </th>
                      <th
                        scope="col"
                        className="border-b border-[#292e3d] px-4 py-3"
                      >
                        Actor
                      </th>
                      <th
                        scope="col"
                        className="border-b border-[#292e3d] px-4 py-3"
                      >
                        Operation
                      </th>
                      <th
                        scope="col"
                        className="border-b border-[#292e3d] px-4 py-3"
                      >
                        Target
                      </th>
                      <th
                        scope="col"
                        className="border-b border-[#292e3d] px-4 py-3"
                      >
                        Outcome
                      </th>
                      <th
                        scope="col"
                        className="border-b border-[#292e3d] px-4 py-3 text-right"
                      >
                        Payload
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {entries.map((entry) => {
                      const isDenied = entry.outcome === "DENIED";
                      const hasDiffPayload =
                        entry.payload_before !== null ||
                        entry.payload_after !== null;

                      return (
                        <tr
                          key={entry.id}
                          data-testid={`audit-row-${entry.id}`}
                          onClick={() => {
                            if (window.getSelection()?.toString()) return;
                            setSelectedEntry(entry);
                          }}
                          className={cn(
                            "cursor-pointer transition-colors",
                            isDenied
                              ? "bg-[#f87171]/[0.04] hover:bg-[#f87171]/[0.09]"
                              : "hover:bg-[#191e2b]",
                          )}
                        >
                          <td className="border-b border-[#1e293b] px-4 py-3.5 align-top whitespace-nowrap">
                            <p className="font-mono text-xs text-[#e2e8f0]">
                              {formatAuditRelativeTime(entry.occurred_at)}
                            </p>
                            <p className="mt-0.5 font-mono text-[0.6875rem] text-[#8998b0]">
                              {formatAuditUtcTimestamp(entry.occurred_at)}
                            </p>
                          </td>

                          <td className="max-w-[230px] border-b border-[#1e293b] px-4 py-3.5 align-top">
                            <p
                              title={entry.actor}
                              className="truncate font-mono text-xs font-medium text-[#e2e8f0]"
                            >
                              {entry.actor}
                            </p>
                            <p className="mt-0.5 truncate text-[0.6875rem] text-[#8998b0]">
                              {entry.actor_name ?? entry.ip_address ?? "—"}
                            </p>
                          </td>

                          <td className="border-b border-[#1e293b] px-4 py-3.5 align-top">
                            <code className="rounded border border-[#292e3d] bg-[#0c111b] px-2 py-0.5 font-mono text-[0.71875rem] font-semibold text-[#36d5df]">
                              {entry.operation}
                            </code>
                            <p className="mt-1 font-mono text-[0.6875rem] uppercase text-[#8998b0]">
                              {entry.component} · {entry.severity}
                            </p>
                          </td>

                          <td className="max-w-[240px] border-b border-[#1e293b] px-4 py-3.5 align-top">
                            <p
                              title={entry.target}
                              className="truncate font-mono text-xs text-[#cbd5e1]"
                            >
                              {entry.target}
                            </p>
                            <p className="mt-0.5 font-mono text-[0.6875rem] text-[#69778f]">
                              {entry.entity_type}
                            </p>
                          </td>

                          <td className="border-b border-[#1e293b] px-4 py-3.5 align-top whitespace-nowrap">
                            <AuditOutcomeBadge
                              outcome={entry.outcome}
                              testId={`audit-outcome-badge-${entry.id}`}
                            />
                          </td>

                          <td className="border-b border-[#1e293b] px-4 py-3.5 text-right align-top whitespace-nowrap">
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                setSelectedEntry(entry);
                              }}
                              data-testid={`audit-inspect-${entry.id}`}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3 py-1.5 text-[0.6875rem] font-semibold text-[#00e599] transition-colors hover:border-[#00e599]/50 hover:bg-[#103c32]/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                            >
                              <Eye className="size-3.5" aria-hidden="true" />
                              <span>
                                {hasDiffPayload ? "Inspect Diff" : "Inspect"}
                              </span>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Pagination Footer */}
              <div
                data-testid="audit-pagination"
                className="flex flex-wrap items-center justify-between gap-3 border-t border-[#292e3d] bg-[#151a28] px-4 py-3"
              >
                <p className="font-mono text-[0.6875rem] text-[#9aa8bf]">
                  Showing {rangeStart}–{rangeEnd} of {totalCount}{" "}
                  {totalCount === 1 ? "entry" : "entries"}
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
                          setPageSize(Number(event.target.value));
                          setPage(0);
                        }}
                        data-testid="audit-page-size"
                        style={{ backgroundImage: "none" }}
                        className="h-[32px] min-w-[68px] cursor-pointer appearance-none rounded-md border border-[#292e3d] bg-[#0c111b] py-0 pl-3 pr-8 font-mono text-xs text-[#e2e8f0] [color-scheme:dark] focus:border-[#00e599] focus:outline-none focus:ring-1 focus:ring-[#00e599]"
                      >
                        {AUDIT_LOG_PAGE_SIZE_OPTIONS.map((opt) => (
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
                      onClick={() => setPage((p) => Math.max(0, p - 1))}
                      disabled={page <= 0}
                      data-testid="audit-page-prev"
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
                      onClick={() =>
                        setPage((p) => (p + 1 < totalPages ? p + 1 : p))
                      }
                      disabled={page + 1 >= totalPages}
                      data-testid="audit-page-next"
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

      <AuditDetailDrawer
        entry={selectedEntry}
        open={selectedEntry !== null}
        onClose={() => setSelectedEntry(null)}
      />
    </>
  );
}
