import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { User } from "oidc-client-ts";
import { ApiHttpError } from "@/lib/api-client";
import { getUserManager, resetUserManagerForTesting } from "@/lib/auth";
import {
  buildVerificationRunsQueryString,
  computeMutationDelta,
  computeVerificationRunsSummary,
  extractFailingDiagnostics,
  extractOrderedTierSummaries,
  extractStage0GateCards,
  extractSurvivingMutants,
  formatMutationPercent,
  formatVerificationDuration,
  getVerificationRunDetail,
  isVerificationForbiddenError,
  isVerificationNotFoundError,
  listVerificationRuns,
  normalizeVerificationVerdict,
} from "@/lib/verification-api";
import type {
  VerificationRunDetailResponse,
  VerificationRunListResponse,
} from "@/types/verification";

const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function installMockBrowserEnvironment(accessToken = "verify-jwt") {
  const parsed = new URL("https://manta.example.com/verification");
  const mockWindow = {
    location: {
      href: parsed.toString(),
      origin: parsed.origin,
      hostname: parsed.hostname,
      protocol: parsed.protocol,
    },
    localStorage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    dispatchEvent: () => true,
    __MANTA_RUNTIME_CONFIG__: Object.freeze({
      apiUrl: "https://api.manta.example.com",
      keycloakUrl: "https://auth.manta.example.com",
      keycloakRealm: "manta",
      keycloakClientId: "manta-portal",
    }),
  };

  Object.defineProperty(globalThis, "window", {
    value: mockWindow,
    configurable: true,
    writable: true,
  });

  const manager = getUserManager();
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const user = new User({
    access_token: accessToken,
    token_type: "Bearer",
    expires_at: futureExp,
    profile: {
      sub: "qa-1",
      iss: "https://auth.manta.example.com/realms/manta",
      aud: "manta-portal",
      exp: futureExp,
      iat: futureExp - 3600,
    },
  });
  manager.getUser = async () => user;
}

const SAMPLE_DETAIL: VerificationRunDetailResponse = {
  id: "run-failed-1",
  tenant_id: "tenant-1",
  repository_id: "repo-1",
  project_id: "proj-1",
  suggestion_id: "sugg-1",
  kind: "full_pipeline",
  run_index: 1,
  status: "VERIFICATION_FAILED",
  verdict: "VERIFICATION_FAILED",
  commit_sha: "8f31c0d4e2a91122",
  duration_ms: 14_350,
  sandbox_runtime: "runsc",
  sandbox_image_digest: "ghcr.io/mimmo-gitter/manta-sandbox-python@sha256:abc",
  exit_code: 1,
  failure_code: "MUTATION_SCORE_BELOW_BASELINE",
  completed_at: "2026-12-12T10:00:00Z",
  created_at: "2026-12-12T09:59:45Z",
  failure_details: {
    stderr_tail: "AssertionError: mutant m-12 survived on line 42",
    surviving_mutants: [
      {
        mutant_id: "m-12",
        file_path: "src/services/payment.py",
        line: 42,
        operator: "comp_op",
        original_code: "amount > 0",
        mutated_code: "amount >= 0",
        covering_tests: ["tests/test_payment.py::test_charge"],
        uncovered: false,
      },
    ],
  },
  evidence_report: {
    schema_version: "1.0",
    run_id: "run-failed-1",
    tenant_id: "tenant-1",
    repository_id: "repo-1",
    project_id: "proj-1",
    pull_request_id: null,
    suggestion_id: "sugg-1",
    commit_sha: "8f31c0d4e2a91122",
    verdict: "VERIFICATION_FAILED",
    failed_stage: "tier_4_mutation",
    failure_code: "MUTATION_SCORE_BELOW_BASELINE",
    summary: "Mutation score 0.7200 below baseline 0.8500.",
    stage0: {
      status: "PASSED",
      passed: true,
      duration_ms: 1_200,
      failure_code: null,
      gates: {
        ruff_sast: "PASSED",
        mypy_types: "PASSED",
        offline_cve: "PASSED",
      },
      finding_counts: {
        ruff_sast: 0,
        mypy_types: 0,
        offline_cve: 0,
      },
    },
    tiers: {
      tier_2: {
        tier: "tier_2",
        status: "PASSED",
        selected_tests: ["tests/integration/test_api.py"],
        executed: 4,
        passed: 4,
        failed: 0,
        skipped: 0,
        flaky_quarantined: ["tests/integration/test_flaky_retry.py"],
        duration_ms: 4_100,
      },
      tier_1: {
        tier: "tier_1",
        status: "PASSED",
        selected_tests: ["tests/test_payment.py"],
        executed: 6,
        passed: 6,
        failed: 0,
        skipped: 0,
        flaky_quarantined: [],
        duration_ms: 850,
      },
    },
    tier_4_mutation: {
      status: "FAILED",
      passed: false,
      mutation_score: 0.72,
      baseline_mutation_score: 0.85,
      total_mutants: 25,
      killed_mutants: 18,
      survived_mutants: 7,
      timed_out_mutants: 0,
      duration_ms: 8_200,
    },
    total_duration_ms: 14_350,
    generated_at: "2026-12-12T10:00:00Z",
  },
  results: [
    {
      id: "res-1",
      test_name: "__stage0_ruff_sast__",
      status: "PASSED",
      duration_ms: 420,
      failure_message: null,
      created_at: "2026-12-12T10:00:00Z",
    },
    {
      id: "res-2",
      test_name: "__tier_4_mutation__",
      status: "FAILED",
      duration_ms: 8200,
      failure_message: "Mutation score 72.0% below baseline 85.0%",
      created_at: "2026-12-12T10:00:00Z",
    },
  ],
};

