import { apiRequest, isApiHttpError } from "@/lib/api-client";
import { listProjects } from "@/lib/projects-api";
import { fetchProjectSprintsFromApi } from "@/lib/sprint-wip/sprint-wip-api";
import { reconcileAlertSprintStates } from "@/lib/scope-creep";
import type { ProjectItem } from "@/types/project";
import type {
  AcceptanceCriteriaSide,
  DiffSegment,
  ScopeAlertDetail,
  ScopeAlertFilters,
  ScopeAlertHistoryResponse,
  ScopeAlertListItem,
  ScopeAlertListResponse,
  ScopeFacetSprint,
  ScopeReviewResponse,
  Stage1Check,
  Stage2Status,
} from "@/types/scope-creep";

export const SCOPE_ALERTS_PAGE_SIZE = 10;
export const SCOPE_SEARCH_MAX_LENGTH = 120;

export const DEFAULT_SCOPE_FILTERS: ScopeAlertFilters = {
  projectId: "ALL",
  sprint: "active",
  period: "7d",
  severity: "ALL",
  reviewStatus: "ALL",
  stage2Status: "ALL",
  search: "",
  page: 1,
};

interface BackendAlert {
  requirement_change_id: string;
  risk_id: string;
  issue_id: string;
  issue_key: string;
  issue_title: string;
  project_id: string;
  project_name: string;
  sprint_id: string | null;
  sprint_name: string | null;
  sprint_state: string | null;
  changed_at: string;
  detected_at: string;
  severity: string;
  status: string;
  reason: string | null;
  change_types: string[];
  verified_by: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  from_version: number | null;
  to_version: number;
  constraint_changes: {
    type: string;
    before: string;
    after: string;
    context?: string;
  }[];
  volume_change_ratio: number | null;
  diff_elapsed_ms: number | null;
  content_hash: string | null;
  ai_mode: string | null;
  has_risk: boolean;
  scope_expansion: boolean;
  jira_url: string | null;
  reviewer_name: string | null;
  reviewer_handle: string | null;
}

interface BackendDetail extends BackendAlert {
  rev_a_version: number;
  rev_b_version: number;
  rev_a_text: string;
  rev_b_text: string;
  segments: { op: "equal" | "insert" | "delete"; text: string }[];
}

