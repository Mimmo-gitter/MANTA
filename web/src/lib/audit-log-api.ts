import { apiRequest, isApiHttpError } from "@/lib/api-client";
import type {
  AuditLogEntry,
  AuditLogListResponse,
  AuditLogQueryParams,
  AuditLogWindowSummary,
  AuditOutcome,
  AuditPayloadDiffRow,
  AuditPayloadDiffSummary,
} from "@/types/audit-log";

export const AUDIT_LOG_DEFAULT_LIMIT = 25;
export const AUDIT_LOG_PAGE_SIZE_OPTIONS = [5, 10, 25, 50, 100] as const;
export const AUDIT_LOG_MAX_API_LIMIT = 200;
export const AUDIT_LOG_CSV_MAX_ROWS = 2000;

export const COMMON_AUDIT_OPERATIONS = [
  "member.role.changed",
  "member.removed",
  "adr.approved",
  "adr.rejected",
  "adr.published_global",
  "risk.acknowledged",
  "rbac.denied",
  "tenant.settings.updated",
  "compliance.contributor.anonymized",
] as const;

export const AUDIT_LOG_CSV_COLUMNS = [
  "id",
  "occurred_at",
  "outcome",
  "severity",
  "component",
  "actor",
  "actor_name",
  "operation",
  "entity_type",
  "entity_id",
  "target",
  "ip_address",
  "trace_id",
  "payload_before",
  "payload_after",
] as const;

const DATE_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FORMULA_PREFIX = /^[=+\-@\t\r]/;
const MAX_DIFF_DEPTH = 8;

export const ENGLISH_MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

export const ENGLISH_WEEKDAY_SHORT = [
  "Mo",
  "Tu",
  "We",
  "Th",
  "Fr",
  "Sa",
  "Su",
] as const;

export interface IsoDateParts {
  year: number;
  month: number;
  day: number;
}

