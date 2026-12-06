export type ADRStatus =
  | "pending_review"
  | "approved"
  | "rejected"
  | "quarantined"
  | "draft";

export type ADRVisibility = string;

export type ADRDiffLineType = "equal" | "removed" | "added";

export interface ADRQueueItem {
  id: string;
  tenant_id: string;
  project_id: string;
  source_repository_id: string | null;
  repository_name: string | null;
  file_path: string | null;
  source_commit_sha: string | null;
  title: string;
  decision_summary: string | null;
  architecture_pattern: string | null;
  visibility: ADRVisibility;
  status: ADRStatus;
  sanitization_verified: boolean;
  is_indexed: boolean;
  redaction_count: number;
  redaction_categories: Record<string, number>;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ADRStatusCounts {
  pending_review: number;
  approved: number;
  rejected: number;
  quarantined: number;
  draft: number;
}

export interface ADRListResponse {
  items: ADRQueueItem[];
  total: number;
  counts: ADRStatusCounts;
}

export interface ADRDiffLine {
  line_type: ADRDiffLineType;
  raw_line?: string | null;
  sanitized_line?: string | null;
}

export interface ADRSanitizationLogItem {
  id: string;
  adr_id: string;
  raw_input_snippet?: string | null;
  presidio_entities_scrubbed: Record<string, unknown>;
  llm_abstraction_prompt_tokens?: number | null;
  solution_architect_diff_payload?: Record<string, unknown> | null;
  created_at: string;
}

export interface ADRDiffResponse extends ADRQueueItem {
  sanitized_text: string;
  raw_markdown?: string | null;
  diff_payload?: Record<string, unknown> | null;
  diff_lines: ADRDiffLine[];
  sanitization_logs: ADRSanitizationLogItem[];
}

export interface ADRApproveRequest {
  rationale: string | null;
  sanitization_confirmed: boolean;
}

export interface ADRRejectRequest {
  rationale: string | null;
}

export interface ADRDecisionResponse {
  id: string;
  tenant_id: string;
  status: ADRStatus;
  sanitization_verified: boolean;
  visibility: ADRVisibility;
  approved_by?: string | null;
  approved_at?: string | null;
  embedding_queued: boolean;
  embedding_job_id?: string | null;
  target_embedding_dimensions?: number | null;
  rationale?: string | null;
  updated_at: string;
}
