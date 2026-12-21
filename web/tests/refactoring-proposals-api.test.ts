import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { User } from "oidc-client-ts";
import { ApiHttpError } from "@/lib/api-client";
import { getUserManager, resetUserManagerForTesting } from "@/lib/auth";
import {
  analyzeRefactoring,
  buildRefactoringSuggestionsQueryString,
  extractDiffFilePaths,
  extractScipParityConflict,
  extractStructuredErrorCode,
  formatTechDebtScore,
  getRefactoringSuggestion,
  isVerificationEndpointPendingError,
  listRefactoringSuggestions,
  normalizeProposalVerdict,
  parseUnifiedDiff,
  triggerSuggestionVerification,
} from "@/lib/refactoring-proposals-api";
import type {
  RefactoringAnalysisResponse,
  RefactoringSuggestionItem,
  RefactoringSuggestionListResponse,
} from "@/types/refactoring-proposals";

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

function installMockBrowserEnvironment(accessToken = "proposal-jwt") {
  const parsed = new URL("https://manta.example.com/refactoring-verification");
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
      sub: "arch-1",
      iss: "https://auth.manta.example.com/realms/manta",
      aud: "manta-portal",
      exp: futureExp,
      iat: futureExp - 3600,
    },
  });
  manager.getUser = async () => user;
}

const SAMPLE_DIFF = [
  "diff --git a/src/services/payment.py b/src/services/payment.py",
  "--- a/src/services/payment.py",
  "+++ b/src/services/payment.py",
  "@@ -10,4 +10,5 @@ def process_payment(order_id: str) -> bool:",
  "     validate_order(order_id)",
  "-    charge_gateway(order_id)",
  "+    with acquire_idempotency_lock(order_id):",
  "+        charge_gateway(order_id)",
  "     return True",
].join("\n");

const SAMPLE_SUGGESTION: RefactoringSuggestionItem = {
  id: "sugg-1",
  tenant_id: "tenant-1",
  analysis_id: "analysis-1",
  project_id: "proj-1",
  repository_id: "repo-1",
  pull_request_id: null,
  reviewed_by: null,
  status: "UNVERIFIED",
  proposed_diff: SAMPLE_DIFF,
  generated_unit_tests: "def test_idempotency_lock():\n    assert process_payment('o-1') is True\n",
  tech_debt_score: 42.5,
  commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
  created_at: "2026-12-10T21:00:00Z",
};

