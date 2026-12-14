/**
 * Scope Creep Control API contracts.
 * Mirrors backend/app/scope_creep/schemas.py — keep both in sync.
 */

export type Stage2Status =
  | "PENDING"
  | "IN_PROGRESS"
  | "COMPLETED"
  | "NOT_TRIGGERED"
  | "TIMED_OUT"
  | "FAILED"
  | "MALFORMED_AC"
  | "EMPTY";

export type ScopeVerdict =
  | "POSSIBLE_SCOPE_CHANGE"
  | "NO_SCOPE_CHANGE"
  | "NOT_APPLICABLE";

export type ScopeSeverity = "CRITICAL" | "HIGH" | "NONE";
export type SemanticSeverity = "P1" | "P2" | "NONE";
export type ScopeReviewStatus = "PENDING_REVIEW" | "REVIEWED" | "NOT_REQUIRED";
export type ScopePeriod = "7d" | "14d" | "30d" | "all";
/** "active" | "all" | sprint UUID */
export type ScopeSprintFilter = string;

export interface ScopeAlertListItem {
  id: string;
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
  change_types: string[];
  primary_change_type: string | null;
  change_type_label: string;
  verdict: ScopeVerdict;
  severity: ScopeSeverity;
  severity_source: "LEXICAL" | "SEMANTIC";
  semantic_severity: SemanticSeverity | null;
  stage2_status: Stage2Status;
  stage2_reason_code: string | null;
  review_status: ScopeReviewStatus;
  reviewed_at: string | null;
  reviewer_name: string | null;
  reviewer_handle: string | null;
  from_version: number | null;
  to_version: number;
}

export interface ScopeAlertSummary {
  total_changes: number;
  potential_scope_changes: number;
  critical_changes: number;
  awaiting_review: number;
  stage2_counts: Partial<Record<Stage2Status, number>>;
}

export interface ScopeFacetProject {
  id: string;
  name: string;
}

export interface ScopeFacetSprint {
  id: string;
  name: string;
  state: string;
  project_id: string;
  start_date: string | null;
}

export interface ScopeAlertListResponse {
  items: ScopeAlertListItem[];
  total: number;
  scope_total: number;
  page: number;
  page_size: number;
  pages: number;
  summary: ScopeAlertSummary;
  facets: { projects: ScopeFacetProject[]; sprints: ScopeFacetSprint[] };
  last_seq: string;
  generated_at: string;
}

export interface DiffSegment {
  text: string;
  op: "equal" | "removed" | "added";
}

export interface AcceptanceCriteriaSide {
  version: number | null;
  text: string;
  segments: DiffSegment[];
  changed_tokens: number;
}

export interface Stage1Check {
  key:
    | "polarity"
    | "modal"
    | "numeric"
    | "volume"
    | "requirement_added"
    | "requirement_removed";
  label: string;
  changed: boolean;
  detail: string;
}

export interface ScopeAlertDetail extends ScopeAlertListItem {
  content_hash: string | null;
  original: AcceptanceCriteriaSide;
  modified: AcceptanceCriteriaSide;
  stage1: {
    status: "COMPLETED";
    checks: Stage1Check[];
    volume_change_ratio: number | null;
    elapsed_ms: number | null;
    constraint_changes: Record<string, string>[];
    summary: string;
  };
  stage2: {
    status: Stage2Status;
    reason_code: string | null;
    scope_expanded: boolean | null;
    semantic_severity: SemanticSeverity | null;
    reason: string | null;
    model: string | null;
    ai_mode: string | null;
    attempts: number;
    completed_at: string | null;
  };
  alert_summary: string;
  review: {
    status: ScopeReviewStatus;
    reviewed_by: string | null;
    reviewer_name: string | null;
    reviewer_handle: string | null;
    reviewed_at: string | null;
  };
  jira_url: string | null;
  can_review: boolean;
}

export interface ScopeReviewResponse {
  already_reviewed: boolean;
  alert: ScopeAlertDetail;
}

export interface ScopeHistoryEvent {
  kind: "original" | "modified" | "stage1" | "stage2" | "review";
  title: string;
  occurred_at: string | null;
  actor: string | null;
  description: string | null;
  status: string | null;
  tags: string[];
  text: string | null;
  segments: DiffSegment[];
}

export interface ScopeAlertHistoryResponse {
  requirement_change_id: string;
  issue_key: string;
  issue_title: string;
  from_version: number | null;
  to_version: number;
  events: ScopeHistoryEvent[];
}

/** Filters held in page state; `undefined`/"ALL" means no filter. */
export interface ScopeAlertFilters {
  projectId: string | "ALL";
  sprint: ScopeSprintFilter;
  period: ScopePeriod;
  severity: ScopeSeverity | "ALL";
  reviewStatus: ScopeReviewStatus | "ALL";
  stage2Status: Stage2Status | "ALL";
  search: string;
  page: number;
}