describe("verification-api helpers & HTTP client", () => {
  beforeEach(() => {
    installMockBrowserEnvironment();
  });

  afterEach(() => {
    resetUserManagerForTesting();
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "fetch", {
      value: originalFetch,
      configurable: true,
      writable: true,
    });
  });

  it("normalizes verdicts and builds clamped query strings", () => {
    assert.equal(normalizeVerificationVerdict("passed"), "VERIFIED_AGAINST_DEFINED_CHECKS");
    assert.equal(
      normalizeVerificationVerdict("VERIFIED_AGAINST_DEFINED_CHECKS"),
      "VERIFIED_AGAINST_DEFINED_CHECKS",
    );
    assert.equal(normalizeVerificationVerdict("failed"), "VERIFICATION_FAILED");
    assert.equal(normalizeVerificationVerdict("RUNNING"), "UNVERIFIED");

    assert.equal(buildVerificationRunsQueryString(), "");
    assert.equal(
      buildVerificationRunsQueryString({
        project_id: " proj-1 ",
        verdict: "VERIFICATION_FAILED",
        limit: 500,
        offset: -10,
      }),
      "?project_id=proj-1&verdict=VERIFICATION_FAILED&limit=200&offset=0",
    );
  });

  it("formats duration, mutation score, delta, and summary counts", () => {
    assert.equal(formatVerificationDuration(420), "420 ms");
    assert.equal(formatVerificationDuration(14360), "14.4s");
    assert.equal(formatVerificationDuration(118000), "1m 58s");
    assert.equal(formatVerificationDuration(null), "—");

    assert.equal(formatMutationPercent(0.9174), "91.7%");
    assert.equal(formatMutationPercent(null), "—");

    assert.deepEqual(computeMutationDelta(0.917, 0.85), {
      deltaPct: 6.7,
      formatted: "+6.7% vs baseline",
      meetsBaseline: true,
    });
    assert.equal(computeMutationDelta(0.72, 0.85).formatted, "-13.0% vs baseline");
    assert.equal(computeMutationDelta(0.72, 0.85).meetsBaseline, false);

    assert.deepEqual(computeVerificationRunsSummary([SAMPLE_DETAIL], 12), {
      totalMatching: 12,
      verifiedInView: 0,
      failedInView: 1,
      unverifiedInView: 0,
    });
  });

  it("extracts ordered Stage-0 gates, Tiers 1-3, surviving mutants, and failing diagnostics", () => {
    const stage0 = extractStage0GateCards(SAMPLE_DETAIL);
    assert.deepEqual(
      stage0.map((g) => g.key),
      ["ruff_sast", "mypy_types", "offline_cve"],
    );
    assert.equal(stage0[0].durationMs, 420);

    const tiers = extractOrderedTierSummaries(SAMPLE_DETAIL);
    assert.deepEqual(
      tiers.map((t) => t.key),
      ["tier_1", "tier_2", "tier_3"],
    );
    assert.equal(tiers[1].summary.flaky_quarantined[0], "tests/integration/test_flaky_retry.py");
    assert.equal(tiers[2].summary.status, "PENDING");

    const mutants = extractSurvivingMutants(SAMPLE_DETAIL);
    assert.equal(mutants.length, 1);
    assert.equal(mutants[0].mutant_id, "m-12");

    const diagnostics = extractFailingDiagnostics(SAMPLE_DETAIL);
    assert.equal(diagnostics.hasFailure, true);
    assert.equal(diagnostics.failedStage, "tier_4_mutation");
    assert.equal(diagnostics.failureCode, "MUTATION_SCORE_BELOW_BASELINE");
    assert.ok(diagnostics.stderrTail?.includes("mutant m-12"));
    assert.equal(diagnostics.failedChecks.length, 1);
  });

  it("calls GET /verification/runs and GET /verification/runs/{id} and detects 403/404", async () => {
    Object.defineProperty(globalThis, "fetch", {
      value: async (input: URL | RequestInfo) => {
        const url = String(input);
        if (url.includes("/api/v1/verification/runs/run-failed-1")) {
          return new Response(JSON.stringify(SAMPLE_DETAIL), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/api/v1/verification/runs")) {
          const payload: VerificationRunListResponse = {
            items: [SAMPLE_DETAIL],
            total: 1,
          };
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
      configurable: true,
      writable: true,
    });

    const list = await listVerificationRuns({ limit: 10 });
    assert.equal(list.total, 1);

    const detail = await getVerificationRunDetail("run-failed-1");
    assert.equal(detail.id, "run-failed-1");

    assert.equal(isVerificationForbiddenError(new ApiHttpError(403, "Denied")), true);
    assert.equal(isVerificationNotFoundError(new ApiHttpError(404, "Missing")), true);
  });
});
