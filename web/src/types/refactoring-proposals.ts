import type { ScipFreshness, ScipQueuePriority } from "./scip-index";

export type CanonicalVerificationVerdict =
  | "UNVERIFIED"
  | "VERIFIED_AGAINST_DEFINED_CHECKS"
  | "VERIFICATION_FAILED";

export type ProposalVerdictStatus =
  | CanonicalVerificationVerdict
  | "PENDING"
  | "RUNNING"
  | "PASSED"
  | (string & {});

export interface AnalyzeRefactoringRequest {
  repository_id?: string;
  head_sha?: string;
  pull_request_id?: string;
  target_symbol?: string;
  ai_mode?: string;
  max_context_tokens?: number;
}

export interface QueuedScipReindexJob {
  job_id: string;
  repository_id: string;
  commit_sha: string;
  priority: ScipQueuePriority;
  queue: string;
}

export interface StaleRepositoryParityDetail {
  repository_id: string;
  full_name: string;
  repository_head_sha: string;
  scip_index_metadata_sha: string | null;
  freshness: ScipFreshness;
  reindex_job_id: string;
  queue: string;
}

export interface ScipParityConflictDetail {
  code: "SCIP_INDEX_STALE";
  message: string;
  project_id: string;
  repository_id: string;
  repository_head_sha: string;
  scip_index_metadata_sha: string | null;
  queue: string;
  reindex_job_id: string;
  reindex_jobs: QueuedScipReindexJob[];
  stale_repositories: StaleRepositoryParityDetail[];
}

export interface RefactoringSuggestionItem {
  id: string;
  tenant_id: string;
  analysis_id: string | null;
  project_id: string;
  repository_id: string;
  pull_request_id: string | null;
  reviewed_by: string | null;
  status: ProposalVerdictStatus;
  proposed_diff: string;
  generated_unit_tests: string | null;
  tech_debt_score: number | null;
  commit_sha: string | null;
  created_at: string;
}

export interface RefactoringSuggestionListResponse {
  suggestions: RefactoringSuggestionItem[];
  total: number;
}

export interface RepositoryAnalysisResultItem {
  analysis_id: string;
  repository_id: string;
  full_name: string;
  commit_sha: string;
  scip_index_id: string;
  scip_index_metadata_sha: string;
  repository_head_sha: string;
  symbols_count: number;
  edges_count: number;
  graph_loaded_in_ram: boolean;
  tech_debt_score: number;
  callers_count: number | null;
  callees_count: number | null;
  created_at: string;
}

export interface RefactoringAnalysisResponse {
  analysis_id: string;
  project_id: string;
  repository_id: string;
  commit_sha: string;
  repository_head_sha: string;
  scip_index_metadata_sha: string;
  scip_index_id: string;
  parity_verified: boolean;
  status: string;
  symbols_count: number;
  edges_count: number;
  graph_loaded_in_ram: boolean;
  tech_debt_score: number;
  target_symbol: string | null;
  callers_count: number | null;
  callees_count: number | null;
  ai_processing_mode: string | null;
  chunks_processed: number;
  rejected_files: string[];
  suggestions: RefactoringSuggestionItem[];
  analyses: RepositoryAnalysisResultItem[];
  created_at: string;
}

export interface RefactoringSuggestionsQueryParams {
  project_id?: string;
  repository_id?: string;
  analysis_id?: string;
  status?: string;
  limit?: number;
  offset?: number;
}

export interface TriggerVerificationResponse {
  id?: string;
  run_id?: string;
  suggestion_id?: string;
  status?: ProposalVerdictStatus;
  verdict?: ProposalVerdictStatus;
  job_id?: string;
  message?: string;
}

export type UnifiedDiffLineType = "context" | "add" | "delete" | "hunk" | "meta";

export interface ParsedUnifiedDiffLine {
  type: UnifiedDiffLineType;
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface ParsedUnifiedDiffFile {
  path: string;
  oldPath: string | null;
  newPath: string | null;
  additions: number;
  deletions: number;
  lines: ParsedUnifiedDiffLine[];
}

export interface ParsedUnifiedDiff {
  files: ParsedUnifiedDiffFile[];
  additions: number;
  deletions: number;
}
