import { apiRequest, isApiHttpError } from "@/lib/api-client";
import type {
  FailingStageDiagnosticsModel,
  OrderedTierCardModel,
  Stage0GateCardModel,
  SurvivingMutantItem,
  TierEvidenceSummary,
  VerificationRunDetailResponse,
  VerificationRunListResponse,
  VerificationRunSummary,
  VerificationRunsQueryParams,
  VerificationRunsWindowSummary,
  VerificationVerdict,
} from "@/types/verification";

export const VERIFICATION_DEFAULT_LIMIT = 25;
export const VERIFICATION_PAGE_SIZE_OPTIONS = [5, 10, 25, 50] as const;
export const VERIFICATION_MAX_API_LIMIT = 200;

const STAGE0_GATE_METADATA: Record<string, { label: string; category: string }> = {
  ruff_sast: { label: "Static SAST (Ruff)", category: "STATIC ANALYSIS" },
  mypy_types: { label: "Type Check (Mypy)", category: "TYPE SAFETY" },
  offline_cve: { label: "Offline CVE Scan", category: "SUPPLY CHAIN" },
};

const TIER_METADATA: Record<string, { label: string; subtitle: string }> = {
  tier_1: {
    label: "Tier 1 · Diff-Targeted Unit",
    subtitle: "AST-diff & coverage-mapped unit specs",
  },
  tier_2: {
    label: "Tier 2 · SCIP Callers & Integration",
    subtitle: "Call-graph neighbors & DB/API boundary tests",
  },
  tier_3: {
    label: "Tier 3 · Regression & Contract",
    subtitle: "Quarantine-aware full suite & contract gates",
  },
};

const CANONICAL_STAGE0_ORDER = ["ruff_sast", "mypy_types", "offline_cve"] as const;
const CANONICAL_TIER_ORDER = ["tier_1", "tier_2", "tier_3"] as const;

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize raw status or verdict strings onto the canonical tri-state verdict. */
export function normalizeVerificationVerdict(
  value?: string | null,
): VerificationVerdict {
  const norm = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (
    norm === "PASSED" ||
    norm === "VERIFIED" ||
    norm === "VERIFIED_AGAINST_DEFINED_CHECKS"
  ) {
    return "VERIFIED_AGAINST_DEFINED_CHECKS";
  }
  if (
    norm === "VERIFICATION_FAILED" ||
    norm === "FAILED" ||
    norm === "ERROR"
  ) {
    return "VERIFICATION_FAILED";
  }
  return "UNVERIFIED";
}