function alertsUrl(projectId: string) {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/scope-alerts`;
}

async function fetchProjectAlerts(
  project: ProjectItem,
): Promise<{ project: ProjectItem; alerts: BackendAlert[] }> {
  const alerts: BackendAlert[] = [];
  const pageSize = 500;
  let offset = 0;
  while (true) {
    const page = await apiRequest<BackendAlert[]>(
      `${alertsUrl(project.id)}?include_resolved=true&limit=${pageSize}&offset=${offset}`,
    );
    alerts.push(...page);
    if (page.length < pageSize) break;
    offset += pageSize;
  }
  return { project, alerts };
}

export function buildScopeAlertsQuery(
  filters: ScopeAlertFilters,
  pageSize = SCOPE_ALERTS_PAGE_SIZE,
): string {
  const params = new URLSearchParams();
  if (filters.projectId !== "ALL") params.set("project_id", filters.projectId);
  params.set("sprint", filters.sprint);
  params.set("period", filters.period);
  if (filters.severity !== "ALL") params.set("severity", filters.severity);
  if (filters.reviewStatus !== "ALL")
    params.set("review_status", filters.reviewStatus);
  if (filters.stage2Status !== "ALL")
    params.set("stage2_status", filters.stage2Status);
  const search = filters.search.trim().slice(0, SCOPE_SEARCH_MAX_LENGTH);
  if (search) params.set("q", search);
  params.set("page", String(Math.max(1, Math.floor(filters.page) || 1)));
  params.set("page_size", String(pageSize));
  return params.toString();
}

function reviewStatus(
  alert: BackendAlert,
): ScopeAlertListItem["review_status"] {
  if (alert.reviewed_at) return "REVIEWED";
  if (!alert.has_risk) return "NOT_REQUIRED";
  if (alert.status === "ACKNOWLEDGED") return "REVIEWED";
  if (alert.status === "RESOLVED") return "NOT_REQUIRED";
  return "PENDING_REVIEW";
}

function stage2Status(alert: BackendAlert): Stage2Status {
  const reason = (alert.reason ?? "").toLowerCase();
  if (alert.verified_by === "not_triggered") return "NOT_TRIGGERED";
  if (alert.verified_by === "aborted")
    return reason.includes("empty") ? "EMPTY" : "MALFORMED_AC";
  if (reason.includes("timeout")) return "TIMED_OUT";
  if (reason.includes("malformed")) return "MALFORMED_AC";
  if (alert.verified_by === "lexical_fallback") return "FAILED";
  return "COMPLETED";
}

function changeLabel(changeTypes: string[]) {
  const labels: Record<string, string> = {
    polarity: "Boolean polarity changed",
    modal_shift: "Modal requirement changed",
    numeric: "Numerical boundary changed",
    volume_expansion: "Text volume increased",
    requirement_added: "New requirement added",
    requirement_removed: "Requirement removed",
  };

  return labels[changeTypes[0] ?? ""] ?? "Acceptance criteria changed";
}

function mapListItem(alert: BackendAlert): ScopeAlertListItem {
  const status = reviewStatus(alert);
  const s2 = stage2Status(alert);
  return {
    id: alert.requirement_change_id,
    issue_id: alert.issue_id,
    issue_key: alert.issue_key,
    issue_title: alert.issue_title || alert.issue_key,
    project_id: alert.project_id,
    project_name: alert.project_name,
    sprint_id: alert.sprint_id,
    sprint_name: alert.sprint_name,
    sprint_state: alert.sprint_state,
    changed_at: alert.changed_at,
    detected_at: alert.detected_at,
    change_types: alert.change_types ?? [],
    primary_change_type: alert.change_types?.[0] ?? null,
    change_type_label: changeLabel(alert.change_types ?? []),
    verdict: alert.scope_expansion
      ? "POSSIBLE_SCOPE_CHANGE"
      : "NO_SCOPE_CHANGE",
    severity:
      alert.severity === "CRITICAL"
        ? "CRITICAL"
        : alert.severity === "HIGH"
          ? "HIGH"
          : "NONE",
    severity_source: alert.verified_by === "llm" ? "SEMANTIC" : "LEXICAL",
    semantic_severity:
      alert.severity === "CRITICAL"
        ? "P1"
        : alert.severity === "HIGH"
          ? "P2"
          : "NONE",
    stage2_status: s2,
    stage2_reason_code:
      s2 === "TIMED_OUT"
        ? "LLM_TIMEOUT"
        : s2 === "FAILED"
          ? "LLM_UNAVAILABLE"
          : s2 === "NOT_TRIGGERED"
            ? "NO_MEANINGFUL_CHANGES"
            : s2 === "EMPTY"
              ? "EMPTY_AC"
              : s2 === "MALFORMED_AC"
                ? "MALFORMED_AC"
                : null,
    review_status: status,
    reviewed_at: alert.reviewed_at,
    reviewer_name: alert.reviewer_name,
    reviewer_handle: alert.reviewer_handle,
    from_version: alert.from_version,
    to_version: alert.to_version,
  };
}

function mapSegments(segments: BackendDetail["segments"]): DiffSegment[] {
  return segments.map((segment) => ({
    text: segment.text,
    op:
      segment.op === "insert"
        ? "added"
        : segment.op === "delete"
          ? "removed"
          : "equal",
  }));
}

function stage1Checks(alert: BackendDetail): Stage1Check[] {
  const byType = new Map(
    alert.constraint_changes.map((change) => [change.type, change]),
  );
  const volume = alert.volume_change_ratio ?? 0;

  const checks: Stage1Check[] = [
    {
      key: "polarity",
      label: "Boolean polarity",
      changed: byType.has("polarity"),
      detail: "Unchanged",
    },
    {
      key: "modal",
      label: "Modal verbs",
      changed: byType.has("modal_shift"),
      detail: "Unchanged",
    },
    {
      key: "numeric",
      label: "Numerical boundaries",
      changed: byType.has("numeric"),
      detail: "Unchanged",
    },
    {
      key: "volume",
      label: "Text volume",
      changed: byType.has("volume_expansion"),
      detail: `${volume >= 0 ? "+" : ""}${(volume * 100).toFixed(1)}%`,
    },
    {
      key: "requirement_added",
      label: "New requirements",
      changed: byType.has("requirement_added"),
      detail: "Unchanged",
    },
    {
      key: "requirement_removed",
      label: "Removed requirements",
      changed: byType.has("requirement_removed"),
      detail: "Unchanged",
    },
  ];

  const keyByType: Record<string, Stage1Check["key"]> = {
    polarity: "polarity",
    modal_shift: "modal",
    numeric: "numeric",
    volume_expansion: "volume",
    requirement_added: "requirement_added",
    requirement_removed: "requirement_removed",
  };

  for (const [type, change] of byType) {
    const key = keyByType[type];
    const check = checks.find((item) => item.key === key);

    if (check) {
      check.detail = `Changed (${change.before} → ${change.after})`;
    }
  }

  return checks;
}

function acceptanceSide(
  version: number,
  text: string,
  segments: DiffSegment[],
  side: "original" | "modified",
): AcceptanceCriteriaSide {
  const changed = segments.filter(
    (segment) => segment.op === (side === "original" ? "removed" : "added"),
  );
  const changed_tokens = changed.reduce(
    (count, segment) => count + (segment.text.match(/\S+/g)?.length ?? 0),
    0,
  );
  return { version, text, segments, changed_tokens };
}

export async function fetchScopeAlerts(
  filters: ScopeAlertFilters,
): Promise<ScopeAlertListResponse> {
  const projects = await listProjects();
  const visibleProjects =
    filters.projectId === "ALL"
      ? projects
      : projects.filter((project) => project.id === filters.projectId);

  const [settled, sprintSettled] = await Promise.all([
    Promise.allSettled(visibleProjects.map(fetchProjectAlerts)),
    Promise.allSettled(
      visibleProjects.map(async (project) => ({
        project,
        sprints: await fetchProjectSprintsFromApi({ projectId: project.id }),
      })),
    ),
  ]);
  const successful = settled.filter(
    (
      item,
    ): item is PromiseFulfilledResult<{
      project: ProjectItem;
      alerts: BackendAlert[];
    }> => item.status === "fulfilled",
  );
  const fatal = settled.find(
    (item) =>
      item.status === "rejected" &&
      !(isApiHttpError(item.reason) && item.reason.status === 403),
  );
  if (fatal?.status === "rejected") throw fatal.reason;

  const allItems = successful.flatMap(({ value }) =>
    value.alerts.map(mapListItem),
  );
  const sprints = new Map<string, ScopeFacetSprint>();
  for (const item of allItems) {
    if (item.sprint_id && item.sprint_name)
      sprints.set(item.sprint_id, {
        id: item.sprint_id,
        name: item.sprint_name,
        state: (item.sprint_state ?? "unknown").toLowerCase(),
        project_id: item.project_id,
        start_date: null,
      });
  }
  for (const result of sprintSettled) {
    if (result.status !== "fulfilled") continue;
    for (const sprint of result.value.sprints) {
      sprints.set(sprint.id, {
        id: sprint.id,
        name: sprint.name,
        state: sprint.state.toLowerCase(),
        project_id: result.value.project.id,
        start_date: sprint.start_date,
      });
    }
  }

  const currentItems = reconcileAlertSprintStates(allItems, [
    ...sprints.values(),
  ]);
  const now = Date.now();
  const periodMs: Record<string, number> = {
    "7d": 7 * 86400000,
    "14d": 14 * 86400000,
    "30d": 30 * 86400000,
  };
  const inPeriod = currentItems.filter(
    (item) =>
      filters.period === "all" ||
      now - Date.parse(item.changed_at) <=
        (periodMs[filters.period] ?? periodMs["7d"]),
  );
  const sprintItems = inPeriod.filter(
    (item) =>
      filters.sprint === "all" ||
      (filters.sprint === "active"
        ? item.sprint_state === "active"
        : item.sprint_id === filters.sprint),
  );
  const summary: ScopeAlertListResponse["summary"] = {
    total_changes: sprintItems.length,
    potential_scope_changes: sprintItems.filter(
      (item) => item.verdict === "POSSIBLE_SCOPE_CHANGE",
    ).length,
    critical_changes: sprintItems.filter((item) => item.severity === "CRITICAL")
      .length,
    awaiting_review: sprintItems.filter(
      (item) => item.review_status === "PENDING_REVIEW",
    ).length,
    stage2_counts: sprintItems.reduce<Partial<Record<Stage2Status, number>>>(
      (counts, item) => {
        counts[item.stage2_status] = (counts[item.stage2_status] ?? 0) + 1;
        return counts;
      },
      {},
    ),
  };
  const filtered = sprintItems
    .filter(
      (item) =>
        (filters.severity === "ALL" || item.severity === filters.severity) &&
        (filters.reviewStatus === "ALL" ||
          item.review_status === filters.reviewStatus) &&
        (filters.stage2Status === "ALL" ||
          item.stage2_status === filters.stage2Status) &&
        (!filters.search.trim() ||
          `${item.issue_key} ${item.issue_title}`
            .toLowerCase()
            .includes(filters.search.trim().toLowerCase())),
    )
    .sort((a, b) => Date.parse(b.changed_at) - Date.parse(a.changed_at));
  const pageSize = SCOPE_ALERTS_PAGE_SIZE;
  const pages = Math.ceil(filtered.length / pageSize);
  const page = Math.min(Math.max(1, filters.page), Math.max(1, pages));
  const projectFacets = projects.map((project) => ({
    id: project.id,
    name: project.name,
  }));
  return {
    items: filtered.slice((page - 1) * pageSize, page * pageSize),
    total: filtered.length,
    scope_total: sprintItems.length,
    page,
    page_size: pageSize,
    pages,
    summary,
    facets: { projects: projectFacets, sprints: [...sprints.values()] },
    // Backend list endpoint returns a plain array without a Redis stream cursor.
    last_seq: "",
    generated_at: new Date().toISOString(),
  };
}

export async function fetchScopeAlert(
  projectId: string,
  riskId: string,
): Promise<ScopeAlertDetail> {
  const raw = await apiRequest<BackendDetail>(
    `${alertsUrl(projectId)}/${encodeURIComponent(riskId)}`,
  );
  const item = mapListItem(raw);
  const segments = mapSegments(raw.segments);
  const original = acceptanceSide(
    raw.rev_a_version,
    raw.rev_a_text,
    segments,
    "original",
  );
  const modified = acceptanceSide(
    raw.rev_b_version,
    raw.rev_b_text,
    segments,
    "modified",
  );
  const s2 = stage2Status(raw);
  return {
    ...item,
    content_hash: raw.content_hash,
    original,
    modified,
    stage1: {
      status: "COMPLETED",
      checks: stage1Checks(raw),
      volume_change_ratio: raw.volume_change_ratio,
      elapsed_ms: raw.diff_elapsed_ms,
      constraint_changes: raw.constraint_changes,
      summary: raw.reason ?? changeLabel(raw.change_types),
    },
    stage2: {
      status: s2,
      reason_code: item.stage2_reason_code,
      scope_expanded: raw.scope_expansion,
      semantic_severity: item.semantic_severity,
      reason: raw.reason,
      model: null,
      ai_mode: raw.ai_mode,
      attempts: raw.verified_by === "llm" ? 1 : 0,
      completed_at: raw.detected_at,
    },
    alert_summary: raw.reason ?? changeLabel(raw.change_types),
    review: {
      status: item.review_status,
      reviewed_by: raw.reviewed_by,
      reviewer_name: raw.reviewer_name,
      reviewer_handle: raw.reviewer_handle,
      reviewed_at: raw.reviewed_at,
    },
    jira_url: raw.jira_url,
    can_review:
      item.verdict === "POSSIBLE_SCOPE_CHANGE" &&
      item.review_status !== "REVIEWED",
  };
}

export async function reviewScopeAlert(
  projectId: string,
  riskId: string,
  decision: "CONFIRMED" | "DISMISSED",
): Promise<ScopeReviewResponse> {
  await apiRequest<BackendAlert>(
    `${alertsUrl(projectId)}/${encodeURIComponent(riskId)}/review`,
    {
      method: "POST",
      body: JSON.stringify({ decision }),
    },
  );
  return {
    already_reviewed: false,
    alert: await fetchScopeAlert(projectId, riskId),
  };
}

export async function fetchScopeAlertHistory(
  projectId: string,
  riskId: string,
): Promise<ScopeAlertHistoryResponse> {
  return apiRequest<ScopeAlertHistoryResponse>(
    `${alertsUrl(projectId)}/${encodeURIComponent(riskId)}/history`,
  );
}

export interface ScopeErrorPresentation {
  statusLabel: string | null;
  code: string;
  forbidden: boolean;
}

export function describeScopeError(error: unknown): ScopeErrorPresentation {
  if (isApiHttpError(error)) {
    const detail = error.detail ?? error.message;
    const kind =
      error.status >= 500
        ? `ERR_UPSTREAM_${error.status}`
        : `ERR_HTTP_${error.status}`;
    const requestId = error.requestId
      ? ` (request_id: ${error.requestId})`
      : "";
    return {
      statusLabel: `HTTP ${error.status}`,
      code: `${kind}: ${detail}${requestId}`,
      forbidden: error.status === 403,
    };
  }
  const message =
    error instanceof Error && error.message
      ? error.message
      : "The request could not be completed.";
  return {
    statusLabel: null,
    code: `ERR_NETWORK: ${message}`,
    forbidden: false,
  };
}

export function describeReviewError(error: unknown): string {
  if (isApiHttpError(error)) {
    if (error.status === 403)
      return "You don't have permission to review alerts for this project.";
    if (error.status === 404) return "This alert no longer exists.";
    if (error.status === 409) return "This alert has already been resolved.";
    return error.detail ?? `Review failed (HTTP ${error.status}).`;
  }
  return error instanceof Error && error.message
    ? error.message
    : "Review failed. Please try again.";
}
