import { compareStreamIds } from "@/lib/stream-seq";
import type {
  RiskAlert,
  RiskCounts,
  RiskDetectedEvent,
  RiskEventDetail,
  RiskFilters,
  RiskSeverityLevel,
  RiskSnapshotInput,
  RiskStreamEventLike,
} from "@/types/risks-alerts";

export const RISK_DETECTED_EVENT_TYPE = "risk.detected";

/** Backend `MAX_ACTIVE_RISKS`: each snapshot returns at most this many risks. */
export const SNAPSHOT_RISK_LIMIT = 100;

export const SEVERITY_LEVELS: readonly RiskSeverityLevel[] = [
  "CRITICAL",
  "HIGH",
  "MEDIUM",
  "LOW",
];

export const SEVERITY_LABELS: Record<RiskSeverityLevel, string> = {
  CRITICAL: "Critical",
  HIGH: "High",
  MEDIUM: "Medium",
  LOW: "Low",
};

export const DEFAULT_RISK_FILTERS: RiskFilters = {
  search: "",
  severity: "ALL",
  projectId: "ALL",
  status: "OPEN",
};

const ACTIVE_STATUSES = new Set(["OPEN", "ACKNOWLEDGED"]);
const MAX_DETAIL_TITLE_LENGTH = 120;

export function normalizeSeverity(raw: string): RiskSeverityLevel | null {
  const value = raw.trim().toUpperCase();
  return (SEVERITY_LEVELS as readonly string[]).includes(value)
    ? (value as RiskSeverityLevel)
    : null;
}

export function normalizeStatus(raw: string): string {
  return raw.trim().toUpperCase();
}

export function isActiveRiskStatus(status: string): boolean {
  return ACTIVE_STATUSES.has(normalizeStatus(status));
}

export function isOpenRisk(alert: Pick<RiskAlert, "status">): boolean {
  return normalizeStatus(alert.status) === "OPEN";
}

/** Figma wording: an OPEN risk is "Unacknowledged". */
export function formatStatusLabel(status: string): string {
  const normalized = normalizeStatus(status);
  if (normalized === "OPEN") return "UNACKNOWLEDGED";
  return normalized || "UNKNOWN";
}

function compareCreatedAtDesc(a: RiskAlert, b: RiskAlert): number {
  const aTime = Date.parse(a.created_at);
  const bTime = Date.parse(b.created_at);
  const safeA = Number.isNaN(aTime) ? 0 : aTime;
  const safeB = Number.isNaN(bTime) ? 0 : bTime;
  if (safeA !== safeB) return safeB - safeA;
  return a.id.localeCompare(b.id);
}

/**
 * Flattens per-project snapshots into one active-risk list. Risks are
 * de-duplicated by id (a risk id is a server-generated UUID, equal to
 * `data.risk_id` in stream events), resolved risks are dropped, and the newest
 * alert comes first.
 */
export function buildRiskAlerts(snapshots: RiskSnapshotInput[]): RiskAlert[] {
  const byId = new Map<string, RiskAlert>();

  for (const snapshot of snapshots) {
    for (const risk of snapshot.risks) {
      if (!isActiveRiskStatus(risk.status)) continue;
      byId.set(risk.id, {
        ...risk,
        projectId: snapshot.projectId,
        projectName: snapshot.projectName,
      });
    }
  }

  return [...byId.values()].sort(compareCreatedAtDesc);
}

export function countRisks(
  alerts: ReadonlyArray<Pick<RiskAlert, "severity" | "status">>,
): RiskCounts {
  const counts: RiskCounts = {
    active: 0,
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
  };

  for (const alert of alerts) {
    if (!isActiveRiskStatus(alert.status)) continue;
    counts.active += 1;
    const level = normalizeSeverity(alert.severity);
    if (level) counts[level] += 1;
  }

  return counts;
}

export function countOpenAlerts(
  alerts: ReadonlyArray<Pick<RiskAlert, "status">>,
): number {
  return alerts.filter(isOpenRisk).length;
}

export function formatRiskTypeLabel(type: string): string {
  switch (type.trim().toUpperCase()) {
    case "STALE_PR":
      return "Stale pull request";
    case "INCIDENT_SPIKE":
      return "Incident spike";
    default:
      return humanizeToken(type);
  }
}

