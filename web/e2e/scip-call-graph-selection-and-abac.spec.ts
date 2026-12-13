import { expect, test } from "@playwright/test";
import type {
  ScipCallerLookupResponse,
  ScipGraphNode,
  ScipGraphResponse,
} from "../src/types/scip-graph";
import type { ScipRepositoryStatusItem } from "../src/types/scip-index";
import {
  mockAuthenticatedSession,
  setupStatefulScipIndexApi,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_PAYMENTS_ID = "11111111-1111-1111-1111-111111111101";
const PROJECT_RESTRICTED_ID = "11111111-1111-1111-1111-111111111199";

const REPO_PAYMENTS_ID = "33333333-3333-3333-3333-000000000011";
const REPO_RESTRICTED_ID = "33333333-3333-3333-3333-000000000099";

const PROJECTS = [
  {
    id: PROJECT_PAYMENTS_ID,
    name: "Core Payments",
    slug: "core-payments",
    tenant_id: TENANT_ID,
  },
  {
    id: PROJECT_RESTRICTED_ID,
    name: "Restricted Vault",
    slug: "restricted-vault",
    tenant_id: TENANT_ID,
  },
];

const REPOS: ScipRepositoryStatusItem[] = [
  {
    repository_id: REPO_PAYMENTS_ID,
    project_id: PROJECT_PAYMENTS_ID,
    full_name: "acme/core-payments-api",
    default_branch: "main",
    commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
    latest_commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
    freshness: "FRESH",
    symbols_count: 24180,
    indexer_version: "scip-python 0.4.2",
    indexed_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    graph_loaded_in_ram: true,
    scip_protobuf_storage_uri: "s3://manta-scip/tenants/acme/8f31c0d.scip",
  },
  {
    repository_id: REPO_RESTRICTED_ID,
    project_id: PROJECT_RESTRICTED_ID,
    full_name: "acme/restricted-vault",
    default_branch: "main",
    commit_sha: "99aa11bb22cc33dd44ee55ff6677889900112233",
    latest_commit_sha: "99aa11bb22cc33dd44ee55ff6677889900112233",
    freshness: "FRESH",
    symbols_count: 4200,
    indexer_version: "scip-python 0.4.2",
    indexed_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    graph_loaded_in_ram: true,
    scip_protobuf_storage_uri: "s3://manta-scip/tenants/acme/99aa11b.scip",
  },
];

const NODE_WEBHOOK: ScipGraphNode = {
  id: "scip-py python manta 1.0 routes/webhooks/`handleCheckoutWebhook`().",
  display_name: "handleCheckoutWebhook()",
  file_path: "src/routes/webhooks.py",
  line: 42,
  kind: "function",
  enclosing_symbol: "webhooks",
};

const NODE_PROCESS: ScipGraphNode = {
  id: "scip-py python manta 1.0 services/payment/PaymentService#`processPayment`().",
  display_name: "processPayment()",
  file_path: "src/services/payment.py",
  line: 84,
  kind: "method",
  enclosing_symbol: "PaymentService",
};

const NODE_LOCK: ScipGraphNode = {
  id: "scip-py python manta 1.0 lib/redis/`acquireRedisLock`().",
  display_name: "acquireRedisLock()",
  file_path: "src/lib/redis.py",
  line: 19,
  kind: "function",
  enclosing_symbol: "redis",
};

const NODE_SIGNATURE: ScipGraphNode = {
  id: "scip-py python manta 1.0 app/security/`verifyWebhookSignature`().",
  display_name: "verifyWebhookSignature()",
  file_path: "src/app/security.py",
  line: 14,
  kind: "function",
  enclosing_symbol: "security",
};

const NODE_METRIC: ScipGraphNode = {
  id: "scip-py python manta 1.0 metrics/emitter/`emitLockWaitMetric`().",
  display_name: "emitLockWaitMetric()",
  file_path: "src/metrics/emitter.py",
  line: 61,
  kind: "function",
  enclosing_symbol: "metrics",
};

const INITIAL_GRAPH: ScipGraphResponse = {
  project_id: PROJECT_PAYMENTS_ID,
  repository_id: REPO_PAYMENTS_ID,
  commit_sha: REPOS[0].commit_sha,
  freshness: "FRESH",
  symbols_count: 24180,
  lookup_ms: 0.72,
  nodes: [NODE_WEBHOOK, NODE_PROCESS, NODE_LOCK],
  edges: [
    { source: NODE_WEBHOOK.id, target: NODE_PROCESS.id, relation: "CALLS" },
    { source: NODE_PROCESS.id, target: NODE_LOCK.id, relation: "CALLS" },
  ],
};

const CALLERS_MAP: Record<string, ScipCallerLookupResponse> = {
  [NODE_PROCESS.id]: {
    repository_id: REPO_PAYMENTS_ID,
    commit_sha: REPOS[0].commit_sha ?? "",
    target_symbol: NODE_PROCESS.id,
    node: NODE_PROCESS,
    callers: [NODE_WEBHOOK],
    callees: [NODE_LOCK],
    lookup_ms: 0.41,
  },
  [NODE_WEBHOOK.id]: {
    repository_id: REPO_PAYMENTS_ID,
    commit_sha: REPOS[0].commit_sha ?? "",
    target_symbol: NODE_WEBHOOK.id,
    node: NODE_WEBHOOK,
    callers: [NODE_SIGNATURE],
    callees: [NODE_PROCESS],
    lookup_ms: 0.44,
  },
  [NODE_LOCK.id]: {
    repository_id: REPO_PAYMENTS_ID,
    commit_sha: REPOS[0].commit_sha ?? "",
    target_symbol: NODE_LOCK.id,
    node: NODE_LOCK,
    callers: [NODE_PROCESS],
    callees: [NODE_METRIC],
    lookup_ms: 0.49,
  },
};

test.describe("SCIP Call Graph Selection, Neighbor Expansion & ABAC (TASK-408-2 / SCRUM-624)", () => {
  test("1. Symbol selection renders exact SCIP callers/callees nodes and React Flow edges", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: REPOS,
      graphsByRepo: {
        [REPO_PAYMENTS_ID]: INITIAL_GRAPH,
      },
      callersByRepo: {
        [REPO_PAYMENTS_ID]: CALLERS_MAP,
      },
    });

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_PAYMENTS_ID}`);
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(3);

    // Select processPayment() via symbol search
    const searchInput = page.getByTestId("scip-symbol-search-input");
    await searchInput.fill("processPayment()");
    await page.getByTestId("scip-symbol-lookup-button").click();

    await expect(page.getByTestId("scip-symbol-drawer")).toBeVisible();
    await expect(page.getByTestId("scip-symbol-drawer-name")).toHaveText(
      "processPayment()",
    );

    // Exact callers and callees listed in drawer
    await expect(page.getByTestId("scip-drawer-caller-item")).toHaveCount(1);
    await expect(page.getByTestId("scip-drawer-caller-item")).toContainText(
      "handleCheckoutWebhook()",
    );
    await expect(page.getByTestId("scip-drawer-callee-item")).toHaveCount(1);
    await expect(page.getByTestId("scip-drawer-callee-item")).toContainText(
      "acquireRedisLock()",
    );

    // Exact React Flow nodes & edges rendered
    await expect(page.locator(".react-flow__edge")).toHaveCount(2);
    await expect(
      page.locator(
        `[data-id="${NODE_WEBHOOK.id}__CALLS__${NODE_PROCESS.id}"]`,
      ),
    ).toBeAttached();
    await expect(
      page.locator(`[data-id="${NODE_PROCESS.id}__CALLS__${NODE_LOCK.id}"]`),
    ).toBeAttached();
    await expect(page.getByTestId("scip-graph-stats")).toContainText(
      "3 nodes · 2 edges",
    );
  });

  test("2. Clicking nodes expands upstream caller and downstream callee neighbors with exact SCIP edges", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: PROJECTS,
    });
    const api = await setupStatefulScipIndexApi(page, {
      repositories: REPOS,
      graphsByRepo: {
        [REPO_PAYMENTS_ID]: INITIAL_GRAPH,
      },
      callersByRepo: {
        [REPO_PAYMENTS_ID]: CALLERS_MAP,
      },
    });

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_PAYMENTS_ID}`);
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(3);
    await expect(page.locator(".react-flow__edge")).toHaveCount(2);

    // Click upstream handleCheckoutWebhook() -> expands verifyWebhookSignature() caller
    const webhookNode = page.locator(`[data-symbol-id="${NODE_WEBHOOK.id}"]`);
    await webhookNode.click();

    await expect(page.getByTestId("scip-graph-node")).toHaveCount(4);
    await expect(page.locator(".react-flow__edge")).toHaveCount(3);
    await expect(
      page.locator(`[data-symbol-id="${NODE_SIGNATURE.id}"]`),
    ).toBeVisible();
    await expect(
      page.locator(
        `[data-id="${NODE_SIGNATURE.id}__calls__${NODE_WEBHOOK.id}"]`,
      ),
    ).toBeAttached();

    // Click downstream acquireRedisLock() -> expands emitLockWaitMetric() callee
    const lockNode = page.locator(`[data-symbol-id="${NODE_LOCK.id}"]`);
    await lockNode.click();

    await expect(page.getByTestId("scip-graph-node")).toHaveCount(5);
    await expect(page.locator(".react-flow__edge")).toHaveCount(4);
    await expect(
      page.locator(`[data-symbol-id="${NODE_METRIC.id}"]`),
    ).toBeVisible();
    await expect(
      page.locator(`[data-id="${NODE_LOCK.id}__calls__${NODE_METRIC.id}"]`),
    ).toBeAttached();
    await expect(page.getByTestId("scip-graph-stats")).toContainText(
      "5 nodes · 4 edges",
    );

    // Re-clicking already expanded nodes must not trigger duplicate caller API calls
    const countBeforeReclick = api.getCallerRequests().length;
    await webhookNode.click();
    await lockNode.click();
    expect(api.getCallerRequests().length).toBe(countBeforeReclick);
  });

  test("3. Unauthorized role (SCRUM_MASTER) is denied SCIP Call Graph access", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SCRUM_MASTER"],
      projects: PROJECTS,
    });
    const api = await setupStatefulScipIndexApi(page, {
      repositories: REPOS,
      graphsByRepo: {
        [REPO_PAYMENTS_ID]: INITIAL_GRAPH,
      },
      callersByRepo: {
        [REPO_PAYMENTS_ID]: CALLERS_MAP,
      },
    });

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_PAYMENTS_ID}`);

    await expect(page.getByTestId("scip-rbac-restricted")).toBeVisible();
    await expect(page.getByTestId("scip-rbac-restricted")).toContainText(
      "VIEW_TECH_DEBT_AND_SCIP_GRAPH",
    );
    await expect(page.getByTestId("scip-call-graph-explorer")).toHaveCount(0);
    await expect(page.getByTestId("scip-call-graph-canvas")).toHaveCount(0);
    expect(api.getGraphRequests()).toHaveLength(0);
    expect(api.getCallerRequests()).toHaveLength(0);
  });

  test("4. Unauthorized project (HTTP 403 ABAC denial) blocks graph rendering cleanly", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: REPOS,
      graphsByRepo: {
        [REPO_PAYMENTS_ID]: INITIAL_GRAPH,
      },
    });

    // Override /scip-graph for restricted project to return HTTP 403 ABAC denial
    await page.route(
      `**/api/v1/refactoring/projects/${PROJECT_RESTRICTED_ID}/scip-graph**`,
      async (route) => {
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({
            detail: "Access denied: user is not a member of this project.",
          }),
        });
      },
    );

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_RESTRICTED_ID}`);

    await expect(page.getByTestId("scip-explorer-error")).toBeVisible();
    await expect(page.getByTestId("scip-explorer-error")).toContainText(
      "Access denied: user is not a member of this project.",
    );
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(0);
  });
});
