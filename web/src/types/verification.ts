export type VerificationVerdict =
  | "UNVERIFIED"
  | "VERIFIED_AGAINST_DEFINED_CHECKS"
  | "VERIFICATION_FAILED";

export type Stage0GateKey = "ruff_sast" | "mypy_types" | "offline_cve" | (string & {});

export interface Stage0EvidenceMatrix {
  status: string;
  passed: boolean;
  duration_ms: number;
  failure_code: string | null;
  gates: Record<string, string>;
  finding_counts: Record<string, number>;
}

export interface TierEvidenceSummary {
  tier: string;
  status: string;
  selected_tests: string[];
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky_quarantined: string[];
  duration_ms: number;
}

export interface SurvivingMutantItem {
  mutant_id: string;
  file_path: string;
  line: number;
  end_line?: number | null;
  operator: string;
  original_code: string;
  mutated_code: string;
  covering_tests: string[];
  uncovered: boolean;
}

export interface MutationEvidenceSummary {
  status: string;
  passed: boolean;
  mutation_score: number;
  baseline_mutation_score: number;
  total_mutants: number;
  killed_mutants: number;
  survived_mutants: number;
  timed_out_mutants: number;
  duration_ms: number;
  surviving_mutants?: SurvivingMutantItem[];
}

export interface VerificationEvidenceReport {
  schema_version: string;
  run_id: string;
  tenant_id: string;
  repository_id: string;
  project_id: string | null;
  pull_request_id: string | null;
  suggestion_id: string | null;
  commit_sha: string | null;
  verdict: VerificationVerdict;
  failed_stage: string | null;
  failure_code: string | null;
  summary: string;
  stage0: Stage0EvidenceMatrix | null;
  tiers: Record<string, TierEvidenceSummary>;
  tier_4_mutation: MutationEvidenceSummary | null;
  total_duration_ms: number;
  generated_at: string;
}

export interface TestResultItem {
  id: string;
  test_name: string;
  status: string;
  duration_ms: number | null;
  failure_message: string | null;
  created_at: string;
}

export interface VerificationRunSummary {
  id: string;
  tenant_id: string;
  repository_id: string;
  project_id: string | null;
  suggestion_id: string | null;
  kind: string;
  run_index: number;
  status: string;
  verdict: VerificationVerdict;
  commit_sha: string | null;
  duration_ms: number | null;
  sandbox_runtime: string | null;
  sandbox_image_digest: string | null;
  exit_code: number | null;
  failure_code: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface VerificationRunListResponse {
  items: VerificationRunSummary[];
  total: number;
}

export interface VerificationRunDetailResponse extends VerificationRunSummary {
  failure_details: Record<string, unknown> | null;
  evidence_report: VerificationEvidenceReport | null;
  results: TestResultItem[];
}

export interface VerificationRunsQueryParams {
  repository_id?: string;
  project_id?: string;
  verdict?: VerificationVerdict | "";
  limit?: number;
  offset?: number;
}

export interface VerificationRunsWindowSummary {
  totalMatching: number;
  verifiedInView: number;
  failedInView: number;
  unverifiedInView: number;
}

export interface Stage0GateCardModel {
  key: string;
  label: string;
  category: string;
  status: string;
  findingsCount: number;
  durationMs: number | null;
  failureMessage: string | null;
}

export interface OrderedTierCardModel {
  key: string;
  label: string;
  subtitle: string;
  summary: TierEvidenceSummary;
  failureMessage: string | null;
}

export interface FailingStageDiagnosticsModel {
  hasFailure: boolean;
  failedStage: string | null;
  failureCode: string | null;
  summary: string | null;
  stderrTail: string | null;
  stdoutTail: string | null;
  failedChecks: TestResultItem[];
}
