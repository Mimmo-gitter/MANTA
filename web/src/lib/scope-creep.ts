/**
 * Pure presentation helpers for the Scope Creep page (no React, unit-tested).
 */
import type {
  DiffSegment,
  ScopeAlertListItem,
  ScopeAlertFilters,
  ScopeAlertListResponse,
  ScopeFacetSprint,
  ScopeReviewStatus,
  ScopeSeverity,
  ScopeVerdict,
  Stage2Status,
} from "@/types/scope-creep";

export const SCOPE_EVENT_PREFIX = "scope_creep.";

const pad = (value: number) => String(value).padStart(2, "0");

function parse(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "12-09 11:42" (UTC), as in the alerts table. */
export function formatTableTimestamp(iso: string | null | undefined): string {
  const d = parse(iso);
  if (!d) return "—";
  return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** "2026-12-09 11:42 UTC" */
export function formatUtcTimestamp(iso: string | null | undefined): string {
  const d = parse(iso);
  if (!d) return "—";
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "14:28" (UTC) */
export function formatUtcTime(iso: string | null | undefined): string {
  const d = parse(iso);
  if (!d) return "—";
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function shortHash(hash: string | null | undefined): string {
  return hash ? `sha256:${hash.slice(0, 8)}` : "—";
}

export const SEVERITY_PRIORITY: Record<ScopeSeverity, string> = {
  CRITICAL: "P1",
  HIGH: "P2",
  NONE: "NONE",
};

export function severityTitle(severity: ScopeSeverity): string {
  return severity.charAt(0) + severity.slice(1).toLowerCase();
}

export const REVIEW_STATUS_LABELS: Record<ScopeReviewStatus, string> = {
  PENDING_REVIEW: "Pending Review",
  REVIEWED: "Reviewed",
  NOT_REQUIRED: "No Action Needed",
};

export const STAGE2_VIEW_TABS: readonly {
  value: Stage2Status;
  label: string;
}[] = [
  { value: "COMPLETED", label: "Completed" },
  { value: "NOT_TRIGGERED", label: "Not Triggered" },
  { value: "TIMED_OUT", label: "Timed Out" },
  { value: "FAILED", label: "Failed" },
  { value: "MALFORMED_AC", label: "Malformed AC" },
  { value: "EMPTY", label: "Empty" },
] as const;

/** Use the live project sprint feed when it disagrees with a cached alert row. */
export function reconcileAlertSprintStates(
  alerts: ScopeAlertListItem[],
  sprints: ScopeFacetSprint[],
): ScopeAlertListItem[] {
  const states = new Map(sprints.map((sprint) => [sprint.id, sprint.state.toLowerCase()]));
  return alerts.map((alert) => {
    const state = alert.sprint_id ? states.get(alert.sprint_id) : undefined;
    return state ? { ...alert, sprint_state: state } : alert;
  });
}

export function llmLabel(aiMode: string | null | undefined): string {
  return aiMode === "local_only" ? "Local LLM" : "ZDR LLM";
}

export type Stage2Tone =
  | "success"
  | "info"
  | "warning"
  | "danger"
  | "neutral"
  | "progress";

export interface Stage2Presentation {
  badge: string;
  tone: Stage2Tone;
  /** Null for COMPLETED (rendered from the verdict instead). */
  title: string | null;
  body: string | null;
}

export function describeStage2(
  status: Stage2Status,
  reasonCode: string | null,
): Stage2Presentation {
  switch (status) {
    case "COMPLETED":
      return { badge: "COMPLETED", tone: "success", title: null, body: null };
    case "NOT_TRIGGERED":
      return {
        badge: "NOT TRIGGERED",
        tone: "info",
        title: "Semantic evaluation was not required.",
        body:
          reasonCode === "OUTSIDE_ACTIVE_SPRINT"
            ? "The issue was not in an active sprint when its acceptance criteria changed, so scope creep verification does not apply."
            : reasonCode === "LEGACY_PRE_STAGE2"
              ? "This change was recorded before semantic verification was enabled. Review the deterministic lexical analysis results."
              : "Stage 1 deterministic lexical analysis did not identify changes requiring semantic verification.",
      };
    case "TIMED_OUT":
      return {
        badge: "TIMED OUT",
        tone: "warning",
        title:
          "Semantic evaluation unavailable. Showing deterministic lexical analysis results.",
        body: "The LLM verification did not respond within the configured time limit. Deterministic lexical analysis results are still available.",
      };
    case "FAILED":
      return {
        badge: "FAILED",
        tone: "danger",
        title: "Semantic evaluation failed.",
        body:
          reasonCode === "ZDR_POLICY_BLOCKED"
            ? "The request was blocked by the tenant's Zero Data Retention AI policy. Review the deterministic lexical analysis results."
            : reasonCode === "AI_NOT_CONFIGURED"
              ? "No AI provider is configured for this workspace. Review the deterministic lexical analysis results."
              : "The semantic verification process could not be completed. Review the deterministic lexical analysis results.",
      };
    case "MALFORMED_AC":
      return {
        badge: "MALFORMED AC",
        tone: "warning",
        title: "Acceptance Criteria could not be processed.",
        body: "The provided Acceptance Criteria contain malformed or invalid content. Semantic evaluation cannot proceed until the input is corrected.",
      };
    case "EMPTY":
      return {
        badge: "EMPTY",
        tone: "neutral",
        title: "No Acceptance Criteria available.",
        body: "Semantic evaluation requires Acceptance Criteria text. No analysis result is available for this item.",
      };
    case "PENDING":
    case "IN_PROGRESS":
      return {
        badge: "IN PROGRESS",
        tone: "progress",
        title: "Semantic evaluation in progress.",
        body: "The targeted LLM verifier is evaluating this change. Deterministic lexical analysis results are shown in the meantime.",
      };
  }
}

export function verdictHeadline(
  verdict: ScopeVerdict,
  reviewed: boolean,
): string {
  if (verdict === "POSSIBLE_SCOPE_CHANGE") {
    return reviewed
      ? "POSSIBLE_SCOPE_CHANGE — Examined by Human Reviewer"
      : "POSSIBLE_SCOPE_CHANGE — Human Review Required";
  }
  if (verdict === "NO_SCOPE_CHANGE") {
    return "NO_SCOPE_CHANGE — No Scope Expansion Detected";
  }
  return "NOT_APPLICABLE — Outside Active Sprint";
}

export interface KpiBadge {
  label: string;
  tone: "cyan" | "yellow" | "red" | "green" | "neutral";
}

export function kpiBadges(
  summary: ScopeAlertListResponse["summary"],
  isLive: boolean,
): {
  total: KpiBadge;
  potential: KpiBadge;
  critical: KpiBadge;
  awaiting: KpiBadge;
} {
  return {
    total: isLive
      ? { label: "LIVE", tone: "cyan" }
      : { label: "LOADED", tone: "neutral" },
    potential:
      summary.potential_scope_changes > 0
        ? { label: "POSSIBLE", tone: "yellow" }
        : { label: "NONE", tone: "neutral" },
    critical:
      summary.critical_changes > 0
        ? { label: "P1 RISK", tone: "red" }
        : { label: "P1 RISK", tone: "neutral" },
    awaiting:
      summary.awaiting_review > 0
        ? { label: "PENDING", tone: "yellow" }
        : { label: "CLEAR", tone: "green" },
  };
}

export function sprintTriggerText(
  sprint: string,
  sprints: ScopeFacetSprint[],
): string {
  if (sprint === "all") return "All sprints";
  if (sprint === "active") {
    const names = [
      ...new Set(
        sprints.filter((s) => s.state === "active").map((s) => s.name),
      ),
    ];
    return names.length === 1 ? `${names[0]} (Active)` : "Active sprints";
  }
  const match = sprints.find((s) => s.id === sprint);
  if (!match) return "Selected sprint";
  return match.state === "active" ? `${match.name} (Active)` : match.name;
}

export function hasTableFilters(filters: ScopeAlertFilters): boolean {
  return (
    filters.search.trim() !== "" ||
    filters.severity !== "ALL" ||
    filters.reviewStatus !== "ALL" ||
    filters.stage2Status !== "ALL"
  );
}

export function isScopeCreepEvent(
  eventType: string | null | undefined,
): boolean {
  return (
    typeof eventType === "string" && eventType.startsWith(SCOPE_EVENT_PREFIX)
  );
}

export interface ReasonPart {
  text: string;
  tone: "plain" | "removed" | "added";
}

/** Highlight words of the LLM/lexical reason that were removed/added in the AC diff. */
export function highlightReason(
  reason: string,
  original: DiffSegment[],
  modified: DiffSegment[],
): ReasonPart[] {
  const words = (segments: DiffSegment[], op: DiffSegment["op"]) =>
    new Set(
      segments
        .filter((s) => s.op === op)
        .flatMap((s) => s.text.split(/\s+/))
        .map((w) => w.toLowerCase().replace(/[^a-z0-9%.-]/g, ""))
        .filter((w) => w.length > 0),
    );
  const removed = words(original, "removed");
  const added = words(modified, "added");
  const parts: ReasonPart[] = [];
  for (const token of reason.split(/(\s+)/)) {
    const key = token.toLowerCase().replace(/[^a-z0-9%.-]/g, "");
    const tone: ReasonPart["tone"] = removed.has(key)
      ? "removed"
      : added.has(key)
        ? "added"
        : "plain";
    const last = parts[parts.length - 1];
    if (last && last.tone === tone) last.text += token;
    else parts.push({ text: token, tone });
  }
  return parts;
}

export function pageLabel(
  data: Pick<ScopeAlertListResponse, "page" | "pages">,
): string {
  return data.pages === 0 ? "0 / 0" : `${data.page} / ${data.pages}`;
}
