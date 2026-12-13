import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { User } from "oidc-client-ts";

import { ApiHttpError } from "@/lib/api-client";
import { getUserManager, resetUserManagerForTesting } from "@/lib/auth";
import {
  buildScipFlowElements,
  mergeScipCallerLookupIntoGraph,
} from "@/lib/scip-flow-layout";
import {
  getScipGraph,
  getScipSymbolCallers,
  isForbiddenError,
} from "@/lib/scip-index-api";
import type { ScipCallerLookupResponse, ScipGraphResponse } from "@/types/scip-graph";

const originalFetch = globalThis.fetch;
const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetUserManagerForTesting();
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  }
});

const BASE_GRAPH: ScipGraphResponse = {
  project_id: "proj-1",
  repository_id: "repo-1",
  commit_sha: "abc1234",
  freshness: "FRESH",
  symbols_count: 3,
  lookup_ms: 0.4,
  nodes: [
    {
      id: "sym:webhook",
      display_name: "handleCheckoutWebhook()",
      file_path: "src/routes/webhooks.py",
      line: 42,
      kind: "function",
      enclosing_symbol: "webhooks",
    },
    {
      id: "sym:process",
      display_name: "processPayment()",
      file_path: "src/services/payment.py",
      line: 84,
      kind: "method",
      enclosing_symbol: "PaymentService",
    },
    {
      id: "sym:lock",
      display_name: "acquireRedisLock()",
      file_path: "src/lib/redis.py",
      line: 19,
      kind: "function",
      enclosing_symbol: "redis",
    },
  ],
  edges: [
    { source: "sym:webhook", target: "sym:process", relation: "CALLS" },
    { source: "sym:process", target: "sym:lock", relation: "CALLS" },
  ],
};

describe("TASK-408-2: SCIP edge accuracy, neighbor expansion & ABAC 403 handling", () => {
  it("renders exact React Flow edge IDs, sources, targets, and relations for symbol selection", () => {
    const flow = buildScipFlowElements(BASE_GRAPH, {
      focusSymbolId: "sym:process",
      selectedSymbolId: "sym:process",
    });

    assert.equal(flow.edges.length, 2);
    assert.deepEqual(
      flow.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        relation: e.data?.relation,
      })),
      [
        {
          id: "sym:webhook__CALLS__sym:process",
          source: "sym:webhook",
          target: "sym:process",
          relation: "CALLS",
        },
        {
          id: "sym:process__CALLS__sym:lock",
          source: "sym:process",
          target: "sym:lock",
          relation: "CALLS",
        },
      ],
    );
  });

  it("merges bidirectional caller and callee neighbors without duplicating edges", () => {
    const lookup: ScipCallerLookupResponse = {
      repository_id: "repo-1",
      commit_sha: "abc1234",
      target_symbol: "sym:webhook",
      node: BASE_GRAPH.nodes[0],
      callers: [
        {
          id: "sym:sig",
          display_name: "verifyWebhookSignature()",
          file_path: "src/app/security.py",
          line: 14,
          kind: "function",
          enclosing_symbol: "security",
        },
      ],
      callees: [BASE_GRAPH.nodes[1]], // already exists in BASE_GRAPH
      lookup_ms: 0.35,
    };

    const firstMerge = mergeScipCallerLookupIntoGraph(BASE_GRAPH, lookup);
    assert.equal(firstMerge.addedNodesCount, 1);
    assert.equal(firstMerge.addedEdgesCount, 1);
    assert.equal(firstMerge.graph.nodes.length, 4);
    assert.equal(firstMerge.graph.edges.length, 3);

    // Repeating merge with same lookup is idempotent
    const secondMerge = mergeScipCallerLookupIntoGraph(firstMerge.graph, lookup);
    assert.equal(secondMerge.addedNodesCount, 0);
    assert.equal(secondMerge.addedEdgesCount, 0);
    assert.equal(secondMerge.graph.edges.length, 3);
  });

  it("propagates HTTP 403 ABAC denial cleanly for getScipGraph and getScipSymbolCallers", async () => {
    const noopStorage = {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    };
    Object.defineProperty(globalThis, "window", {
      value: {
        location: {
          href: "https://manta.example.com/refactoring-verification",
          origin: "https://manta.example.com",
          hostname: "manta.example.com",
          protocol: "https:",
        },
        localStorage: noopStorage,
        sessionStorage: noopStorage,
        dispatchEvent: () => true,
        __MANTA_RUNTIME_CONFIG__: Object.freeze({
          apiUrl: "https://api.manta.example.com",
          keycloakUrl: "https://auth.manta.example.com",
          keycloakRealm: "manta",
          keycloakClientId: "manta-portal",
        }),
      },
      configurable: true,
      writable: true,
    });
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    getUserManager().getUser = async () =>
      new User({
        access_token: "tok-abac",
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

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          detail: "Access denied: user is not a member of this project.",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    await assert.rejects(
      () => getScipGraph("proj-restricted"),
      (err: unknown) => err instanceof ApiHttpError && isForbiddenError(err) && err.status === 403,
    );

    await assert.rejects(
      () =>
        getScipSymbolCallers("repo-restricted", {
          symbol: "sym:process",
          depth: 1,
        }),
      (err: unknown) => err instanceof ApiHttpError && isForbiddenError(err) && err.status === 403,
    );
  });
});