export function humanizeToken(raw: string): string {
  const words = raw
    .trim()
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "Unknown";
  const sentence = words.join(" ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export function formatSubject(
  alert: Pick<RiskAlert, "subject_type" | "subject_id">,
): string {
  return `${humanizeToken(alert.subject_type)} · ${alert.subject_id}`;
}

/** Short, display-only handle derived from the real risk UUID. */
export function formatShortRiskId(riskId: string): string {
  return `RISK-${riskId.replace(/-/g, "").slice(0, 8).toUpperCase()}`;
}

function matchesSearch(alert: RiskAlert, query: string): boolean {
  const haystack = [
    formatRiskTypeLabel(alert.type),
    alert.type,
    alert.projectName ?? "",
    alert.subject_type,
    alert.subject_id,
    alert.id,
    alert.severity,
    formatStatusLabel(alert.status),
  ]
    .join(" ")
    .toLowerCase();

  return haystack.includes(query);
}

export function filterRiskAlerts(
  alerts: readonly RiskAlert[],
  filters: RiskFilters,
): RiskAlert[] {
  const query = filters.search.trim().toLowerCase();

  return alerts.filter((alert) => {
    if (
      filters.severity !== "ALL" &&
      normalizeSeverity(alert.severity) !== filters.severity
    ) {
      return false;
    }
    if (filters.projectId !== "ALL" && alert.projectId !== filters.projectId) {
      return false;
    }
    if (
      filters.status !== "ALL" &&
      normalizeStatus(alert.status) !== filters.status
    ) {
      return false;
    }
    if (query && !matchesSearch(alert, query)) {
      return false;
    }
    return true;
  });
}

/** True when any filter differs from the defaults (OPEN status is the default). */
export function hasActiveFilters(filters: RiskFilters): boolean {
  return (
    filters.search.trim() !== "" ||
    filters.severity !== DEFAULT_RISK_FILTERS.severity ||
    filters.projectId !== DEFAULT_RISK_FILTERS.projectId ||
    filters.status !== DEFAULT_RISK_FILTERS.status
  );
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readId(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function readIso(value: unknown): string | null {
  return typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? value
    : null;
}

function readTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > MAX_DETAIL_TITLE_LENGTH
    ? `${trimmed.slice(0, MAX_DETAIL_TITLE_LENGTH - 1)}…`
    : trimmed;
}

function parseEventDetail(
  riskType: string,
  data: Record<string, unknown>,
): RiskEventDetail | null {
  switch (riskType.trim().toUpperCase()) {
    case "STALE_PR":
      return {
        kind: "stale_pr",
        prNumber: readNumber(data.external_pr_number),
        prTitle: readTitle(data.pr_title),
        idleHours: readNumber(data.idle_hours),
        repositoryId: readId(data.repository_id),
        thresholdHours: readNumber(data.threshold_hours),
        lastActivityAt: readIso(data.last_activity_at),
      };
    case "INCIDENT_SPIKE":
      return {
        kind: "incident_spike",
        incidentCount: readNumber(data.incident_count),
        windowMinutes: readNumber(data.window_minutes),
        thresholdCount: readNumber(data.threshold_count),
        windowStart: readIso(data.window_start),
      };
    default:
      return null;
  }
}

/**
 * Extracts the risk identity (and the real payload details) from a
 * `risk.detected` stream event. Returns null for every other event type or a
 * malformed payload so unrelated events never touch alert-specific UI.
 */
export function parseRiskDetectedEvent(
  event: RiskStreamEventLike,
): RiskDetectedEvent | null {
  if (event.event_type !== RISK_DETECTED_EVENT_TYPE) return null;
  if (typeof event.seq !== "string" || event.seq.length === 0) return null;

  const data = event.data;
  if (!data || typeof data !== "object") return null;

  const riskId = data.risk_id;
  const projectId = event.project_id ?? data.project_id;

  if (typeof riskId !== "string" || riskId.length === 0) return null;
  if (typeof projectId !== "string" || projectId.length === 0) return null;

  const riskType = typeof data.risk_type === "string" ? data.risk_type : "";
  const severity = typeof data.severity === "string" ? data.severity : "";

  if (!riskType || !severity) return null;

  return {
    seq: event.seq,
    riskId,
    projectId,
    riskType,
    severity,
    subjectType: typeof data.subject_type === "string" ? data.subject_type : "",
    subjectId: typeof data.subject_id === "string" ? data.subject_id : "",
    detail: parseEventDetail(riskType, data),
  };
}

export interface ToastDecisionInput {
  /** Stream id of the event being evaluated. */
  seq: string;
  riskId: string;
  /**
   * Earliest snapshot `last_seq` captured when the page loaded. Every event at
   * or before it is already reflected in all loaded snapshots.
   */
  floorSeq: string | null;
  /** Risk ids already present in the loaded feed. */
  knownRiskIds: ReadonlySet<string>;
  /** Risk ids that already produced a toast in this session. */
  toastedRiskIds: ReadonlySet<string>;
}

/**
 * Decides whether an event is genuinely new to the user, using stream sequence
 * semantics (not timestamps):
 *  - events at or before the snapshot floor are history;
 *  - a risk already in a loaded snapshot is a replay of known state;
 *  - one toast per risk id.
 * Without a floor the event cannot be proven new, so no toast is shown.
 */
export function shouldToastRiskEvent(input: ToastDecisionInput): boolean {
  if (!input.floorSeq) return false;
  if (input.toastedRiskIds.has(input.riskId)) return false;
  if (input.knownRiskIds.has(input.riskId)) return false;

  try {
    return compareStreamIds(input.seq, input.floorSeq) > 0;
  } catch {
    return false;
  }
}

function formatHours(hours: number): string {
  const rounded = Math.round(hours * 10) / 10;
  return `${rounded}h`;
}

/** One human line built only from validated live-event payload fields. */
export function describeRiskEventDetail(
  detail: RiskEventDetail | null,
): string | null {
  if (!detail) return null;

  if (detail.kind === "stale_pr") {
    const parts: string[] = [];
    if (detail.prNumber !== null) parts.push(`PR #${detail.prNumber}`);
    if (detail.prTitle) parts.push(detail.prTitle);
    const head = parts.join(" · ");
    const idle =
      detail.idleHours !== null ? `idle ${formatHours(detail.idleHours)}` : "";
    return [head, idle].filter(Boolean).join(" — ") || null;
  }

  if (detail.incidentCount !== null) {
    const noun = detail.incidentCount === 1 ? "incident" : "incidents";
    return detail.windowMinutes !== null
      ? `${detail.incidentCount} ${noun} in ${detail.windowMinutes} min`
      : `${detail.incidentCount} ${noun}`;
  }

  return null;
}

/** Header/sidebar badge text; caps so it never overflows small controls. */
export function formatBadgeCount(count: number): string {
  return count > 9 ? "9+" : String(count);
}

export function formatRiskTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Unknown time";
  return parsed.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
