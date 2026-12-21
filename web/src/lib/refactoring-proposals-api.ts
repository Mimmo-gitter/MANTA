import { apiRequest, isApiHttpError } from "@/lib/api-client";
import type {
  AnalyzeRefactoringRequest,
  CanonicalVerificationVerdict,
  ParsedUnifiedDiff,
  ParsedUnifiedDiffFile,
  RefactoringAnalysisResponse,
  RefactoringSuggestionItem,
  RefactoringSuggestionListResponse,
  RefactoringSuggestionsQueryParams,
  ScipParityConflictDetail,
  TriggerVerificationResponse,
} from "@/types/refactoring-proposals";

export const REFACTORING_SUGGESTIONS_MAX_LIMIT = 200;

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Build URL query string for GET /api/v1/refactoring/suggestions matching backend limits. */
export function buildRefactoringSuggestionsQueryString(
  params?: RefactoringSuggestionsQueryParams,
): string {
  if (!params) return "";
  const qs = new URLSearchParams();

  const projectId =
    typeof params.project_id === "string" ? params.project_id.trim() : "";
  if (projectId) qs.set("project_id", projectId);

  const repositoryId =
    typeof params.repository_id === "string" ? params.repository_id.trim() : "";
  if (repositoryId) qs.set("repository_id", repositoryId);

  const analysisId =
    typeof params.analysis_id === "string" ? params.analysis_id.trim() : "";
  if (analysisId) qs.set("analysis_id", analysisId);

  const statusVal =
    typeof params.status === "string" ? params.status.trim().toUpperCase() : "";
  if (statusVal) qs.set("status", statusVal);

  if (typeof params.limit === "number") {
    qs.set(
      "limit",
      String(clampInt(params.limit, 1, REFACTORING_SUGGESTIONS_MAX_LIMIT)),
    );
  }

  if (typeof params.offset === "number") {
    qs.set(
      "offset",
      String(clampInt(params.offset, 0, Number.MAX_SAFE_INTEGER)),
    );
  }

  const encoded = qs.toString();
  return encoded ? `?${encoded}` : "";
}

/** List persisted SCIP-grounded refactoring suggestions scoped by tenant RLS and project ABAC. */
export async function listRefactoringSuggestions(
  params?: RefactoringSuggestionsQueryParams,
): Promise<RefactoringSuggestionListResponse> {
  return apiRequest<RefactoringSuggestionListResponse>(
    `/api/v1/refactoring/suggestions${buildRefactoringSuggestionsQueryString(params)}`,
    { method: "GET" },
  );
}

/** Fetch a single persisted RefactoringSuggestion detail record. */
export async function getRefactoringSuggestion(
  suggestionId: string,
): Promise<RefactoringSuggestionItem> {
  return apiRequest<RefactoringSuggestionItem>(
    `/api/v1/refactoring/suggestions/${encodeURIComponent(suggestionId)}`,
    { method: "GET" },
  );
}

