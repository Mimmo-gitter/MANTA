import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { User } from "oidc-client-ts";

import { ApiHttpError } from "@/lib/api-client";
import { getUserManager, resetUserManagerForTesting } from "@/lib/auth";
import {
  computeScipSummary,
  filterScipRepositories,
  formatRelativeIndexedAt,
  formatShortSha,
  formatSymbolCount,
  formatUtcTimestamp,
  getScipGraph,
  getScipSymbolCallers,
  isForbiddenError,
  listScipIndexes,
  normalizeCommitShaInput,
  triggerScipIndex,
  validateCommitShaInput,
} from "@/lib/scip-index-api";
import type {
  ScipCallerLookupResponse,
  ScipGraphResponse,
} from "@/types/scip-graph";
import type {
  ScipIndexStatusListResponse,
  ScipRepositoryStatusItem,
  TriggerScipIndexResponse,
} from "@/types/scip-index";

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

function installMockBrowserEnvironment(accessToken = "scip-jwt") {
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
      sub: "dev-1",
      iss: "https://auth.manta.example.com/realms/manta",
      aud: "manta-portal",
      exp: futureExp,
      iat: futureExp - 3600,
    },
  });
  manager.getUser = async () => user;
}

const SAMPLE_REPOS: ScipRepositoryStatusItem[] = [
  {
    repository_id: "repo-1",
    project_id: "proj-a",
    full_name: "acme/core-payments-api",
    default_branch: "main",
    commit_sha: "8f31c0d4e2a9",
    latest_commit_sha: "8f31c0d4e2a9",
    freshness: "FRESH",
    symbols_count: 24180,
    indexer_version: "scip-python 0.4.2",
    indexed_at: "2026-12-04T15:50:00Z",
    graph_loaded_in_ram: true,
    scip_protobuf_storage_uri: "s3://scip/repo-1.scip",
  },
  {
    repository_id: "repo-2",
    project_id: "proj-b",
    full_name: "acme/order-orchestrator",
    default_branch: "main",
    commit_sha: "4a19e721b3c4",
    latest_commit_sha: "c92d01a8f40b",
    freshness: "STALE",
    symbols_count: 16420,
    indexer_version: "scip-ts 0.3.14",
    indexed_at: "2026-12-02T09:14:00Z",
    graph_loaded_in_ram: true,
    scip_protobuf_storage_uri: "s3://scip/repo-2.scip",
  },
  {
    repository_id: "repo-3",
    project_id: "proj-a",
    full_name: "acme/ledger-reconciler",
    default_branch: "develop",
    commit_sha: null,
    latest_commit_sha: "e71b30f99100",
    freshness: "MISSING",
    symbols_count: 0,
    indexer_version: null,
    indexed_at: null,
    graph_loaded_in_ram: false,
    scip_protobuf_storage_uri: null,
  },
];

