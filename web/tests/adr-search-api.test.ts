import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { User } from "oidc-client-ts";

import { ApiHttpError } from "@/lib/api-client";
import { getUserManager, resetUserManagerForTesting } from "@/lib/auth";
import {
  buildADRSearchQueryString,
  extractRedactedTokens,
  formatShortAdrId,
  formatShortDate,
  formatSimilarityPercent,
  formatUtcTimestamp,
  getSimilarityTier,
  isSearchRebuilding,
  isServiceUnavailableError,
  searchADRs,
} from "@/lib/adr-search-api";
import type { ADRSearchResponse } from "@/types/adr-search";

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

function installMockBrowserEnvironment(accessToken = "adr-search-jwt") {
  const parsed = new URL("https://manta.example.com/semantic-search");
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
      sub: "user-1",
      iss: "http://localhost:8080/realms/manta",
      aud: "manta-portal",
      exp: futureExp,
      iat: futureExp - 3600,
    },
  });
  manager.getUser = async () => user;
}

describe("adr-search-api helpers and HTTP client", () => {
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

  it("serializes query params with bounds clamping and omits min_similarity in catalog mode", () => {
    assert.equal(buildADRSearchQueryString({}), "");

    const qsSearch = buildADRSearchQueryString({
      q: "  guaranteed event delivery  ",
      limit: 100,
      minSimilarity: 0.65,
      architecturePattern: " Event-Driven ",
      visibility: " tenant_private ",
      projectId: "proj-1",
    });
    assert.equal(
      qsSearch,
      "q=guaranteed+event+delivery&limit=50&min_similarity=0.65&architecture_pattern=Event-Driven&visibility=TENANT_PRIVATE&project_id=proj-1",
    );

    const qsCatalog = buildADRSearchQueryString({
      q: "   ",
      limit: 0,
      minSimilarity: 0.8,
      visibility: "global",
    });
    assert.equal(qsCatalog, "limit=1&visibility=GLOBAL");
  });

  it("detects index rebuild state from both rebuilding boolean and reindex_status", () => {
    assert.equal(isSearchRebuilding(null), false);
    assert.equal(
      isSearchRebuilding({ rebuilding: false, reindex_status: "idle" }),
      false,
    );
    assert.equal(
      isSearchRebuilding({ rebuilding: false, reindex_status: "completed" }),
      false,
    );
    assert.equal(
      isSearchRebuilding({ rebuilding: true, reindex_status: "idle" }),
      true,
    );
    assert.equal(
      isSearchRebuilding({ rebuilding: false, reindex_status: "QUEUED" }),
      true,
    );
    assert.equal(
      isSearchRebuilding({ rebuilding: false, reindex_status: "running" }),
      true,
    );
  });

  it("formats similarity percentages, tiers, redacted tokens, dates, and IDs", () => {
    assert.equal(formatSimilarityPercent(null), null);
    assert.equal(formatSimilarityPercent(0.942), "94%");
    assert.equal(formatSimilarityPercent(1.4), "100%");

    assert.equal(getSimilarityTier(null), null);
    assert.equal(getSimilarityTier(0.87), "high");
    assert.equal(getSimilarityTier(0.65), "medium");
    assert.equal(getSimilarityTier(0.4), "low");

    assert.deepEqual(
      extractRedactedTokens(
        "Connect [REDACTED_COMPANY_NAME] to [REDACTED_IP_ADDRESS] and [REDACTED_COMPANY_NAME].",
      ),
      ["[REDACTED_COMPANY_NAME]", "[REDACTED_IP_ADDRESS]"],
    );

    assert.equal(
      formatShortAdrId("014a9b10-aaaa-4444-8888-111111111111"),
      "ADR-014A9B10",
    );
    assert.equal(formatShortDate("2026-11-28T14:22:00Z"), "Nov 28, 2026");
    assert.equal(formatUtcTimestamp("2026-11-28T14:22:00Z"), "2026-11-28 14:22 UTC");
    assert.equal(formatUtcTimestamp(null), "Pending");

    assert.equal(
      isServiceUnavailableError(new ApiHttpError(503, "Embedding unavailable")),
      true,
    );
    assert.equal(
      isServiceUnavailableError(new ApiHttpError(500, "Server error")),
      false,
    );
    assert.equal(isServiceUnavailableError(new Error("generic")), false);
  });

  it("calls GET /api/v1/search/adrs with bearer auth and throws typed 503 error", async () => {
    let calledUrl = "";
    let calledAuth = "";

    const samplePayload: ADRSearchResponse = {
      query: "outbox",
      items: [],
      total: 0,
      rebuilding: false,
      reindex_status: "idle",
      reindexed_count: 0,
      reindex_total_count: 0,
      ai_processing_mode: "local_only",
      active_embedding_dimensions: 384,
      active_embedding_model: "bge-small-en-v1.5",
      available_patterns: ["Event-Driven"],
    };

    Object.defineProperty(globalThis, "fetch", {
      value: async (input: URL | RequestInfo, init?: RequestInit) => {
        calledUrl = String(input);
        calledAuth =
          (init?.headers as Record<string, string>)?.Authorization ?? "";
        return new Response(JSON.stringify(samplePayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      configurable: true,
      writable: true,
    });

    const result = await searchADRs({ q: "outbox", limit: 20 });
    assert.equal(
      calledUrl,
      "https://api.manta.example.com/api/v1/search/adrs?q=outbox&limit=20",
    );
    assert.equal(calledAuth, "Bearer adr-search-jwt");
    assert.equal(result.active_embedding_dimensions, 384);

    Object.defineProperty(globalThis, "fetch", {
      value: async () =>
        new Response(
          JSON.stringify({ detail: "AI embedding service unavailable" }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" },
          },
        ),
      configurable: true,
      writable: true,
    });

    await assert.rejects(
      () => searchADRs({ q: "outbox" }),
      (err: unknown) =>
        isServiceUnavailableError(err) &&
        err instanceof ApiHttpError &&
        err.detail === "AI embedding service unavailable",
    );
  });
});