/** Build URL query string for GET /api/v1/verification/runs. */
export function buildVerificationRunsQueryString(
  params?: VerificationRunsQueryParams,
): string {
  if (!params) return "";
  const qs = new URLSearchParams();

  const repositoryId =
    typeof params.repository_id === "string" ? params.repository_id.trim() : "";
  if (repositoryId) qs.set("repository_id", repositoryId);

  const projectId =
    typeof params.project_id === "string" ? params.project_id.trim() : "";
  if (projectId) qs.set("project_id", projectId);

  if (
    params.verdict === "UNVERIFIED" ||
    params.verdict === "VERIFIED_AGAINST_DEFINED_CHECKS" ||
    params.verdict === "VERIFICATION_FAILED"
  ) {
    qs.set("verdict", params.verdict);
  }

  if (typeof params.limit === "number") {
    qs.set(
      "limit",
      String(clampInt(params.limit, 1, VERIFICATION_MAX_API_LIMIT)),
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

/** List verification runs scoped by tenant RLS, RBAC, and project ABAC. */
export async function listVerificationRuns(
  params?: VerificationRunsQueryParams,
): Promise<VerificationRunListResponse> {
  return apiRequest<VerificationRunListResponse>(
    `/api/v1/verification/runs${buildVerificationRunsQueryString(params)}`,
    { method: "GET" },
  );
}

/** Fetch detailed Architecture §9.5 verification evidence matrix for a single run. */
export async function getVerificationRunDetail(
  runId: string,
): Promise<VerificationRunDetailResponse> {
  return apiRequest<VerificationRunDetailResponse>(
    `/api/v1/verification/runs/${encodeURIComponent(runId)}`,
    { method: "GET" },
  );
}

export function isVerificationForbiddenError(error: unknown): boolean {
  return isApiHttpError(error) && error.status === 403;
}

export function isVerificationNotFoundError(error: unknown): boolean {
  return isApiHttpError(error) && error.status === 404;
}

/** Format duration in milliseconds cleanly (e.g. 420 ms, 12.4s, 1m 58s). */
export function formatVerificationDuration(ms?: number | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  const rounded = Math.round(ms);
  if (rounded < 1000) return `${rounded} ms`;
  if (rounded < 60_000) return `${(rounded / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(rounded / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

/** Format a [0, 1] mutation score fraction as a clamped percentage string. */
export function formatMutationPercent(score?: number | null): string {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return "—";
  }
  const clamped = Math.min(1, Math.max(0, score));
  return `${(clamped * 100).toFixed(1)}%`;
}

/** Compute mutation score delta vs baseline in percentage points. */
export function computeMutationDelta(
  score: number,
  baseline: number,
): { deltaPct: number; formatted: string; meetsBaseline: boolean } {
  const clampedScore = Number.isFinite(score) ? Math.min(1, Math.max(0, score)) : 0;
  const clampedBase = Number.isFinite(baseline)
    ? Math.min(1, Math.max(0, baseline))
    : 0.85;
  const deltaPct = Math.round((clampedScore - clampedBase) * 1000) / 10;
  const meetsBaseline = clampedScore + 1e-9 >= clampedBase;
  const sign = deltaPct >= 0 ? "+" : "";
  return {
    deltaPct,
    formatted: `${sign}${deltaPct.toFixed(1)}% vs baseline`,
    meetsBaseline,
  };
}

/** Aggregate verification run counts across the current response window. */
export function computeVerificationRunsSummary(
  items: readonly VerificationRunSummary[],
  total: number,
): VerificationRunsWindowSummary {
  let verifiedInView = 0;
  let failedInView = 0;
  let unverifiedInView = 0;

  for (const item of items) {
    const verdict = normalizeVerificationVerdict(item.verdict || item.status);
    if (verdict === "VERIFIED_AGAINST_DEFINED_CHECKS") verifiedInView += 1;
    else if (verdict === "VERIFICATION_FAILED") failedInView += 1;
    else unverifiedInView += 1;
  }

  return {
    totalMatching: Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : 0,
    verifiedInView,
    failedInView,
    unverifiedInView,
  };
}

/** Build ordered Stage-0 SAST/Type/CVE gate cards enriched with per-gate TestResult telemetry. */
export function extractStage0GateCards(
  detail: VerificationRunDetailResponse,
): Stage0GateCardModel[] {
  const stage0 = detail.evidence_report?.stage0 ?? null;
  const gatesMap = stage0?.gates ?? {};
  const findingCounts = stage0?.finding_counts ?? {};

  const resultByGate = new Map<
    string,
    { status: string; durationMs: number | null; failureMessage: string | null }
  >();
  for (const row of detail.results ?? []) {
    const match = /^__stage0_(.+)__$/.exec(row.test_name);
    if (match) {
      resultByGate.set(match[1], {
        status: row.status,
        durationMs: row.duration_ms,
        failureMessage: row.failure_message,
      });
    }
  }

  const orderedKeys = Array.from(
    new Set([
      ...CANONICAL_STAGE0_ORDER,
      ...Object.keys(gatesMap),
      ...Array.from(resultByGate.keys()),
    ]),
  );

  return orderedKeys.map((key) => {
    const meta = STAGE0_GATE_METADATA[key] ?? {
      label: key.toUpperCase(),
      category: "STAGE-0 GATE",
    };
    const rowMeta = resultByGate.get(key);
    const status =
      gatesMap[key] ?? rowMeta?.status ?? stage0?.status ?? "PENDING";
    return {
      key,
      label: meta.label,
      category: meta.category,
      status,
      findingsCount: findingCounts[key] ?? 0,
      durationMs: rowMeta?.durationMs ?? null,
      failureMessage: rowMeta?.failureMessage ?? null,
    };
  });
}

/** Build ordered Tiers 1-3 breakdown cards enriched with per-tier TestResult messages. */
export function extractOrderedTierSummaries(
  detail: VerificationRunDetailResponse,
): OrderedTierCardModel[] {
  const tiersMap = detail.evidence_report?.tiers ?? {};

  const resultByTier = new Map<string, string | null>();
  for (const row of detail.results ?? []) {
    const match = /^__(tier_\d+)__$/.exec(row.test_name);
    if (match) {
      resultByTier.set(match[1], row.failure_message);
    }
  }

  const orderedKeys = Array.from(
    new Set([...CANONICAL_TIER_ORDER, ...Object.keys(tiersMap)]),
  );

  return orderedKeys.map((key) => {
    const meta = TIER_METADATA[key] ?? {
      label: key.replace("_", " ").toUpperCase(),
      subtitle: "Verification test tier",
    };
    const raw: TierEvidenceSummary | undefined = tiersMap[key];
    const summary: TierEvidenceSummary = raw ?? {
      tier: key,
      status: "PENDING",
      selected_tests: [],
      executed: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      flaky_quarantined: [],
      duration_ms: 0,
    };

    return {
      key,
      label: meta.label,
      subtitle: meta.subtitle,
      summary,
      failureMessage: resultByTier.get(key) ?? null,
    };
  });
}

function normalizeSurvivingMutantList(raw: unknown): SurvivingMutantItem[] {
  if (!Array.isArray(raw)) return [];
  const items: SurvivingMutantItem[] = [];

  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const mutantId =
      typeof entry.mutant_id === "string" && entry.mutant_id.trim()
        ? entry.mutant_id.trim()
        : `mutant-${items.length + 1}`;
    const filePath =
      typeof entry.file_path === "string" ? entry.file_path : "unknown";
    const line =
      typeof entry.line === "number" && Number.isFinite(entry.line)
        ? Math.max(1, Math.trunc(entry.line))
        : 1;
    const operator =
      typeof entry.operator === "string" ? entry.operator : "unknown";
    const originalCode =
      typeof entry.original_code === "string" ? entry.original_code : "";
    const mutatedCode =
      typeof entry.mutated_code === "string" ? entry.mutated_code : "";
    const coveringTests = Array.isArray(entry.covering_tests)
      ? entry.covering_tests.filter((t): t is string => typeof t === "string")
      : [];
    const uncovered = Boolean(entry.uncovered);

    items.push({
      mutant_id: mutantId,
      file_path: filePath,
      line,
      end_line:
        typeof entry.end_line === "number" ? Math.trunc(entry.end_line) : null,
      operator,
      original_code: originalCode,
      mutated_code: mutatedCode,
      covering_tests: coveringTests,
      uncovered,
    });
  }

  return items;
}

/** Extract structured surviving mutant diagnostics from evidence_report or failure_details. */
export function extractSurvivingMutants(
  detail: VerificationRunDetailResponse,
): SurvivingMutantItem[] {
  const fromEvidence = detail.evidence_report?.tier_4_mutation?.surviving_mutants;
  const parsedEvidence = normalizeSurvivingMutantList(fromEvidence);
  if (parsedEvidence.length > 0) {
    return parsedEvidence;
  }

  if (isPlainRecord(detail.failure_details)) {
    const direct = normalizeSurvivingMutantList(
      detail.failure_details.surviving_mutants,
    );
    if (direct.length > 0) return direct;

    const nestedTier4 = detail.failure_details.tier_4_mutation;
    if (isPlainRecord(nestedTier4)) {
      const nested = normalizeSurvivingMutantList(nestedTier4.surviving_mutants);
      if (nested.length > 0) return nested;
    }
  }

  return [];
}

/** Consolidate failing stage metadata, sandbox log tails, and failed check rows. */
export function extractFailingDiagnostics(
  detail: VerificationRunDetailResponse,
): FailingStageDiagnosticsModel {
  const verdict = normalizeVerificationVerdict(detail.verdict || detail.status);
  const report = detail.evidence_report;
  const failedStage = report?.failed_stage ?? null;
  const failureCode = report?.failure_code ?? detail.failure_code ?? null;
  const summary =
    report?.summary ||
    (isPlainRecord(detail.failure_details) &&
    typeof detail.failure_details.summary === "string"
      ? detail.failure_details.summary
      : null) ||
    (isPlainRecord(detail.failure_details) &&
    typeof detail.failure_details.message === "string"
      ? detail.failure_details.message
      : null);

  let stderrTail: string | null = null;
  let stdoutTail: string | null = null;
  if (isPlainRecord(detail.failure_details)) {
    if (
      typeof detail.failure_details.stderr_tail === "string" &&
      detail.failure_details.stderr_tail.trim()
    ) {
      stderrTail = detail.failure_details.stderr_tail;
    }
    if (
      typeof detail.failure_details.stdout_tail === "string" &&
      detail.failure_details.stdout_tail.trim()
    ) {
      stdoutTail = detail.failure_details.stdout_tail;
    }
  }

  const failedChecks = (detail.results ?? []).filter((row) => {
    const st = row.status.toUpperCase();
    return st === "FAILED" || st === "ERROR";
  });

  const hasFailure =
    verdict === "VERIFICATION_FAILED" ||
    Boolean(failedStage) ||
    Boolean(failureCode) ||
    failedChecks.length > 0;

  return {
    hasFailure,
    failedStage,
    failureCode,
    summary,
    stderrTail,
    stdoutTail,
    failedChecks,
  };
}