export interface CalendarGridCell {
  iso: string;
  day: number;
  inCurrentMonth: boolean;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Build URL query string for GET /api/v1/audit-log matching backend parameter bounds. */
export function buildAuditLogQueryString(params?: AuditLogQueryParams): string {
  if (!params) return "";
  const searchParams = new URLSearchParams();

  const actor = typeof params.actor === "string" ? params.actor.trim() : "";
  if (actor) searchParams.set("actor", actor);

  const operation =
    typeof params.operation === "string" ? params.operation.trim() : "";
  if (operation) searchParams.set("operation", operation);

  if (params.outcome === "ALLOWED" || params.outcome === "DENIED") {
    searchParams.set("outcome", params.outcome);
  }

  const fromDate =
    typeof params.from_date === "string" ? params.from_date.trim() : "";
  if (fromDate) searchParams.set("from_date", fromDate);

  const toDate = typeof params.to_date === "string" ? params.to_date.trim() : "";
  if (toDate) searchParams.set("to_date", toDate);

  if (typeof params.limit === "number") {
    searchParams.set(
      "limit",
      String(clampInt(params.limit, 1, AUDIT_LOG_MAX_API_LIMIT)),
    );
  }

  if (typeof params.offset === "number") {
    searchParams.set(
      "offset",
      String(clampInt(params.offset, 0, Number.MAX_SAFE_INTEGER)),
    );
  }

  const qs = searchParams.toString();
  return qs ? `?${qs}` : "";
}

/** Fetch paginated tenant-scoped security audit entries from GET /api/v1/audit-log. */
export async function listAuditLogEntries(
  params?: AuditLogQueryParams,
): Promise<AuditLogListResponse> {
  return apiRequest<AuditLogListResponse>(
    `/api/v1/audit-log${buildAuditLogQueryString(params)}`,
    { method: "GET" },
  );
}

/** Page through matching audit entries up to maxRows for client-side CSV export. */
export async function fetchAllFilteredAuditLogs(
  params?: Omit<AuditLogQueryParams, "limit" | "offset">,
  maxRows = AUDIT_LOG_CSV_MAX_ROWS,
): Promise<{ items: AuditLogEntry[]; total: number; truncated: boolean }> {
  const safeMaxRows = Math.max(1, Math.trunc(maxRows));
  const collected: AuditLogEntry[] = [];
  let offset = 0;
  let total = 0;

  while (collected.length < safeMaxRows) {
    const remaining = safeMaxRows - collected.length;
    const pageLimit = Math.min(AUDIT_LOG_MAX_API_LIMIT, remaining);
    const page = await listAuditLogEntries({
      ...params,
      limit: pageLimit,
      offset,
    });

    total = page.total;
    if (page.items.length === 0) {
      break;
    }

    collected.push(...page.items);
    offset += page.items.length;

    if (collected.length >= total) {
      break;
    }
  }

  return {
    items: collected,
    total,
    truncated: total > collected.length,
  };
}

/** Return true when error is an HTTP 403 Forbidden response from the backend API. */
export function isAuditForbiddenError(error: unknown): boolean {
  return isApiHttpError(error) && error.status === 403;
}

/** Parse and validate a YYYY-MM-DD calendar date via UTC bounds, returning parts or null. */
export function parseIsoDateParts(value: string): IsoDateParts | null {
  const match = DATE_INPUT_RE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/** Return today's date in UTC as YYYY-MM-DD. */
export function getTodayUtcDateString(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Build a 42-cell Monday-first calendar grid for a UTC year and 0-based monthIndex. */
export function buildUtcCalendarGrid(
  year: number,
  monthIndex: number,
): CalendarGridCell[] {
  const firstOfMonth = new Date(Date.UTC(year, monthIndex, 1));
  const normalizedYear = firstOfMonth.getUTCFullYear();
  const normalizedMonth = firstOfMonth.getUTCMonth();
  const mondayFirstOffset = (firstOfMonth.getUTCDay() + 6) % 7;

  const cells: CalendarGridCell[] = [];
  for (let idx = 0; idx < 42; idx += 1) {
    const dayNumber = 1 - mondayFirstOffset + idx;
    const cellDate = new Date(
      Date.UTC(normalizedYear, normalizedMonth, dayNumber),
    );
    cells.push({
      iso: getTodayUtcDateString(cellDate),
      day: cellDate.getUTCDate(),
      inCurrentMonth: cellDate.getUTCMonth() === normalizedMonth,
    });
  }
  return cells;
}

function isValidCalendarDate(dateInput: string): boolean {
  return parseIsoDateParts(dateInput) !== null;
}

/** Convert a YYYY-MM-DD date input to an inclusive UTC ISO boundary timestamp. */
export function toUtcDateBoundary(
  dateInput: string,
  boundary: "start" | "end",
): string | undefined {
  const clean = dateInput.trim();
  if (!isValidCalendarDate(clean)) return undefined;
  return boundary === "start"
    ? `${clean}T00:00:00.000Z`
    : `${clean}T23:59:59.999Z`;
}

/** Return true when both date inputs are valid YYYY-MM-DD strings with fromDate > toDate. */
export function isDateRangeInverted(fromDate: string, toDate: string): boolean {
  const cleanFrom = fromDate.trim();
  const cleanTo = toDate.trim();
  if (!isValidCalendarDate(cleanFrom) || !isValidCalendarDate(cleanTo)) {
    return false;
  }
  return cleanFrom > cleanTo;
}

/** Format an ISO-8601 timestamp as YYYY-MM-DD HH:mm:ss UTC. */
export function formatAuditUtcTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "—";
  const year = parsed.getUTCFullYear();
  const month = String(parsed.getUTCMonth() + 1).padStart(2, "0");
  const day = String(parsed.getUTCDate()).padStart(2, "0");
  const hours = String(parsed.getUTCHours()).padStart(2, "0");
  const minutes = String(parsed.getUTCMinutes()).padStart(2, "0");
  const seconds = String(parsed.getUTCSeconds()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} UTC`;
}

/** Format a compact relative age label for audit table rows, falling back to UTC after 30 days. */
export function formatAuditRelativeTime(
  iso?: string | null,
  nowMs = Date.now(),
): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "—";

  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed.getTime()) / 1000));
  if (diffSeconds < 60) return "Just now";
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return formatAuditUtcTimestamp(iso);
}

/** Compute summary KPI counts from the current page items and total backend match count. */
export function computeAuditWindowSummary(
  items: readonly AuditLogEntry[],
  total: number,
): AuditLogWindowSummary {
  let allowedInView = 0;
  let deniedInView = 0;
  const actors = new Set<string>();

  for (const item of items) {
    if (item.outcome === "DENIED") {
      deniedInView += 1;
    } else {
      allowedInView += 1;
    }
    const actorNorm = item.actor.trim().toLowerCase();
    if (actorNorm) {
      actors.add(actorNorm);
    }
  }

  return {
    totalMatching: Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : 0,
    shownCount: items.length,
    allowedInView,
    deniedInView,
    uniqueActorsInView: actors.size,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function flattenObjectPaths(
  input: Record<string, unknown> | null | undefined,
  prefix = "",
  depth = 0,
  out = new Map<string, unknown>(),
): Map<string, unknown> {
  if (!input) return out;
  for (const key of Object.keys(input)) {
    const nextPath = prefix ? `${prefix}.${key}` : key;
    const val = input[key];
    if (
      isPlainObject(val) &&
      depth < MAX_DIFF_DEPTH &&
      Object.keys(val).length > 0
    ) {
      flattenObjectPaths(val, nextPath, depth + 1, out);
    } else {
      out.set(nextPath, val);
    }
  }
  return out;
}

function canonicalSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalSortValue);
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalSortValue(value[key]);
    }
    return sorted;
  }
  return value;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "__undefined__";
  return JSON.stringify(canonicalSortValue(value));
}

/** Compute deterministic dot-path before/after diff rows across two JSON payloads. */
export function computeAuditPayloadDiff(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
): AuditPayloadDiffSummary {
  const hasBefore = before !== null && before !== undefined;
  const hasAfter = after !== null && after !== undefined;

  if (!hasBefore && !hasAfter) {
    return {
      rows: [],
      addedCount: 0,
      removedCount: 0,
      changedCount: 0,
      unchangedCount: 0,
      hasAnyPayload: false,
    };
  }

  const beforeMap = flattenObjectPaths(before);
  const afterMap = flattenObjectPaths(after);
  const allPaths = Array.from(
    new Set([...beforeMap.keys(), ...afterMap.keys()]),
  ).sort((a, b) => a.localeCompare(b));

  const rows: AuditPayloadDiffRow[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let changedCount = 0;
  let unchangedCount = 0;

  for (const path of allPaths) {
    const inBefore = beforeMap.has(path);
    const inAfter = afterMap.has(path);
    const beforeValue = beforeMap.get(path);
    const afterValue = afterMap.get(path);

    if (!inBefore && inAfter) {
      addedCount += 1;
      rows.push({ path, status: "added", beforeValue: undefined, afterValue });
    } else if (inBefore && !inAfter) {
      removedCount += 1;
      rows.push({ path, status: "removed", beforeValue, afterValue: undefined });
    } else if (stableStringify(beforeValue) !== stableStringify(afterValue)) {
      changedCount += 1;
      rows.push({ path, status: "changed", beforeValue, afterValue });
    } else {
      unchangedCount += 1;
      rows.push({ path, status: "unchanged", beforeValue, afterValue });
    }
  }

  return {
    rows,
    addedCount,
    removedCount,
    changedCount,
    unchangedCount,
    hasAnyPayload: true,
  };
}

/** Format an arbitrary JSON value for display inside the audit diff inspector. */
export function formatAuditJsonValue(value: unknown): string {
  if (value === undefined) return "—";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value, null, 2);
}

/** Guard against spreadsheet formula injection and apply RFC 4180 CSV cell quoting. */
export function escapeAuditCsvCell(value: string): string {
  const guarded = FORMULA_PREFIX.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(guarded)) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }
  return guarded;
}

function serializePayloadCsvCell(
  payload: Record<string, unknown> | null | undefined,
): string {
  if (!payload) return "";
  return JSON.stringify(payload);
}

/** Build an RFC 4180 CSV string with formula-injection protection for audit entries. */
export function buildAuditLogCsv(entries: readonly AuditLogEntry[]): string {
  const rows: string[][] = [
    [...AUDIT_LOG_CSV_COLUMNS],
    ...entries.map((entry) => [
      entry.id,
      entry.occurred_at,
      entry.outcome,
      entry.severity,
      entry.component,
      entry.actor,
      entry.actor_name ?? "",
      entry.operation,
      entry.entity_type,
      entry.entity_id,
      entry.target,
      entry.ip_address ?? "",
      entry.trace_id ?? "",
      serializePayloadCsvCell(entry.payload_before),
      serializePayloadCsvCell(entry.payload_after),
    ]),
  ];

  return rows.map((row) => row.map(escapeAuditCsvCell).join(",")).join("\r\n");
}

/** Build the UTC date-stamped CSV download filename. */
export function buildAuditLogCsvFilename(now: Date = new Date()): string {
  return `manta-audit-log-${getTodayUtcDateString(now)}.csv`;
}

/** Trigger a UTF-8 BOM CSV file download in browser contexts. */
export function downloadAuditLogCsv(
  entries: readonly AuditLogEntry[],
  now: Date = new Date(),
): void {
  const blob = new Blob([`\uFEFF${buildAuditLogCsv(entries)}`], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");

  anchor.href = url;
  anchor.download = buildAuditLogCsvFilename(now);
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function isValidOutcomeFilter(value: string): value is AuditOutcome {
  return value === "ALLOWED" || value === "DENIED";
}