describe("scip-index-api helpers and HTTP client", () => {
  beforeEach(() => {
    resetUserManagerForTesting();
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

  it("normalizes and validates optional commit SHA inputs cleanly", () => {
    assert.equal(normalizeCommitShaInput("   "), null);
    assert.equal(normalizeCommitShaInput("  8F31C0D4E2  "), "8f31c0d4e2");

    assert.equal(validateCommitShaInput(""), null);
    assert.equal(validateCommitShaInput("c92d01a"), null);
    assert.equal(
      validateCommitShaInput("xyz1234"),
      "Commit SHA must contain 7 to 40 hexadecimal characters (0–9, a–f).",
    );
    assert.equal(
      validateCommitShaInput("abc"),
      "Commit SHA must contain 7 to 40 hexadecimal characters (0–9, a–f).",
    );
  });

  it("aggregates KPI summary and filters repositories by text, project, and freshness", () => {
    const summary = computeScipSummary(SAMPLE_REPOS);
    assert.deepEqual(summary, {
      totalRepositories: 3,
      freshCount: 1,
      staleCount: 1,
      missingCount: 1,
      totalSymbols: 40600,
      ramLoadedCount: 2,
    });

    assert.equal(filterScipRepositories(SAMPLE_REPOS, {}).length, 3);
    assert.deepEqual(
      filterScipRepositories(SAMPLE_REPOS, { freshness: "STALE" }).map(
        (r) => r.repository_id,
      ),
      ["repo-2"],
    );
    assert.deepEqual(
      filterScipRepositories(SAMPLE_REPOS, { projectId: "proj-a" }).map(
        (r) => r.repository_id,
      ),
      ["repo-1", "repo-3"],
    );
    assert.deepEqual(
      filterScipRepositories(SAMPLE_REPOS, { search: "c92d01a" }).map(
        (r) => r.repository_id,
      ),
      ["repo-2"],
    );
  });

  it("formats SHA values, symbol counts, timestamps, and 403 error checks", () => {
    assert.equal(formatShortSha(null), "None");
    assert.equal(formatShortSha("8f31c0d4e2a9"), "8f31c0d");
    assert.equal(formatSymbolCount(24180), "24,180");
    assert.equal(formatUtcTimestamp("2026-12-02T09:14:00Z"), "2026-12-02 09:14 UTC");
    assert.equal(formatUtcTimestamp(null), "Never indexed");

    const nowMs = new Date("2026-12-04T16:02:00Z").getTime();
    assert.equal(formatRelativeIndexedAt("2026-12-04T15:50:00Z", nowMs), "12m ago");
    assert.equal(formatRelativeIndexedAt(null, nowMs), "Never indexed");

    assert.equal(isForbiddenError(new ApiHttpError(403, "Forbidden")), true);
    assert.equal(isForbiddenError(new ApiHttpError(404, "Not found")), false);
  });

  it("calls GET /scip-indexes and POST /repositories/{id}/scip-index cleanly", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    const listResponse: ScipIndexStatusListResponse = {
      repositories: SAMPLE_REPOS,
      total: 3,
    };
    const triggerResponse: TriggerScipIndexResponse = {
      job_id: "job-scip-123",
      repository_id: "repo-2",
      commit_sha: "c92d01a8f40b",
      priority: "high",
      queue: "arq:queue:high",
      status: "queued",
    };

    Object.defineProperty(globalThis, "fetch", {
      value: async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({
          url,
          method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        const payload = method === "POST" ? triggerResponse : listResponse;
        return new Response(JSON.stringify(payload), {
          status: method === "POST" ? 202 : 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      configurable: true,
      writable: true,
    });

    const listRes = await listScipIndexes("proj-a");
    assert.equal(listRes.total, 3);
    assert.equal(
      calls[0].url,
      "https://api.manta.example.com/api/v1/refactoring/scip-indexes?project_id=proj-a",
    );

    const trigRes = await triggerScipIndex("repo-2", {
      commit_sha: "  C92D01A8F40B ",
      priority: "high",
    });
    assert.equal(trigRes.job_id, "job-scip-123");
    assert.equal(
      calls[1].url,
      "https://api.manta.example.com/api/v1/refactoring/repositories/repo-2/scip-index",
    );
    assert.equal(
      calls[1].body,
      JSON.stringify({ priority: "high", commit_sha: "c92d01a8f40b" }),
    );
  });

  it("calls GET /scip-graph and GET /scip-index/callers with clamped query params and handles 404", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    let force404 = false;

    const sampleGraph: ScipGraphResponse = {
      project_id: "proj-a",
      repository_id: "repo-1",
      commit_sha: "8f31c0d4e2a9",
      freshness: "FRESH",
      symbols_count: 24180,
      nodes: [],
      edges: [],
      lookup_ms: 0.84,
    };

    const sampleLookup: ScipCallerLookupResponse = {
      repository_id: "repo-1",
      commit_sha: "8f31c0d4e2a9",
      target_symbol: "processPayment()",
      node: null,
      callers: [],
      callees: [],
      lookup_ms: 0.45,
    };

    Object.defineProperty(globalThis, "fetch", {
      value: async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({ url, auth: headers.get("Authorization") });

        if (force404) {
          return new Response(JSON.stringify({ detail: "SCIP index missing" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }

        const payload = url.includes("/scip-index/callers")
          ? sampleLookup
          : sampleGraph;
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      configurable: true,
      writable: true,
    });

    const graphRes = await getScipGraph("proj-a", {
      repository_id: " repo-1 ",
      root_symbol: " processPayment() ",
      depth: 99,
      limit: 900,
    });
    assert.equal(graphRes.repository_id, "repo-1");
    assert.equal(calls[0].auth, "Bearer scip-jwt");
    assert.equal(
      calls[0].url,
      "https://api.manta.example.com/api/v1/refactoring/projects/proj-a/scip-graph?repository_id=repo-1&root_symbol=processPayment%28%29&depth=4&limit=500",
    );

    const callersRes = await getScipSymbolCallers("repo-1", {
      symbol: "  processPayment()  ",
      depth: 0,
      limit: 0,
    });
    assert.equal(callersRes.lookup_ms, 0.45);
    assert.equal(
      calls[1].url,
      "https://api.manta.example.com/api/v1/refactoring/repositories/repo-1/scip-index/callers?symbol=processPayment%28%29&depth=1&limit=1",
    );

    force404 = true;
    await assert.rejects(
      () => getScipGraph("proj-a", { repository_id: "repo-1" }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 404,
    );
  });
});