describe("refactoring-proposals-api helpers & HTTP client", () => {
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

  it("builds suggestion list query strings with bounds clamping and normalization", () => {
    assert.equal(buildRefactoringSuggestionsQueryString(), "");
    assert.equal(
      buildRefactoringSuggestionsQueryString({
        project_id: " proj-1 ",
        repository_id: " repo-1 ",
        status: " unverified ",
        limit: 999,
        offset: -5,
      }),
      "?project_id=proj-1&repository_id=repo-1&status=UNVERIFIED&limit=200&offset=0",
    );
  });

  it("parses unified diff files, line numbers, additions, and deletions cleanly", () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF);
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.additions, 2);
    assert.equal(parsed.deletions, 1);
    assert.equal(parsed.files[0].path, "src/services/payment.py");

    const addLines = parsed.files[0].lines.filter((l) => l.type === "add");
    assert.equal(addLines.length, 2);
    assert.equal(addLines[0].newLine, 11);
    assert.equal(addLines[1].newLine, 12);

    const delLines = parsed.files[0].lines.filter((l) => l.type === "delete");
    assert.equal(delLines.length, 1);
    assert.equal(delLines[0].oldLine, 11);

    assert.deepEqual(extractDiffFilePaths(SAMPLE_DIFF), [
      "src/services/payment.py",
    ]);
    assert.equal(parseUnifiedDiff("").files.length, 0);
  });

  it("normalizes canonical verdicts, debt score, and structured 409/404 errors", () => {
    assert.equal(normalizeProposalVerdict("UNVERIFIED"), "UNVERIFIED");
    assert.equal(
      normalizeProposalVerdict("VERIFIED_AGAINST_DEFINED_CHECKS"),
      "VERIFIED_AGAINST_DEFINED_CHECKS",
    );
    assert.equal(
      normalizeProposalVerdict("passed"),
      "VERIFIED_AGAINST_DEFINED_CHECKS",
    );
    assert.equal(
      normalizeProposalVerdict("VERIFICATION_FAILED"),
      "VERIFICATION_FAILED",
    );
    assert.equal(normalizeProposalVerdict("RUNNING"), "RUNNING");
    assert.equal(normalizeProposalVerdict("unknown"), "UNVERIFIED");

    assert.equal(formatTechDebtScore(42.54), "42.5 / 100");
    assert.equal(formatTechDebtScore(null), "—");

    const conflictErr = new ApiHttpError(
      409,
      "SCIP index commit SHA does not match repository HEAD SHA",
      "SCIP index commit SHA does not match repository HEAD SHA",
      "req-409",
      {
        detail: {
          code: "SCIP_INDEX_STALE",
          message: "SCIP index commit SHA does not match repository HEAD SHA",
          project_id: "proj-1",
          repository_id: "repo-2",
          repository_head_sha: "c92d01a8f40b",
          scip_index_metadata_sha: "4a19e721b3c4",
          queue: "arq:queue:high",
          reindex_job_id: "job-high-409",
          reindex_jobs: [],
          stale_repositories: [],
        },
      },
    );

    const conflict = extractScipParityConflict(conflictErr);
    assert.ok(conflict);
    assert.equal(conflict.reindex_job_id, "job-high-409");
    assert.equal(extractStructuredErrorCode(conflictErr), "SCIP_INDEX_STALE");
    assert.equal(
      extractScipParityConflict(new ApiHttpError(500, "Server error")),
      null,
    );

    assert.equal(
      isVerificationEndpointPendingError(new ApiHttpError(404, "Not found")),
      false,
    );
    assert.equal(
      isVerificationEndpointPendingError(new ApiHttpError(405, "Method not allowed")),
      true,
    );
    assert.equal(
      isVerificationEndpointPendingError(new ApiHttpError(501, "Not implemented")),
      true,
    );
    assert.equal(
      isVerificationEndpointPendingError(new ApiHttpError(403, "Forbidden")),
      false,
    );
  });

  it("calls refactoring analysis, suggestion endpoints, and verification endpoint with structured 409 propagation", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    Object.defineProperty(globalThis, "fetch", {
      value: async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({
          url,
          method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });

        if (method === "GET" && url.includes("/api/v1/refactoring/suggestions?")) {
          const payload: RefactoringSuggestionListResponse = {
            suggestions: [SAMPLE_SUGGESTION],
            total: 1,
          };
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (method === "GET" && url.endsWith("/api/v1/refactoring/suggestions/sugg-1")) {
          return new Response(JSON.stringify(SAMPLE_SUGGESTION), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (method === "POST" && url.endsWith("/projects/proj-stale/analyze")) {
          return new Response(
            JSON.stringify({
              detail: {
                code: "SCIP_INDEX_STALE",
                message: "SCIP stale",
                project_id: "proj-stale",
                repository_id: "repo-2",
                repository_head_sha: "c92d01a",
                scip_index_metadata_sha: "4a19e72",
                queue: "arq:queue:high",
                reindex_job_id: "job-409-1",
                reindex_jobs: [],
                stale_repositories: [],
              },
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }

        if (method === "POST" && url.endsWith("/projects/proj-1/analyze")) {
          const ok: RefactoringAnalysisResponse = {
            analysis_id: "analysis-1",
            project_id: "proj-1",
            repository_id: "repo-1",
            commit_sha: "8f31c0d4",
            repository_head_sha: "8f31c0d4",
            scip_index_metadata_sha: "8f31c0d4",
            scip_index_id: "scip-1",
            parity_verified: true,
            status: "completed",
            symbols_count: 120,
            edges_count: 240,
            graph_loaded_in_ram: true,
            tech_debt_score: 42.5,
            target_symbol: "process_payment",
            callers_count: 3,
            callees_count: 2,
            ai_processing_mode: "cloud_zdr",
            chunks_processed: 1,
            rejected_files: [],
            suggestions: [SAMPLE_SUGGESTION],
            analyses: [],
            created_at: "2026-12-10T21:00:00Z",
          };
          return new Response(JSON.stringify(ok), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (
          method === "POST" &&
          url.endsWith("/api/v1/verification/suggestions/sugg-1/verify")
        ) {
          return new Response(
            JSON.stringify({
              run_id: "run-999",
              suggestion_id: "sugg-1",
              verdict: "VERIFIED_AGAINST_DEFINED_CHECKS",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response("Not Found", { status: 404 });
      },
      configurable: true,
      writable: true,
    });

    const listed = await listRefactoringSuggestions({ project_id: "proj-1" });
    assert.equal(listed.total, 1);

    const detail = await getRefactoringSuggestion("sugg-1");
    assert.equal(detail.id, "sugg-1");

    const analyzed = await analyzeRefactoring("proj-1", {
      repository_id: " repo-1 ",
      head_sha: " 8F31C0D4 ",
      target_symbol: " process_payment ",
    });
    assert.equal(analyzed.suggestions.length, 1);
    assert.deepEqual(JSON.parse(calls[2].body ?? "{}"), {
      repository_id: "repo-1",
      head_sha: "8f31c0d4",
      target_symbol: "process_payment",
    });

    await assert.rejects(
      () => analyzeRefactoring("proj-stale", { repository_id: "repo-2" }),
      (err: unknown) => {
        const parsedConflict = extractScipParityConflict(err);
        return Boolean(parsedConflict && parsedConflict.reindex_job_id === "job-409-1");
      },
    );

    const verified = await triggerSuggestionVerification("sugg-1", {
      workspace_path: "/workspaces/repo-1",
      commit_sha: " 8F31C0D4 ",
      baseline_mutation_score: 0.9,
      skip_mutation: false,
    });
    assert.equal(verified.verdict, "VERIFIED_AGAINST_DEFINED_CHECKS");
    assert.equal(verified.run_id, "run-999");
    const verifyCall = calls.find((c) => c.url.endsWith("/verify"));
    assert.ok(verifyCall?.body);
    assert.deepEqual(JSON.parse(verifyCall.body), {
      workspace_path: "/workspaces/repo-1",
      commit_sha: "8f31c0d4",
      baseline_mutation_score: 0.9,
      skip_mutation: false,
    });
  });
});