/** Trigger AI refactoring analysis on a project; throws HTTP 409 SCIP_INDEX_STALE on SHA mismatch. */
export async function analyzeRefactoring(
  projectId: string,
  payload: AnalyzeRefactoringRequest = {},
): Promise<RefactoringAnalysisResponse> {
  const body: Record<string, unknown> = {};

  if (typeof payload.repository_id === "string" && payload.repository_id.trim()) {
    body.repository_id = payload.repository_id.trim();
  }
  if (typeof payload.head_sha === "string" && payload.head_sha.trim()) {
    body.head_sha = payload.head_sha.trim().toLowerCase().slice(0, 40);
  }
  if (
    typeof payload.pull_request_id === "string" &&
    payload.pull_request_id.trim()
  ) {
    body.pull_request_id = payload.pull_request_id.trim();
  }
  if (typeof payload.target_symbol === "string" && payload.target_symbol.trim()) {
    body.target_symbol = payload.target_symbol.trim();
  }
  if (typeof payload.ai_mode === "string" && payload.ai_mode.trim()) {
    body.ai_mode = payload.ai_mode.trim();
  }
  if (
    typeof payload.max_context_tokens === "number" &&
    Number.isFinite(payload.max_context_tokens)
  ) {
    body.max_context_tokens = clampInt(payload.max_context_tokens, 256, 200_000);
  }

  return apiRequest<RefactoringAnalysisResponse>(
    `/api/v1/refactoring/projects/${encodeURIComponent(projectId)}/analyze`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export interface TriggerVerificationRequest {
  workspace_path?: string;
  commit_sha?: string;
  baseline_mutation_score?: number;
  skip_mutation?: boolean;
  image?: string;
  timeout_seconds?: number;
}

/** Trigger sandbox verification for a refactoring suggestion (POST /api/v1/verification/suggestions/{id}/verify). */
export async function triggerSuggestionVerification(
  suggestionId: string,
  payload?: TriggerVerificationRequest,
): Promise<TriggerVerificationResponse> {
  const body: Record<string, unknown> = {};
  if (payload) {
    if (typeof payload.workspace_path === "string" && payload.workspace_path.trim()) {
      body.workspace_path = payload.workspace_path.trim();
    }
    if (typeof payload.commit_sha === "string" && payload.commit_sha.trim()) {
      body.commit_sha = payload.commit_sha.trim().toLowerCase().slice(0, 40);
    }
    if (
      typeof payload.baseline_mutation_score === "number" &&
      Number.isFinite(payload.baseline_mutation_score)
    ) {
      body.baseline_mutation_score = Math.min(1, Math.max(0, payload.baseline_mutation_score));
    }
    if (typeof payload.skip_mutation === "boolean") {
      body.skip_mutation = payload.skip_mutation;
    }
    if (typeof payload.image === "string" && payload.image.trim()) {
      body.image = payload.image.trim();
    }
    if (
      typeof payload.timeout_seconds === "number" &&
      Number.isFinite(payload.timeout_seconds) &&
      payload.timeout_seconds > 0
    ) {
      body.timeout_seconds = Math.min(120, payload.timeout_seconds);
    }
  }

  return apiRequest<TriggerVerificationResponse>(
    `/api/v1/verification/suggestions/${encodeURIComponent(suggestionId)}/verify`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

/** Extract typed HTTP 409 SCIP_INDEX_STALE conflict payload from an ApiHttpError, else null. */
export function extractScipParityConflict(
  error: unknown,
): ScipParityConflictDetail | null {
  if (!isApiHttpError(error) || error.status !== 409) {
    return null;
  }
  if (!isPlainRecord(error.payload)) {
    return null;
  }
  const detail = error.payload.detail;
  if (!isPlainRecord(detail)) {
    return null;
  }
  if (detail.code !== "SCIP_INDEX_STALE" || typeof detail.reindex_job_id !== "string") {
    return null;
  }
  return detail as unknown as ScipParityConflictDetail;
}

/** Extract structured FastAPI detail.code string if present on an ApiHttpError. */
export function extractStructuredErrorCode(error: unknown): string | null {
  if (!isApiHttpError(error) || !isPlainRecord(error.payload)) {
    return null;
  }
  const detail = error.payload.detail;
  if (!isPlainRecord(detail)) {
    return null;
  }
  return typeof detail.code === "string" && detail.code.trim()
    ? detail.code.trim()
    : null;
}

/** Return true when /api/v1/verification/.../verify is unimplemented/method-not-allowed (405/501). */
export function isVerificationEndpointPendingError(error: unknown): boolean {
  return (
    isApiHttpError(error) &&
    (error.status === 405 || error.status === 501)
  );
}

/** Normalize raw status/verdict strings onto the canonical verification verdict union. */
export function normalizeProposalVerdict(
  status?: string | null,
): CanonicalVerificationVerdict | "RUNNING" | "PENDING" {
  const norm = typeof status === "string" ? status.trim().toUpperCase() : "";
  if (norm === "VERIFIED_AGAINST_DEFINED_CHECKS" || norm === "PASSED") {
    return "VERIFIED_AGAINST_DEFINED_CHECKS";
  }
  if (norm === "VERIFICATION_FAILED" || norm === "FAILED") {
    return "VERIFICATION_FAILED";
  }
  if (norm === "RUNNING") {
    return "RUNNING";
  }
  if (norm === "PENDING") {
    return "PENDING";
  }
  return "UNVERIFIED";
}

function cleanDiffHeaderPath(rawPath: string): string | null {
  const trimmed = rawPath.trim().split("\t")[0]?.trim() ?? "";
  if (!trimmed || trimmed === "/dev/null") return null;
  return trimmed.replace(/^[ab]\//, "");
}

/** Parse a unified diff string into per-file sections with line numbers and +/- counters. */
export function parseUnifiedDiff(rawDiff?: string | null): ParsedUnifiedDiff {
  if (typeof rawDiff !== "string" || !rawDiff.trim()) {
    return { files: [], additions: 0, deletions: 0 };
  }

  const rawLines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedUnifiedDiffFile[] = [];
  let currentFile: ParsedUnifiedDiffFile | null = null;
  let oldLineCursor = 0;
  let newLineCursor = 0;
  let inHunk = false;

  const ensureFile = (fallbackPath = "patch.diff"): ParsedUnifiedDiffFile => {
    if (!currentFile) {
      currentFile = {
        path: fallbackPath,
        oldPath: null,
        newPath: null,
        additions: 0,
        deletions: 0,
        lines: [],
      };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    // Skip trailing empty element after final newline
    if (i === rawLines.length - 1 && line === "") {
      continue;
    }

    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const oldPath = match?.[1] ?? null;
      const newPath = match?.[2] ?? null;
      currentFile = {
        path: newPath ?? oldPath ?? "patch.diff",
        oldPath,
        newPath,
        additions: 0,
        deletions: 0,
        lines: [{ type: "meta", content: line, oldLine: null, newLine: null }],
      };
      files.push(currentFile);
      inHunk = false;
      continue;
    }

    if (line.startsWith("--- ")) {
      const parsedOld = cleanDiffHeaderPath(line.slice(4));
      if (!currentFile || inHunk) {
        currentFile = {
          path: parsedOld ?? "patch.diff",
          oldPath: parsedOld,
          newPath: null,
          additions: 0,
          deletions: 0,
          lines: [],
        };
        files.push(currentFile);
        inHunk = false;
      } else {
        currentFile.oldPath = parsedOld;
        if (currentFile.path === "patch.diff" && parsedOld) {
          currentFile.path = parsedOld;
        }
      }
      currentFile.lines.push({
        type: "meta",
        content: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    if (line.startsWith("+++ ")) {
      const file = ensureFile();
      const parsedNew = cleanDiffHeaderPath(line.slice(4));
      file.newPath = parsedNew;
      if (parsedNew) {
        file.path = parsedNew;
      } else if (file.oldPath) {
        file.path = file.oldPath;
      }
      file.lines.push({
        type: "meta",
        content: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const file = ensureFile();
      oldLineCursor = Number(hunkMatch[1]);
      newLineCursor = Number(hunkMatch[2]);
      inHunk = true;
      file.lines.push({
        type: "hunk",
        content: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    const file = ensureFile();
    if (!inHunk && (line.startsWith("index ") || line.startsWith("new file ") || line.startsWith("deleted file "))) {
      file.lines.push({
        type: "meta",
        content: line,
        oldLine: null,
        newLine: null,
      });
      continue;
    }

    if (line.startsWith("+")) {
      file.additions += 1;
      file.lines.push({
        type: "add",
        content: line,
        oldLine: null,
        newLine: inHunk ? newLineCursor++ : null,
      });
    } else if (line.startsWith("-")) {
      file.deletions += 1;
      file.lines.push({
        type: "delete",
        content: line,
        oldLine: inHunk ? oldLineCursor++ : null,
        newLine: null,
      });
    } else if (line.startsWith("\\")) {
      file.lines.push({
        type: "meta",
        content: line,
        oldLine: null,
        newLine: null,
      });
    } else {
      file.lines.push({
        type: "context",
        content: line,
        oldLine: inHunk ? oldLineCursor++ : null,
        newLine: inHunk ? newLineCursor++ : null,
      });
    }
  }

  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }

  return { files, additions, deletions };
}

/** Extract unique file paths referenced in a unified diff string. */
export function extractDiffFilePaths(rawDiff?: string | null): string[] {
  const parsed = parseUnifiedDiff(rawDiff);
  return Array.from(new Set(parsed.files.map((f) => f.path)));
}

/** Format tech debt score consistently as X.X / 100 or em dash if absent. */
export function formatTechDebtScore(score?: number | null): string {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return "—";
  }
  return `${score.toFixed(1)} / 100`;
}
