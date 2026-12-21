import { expect, test } from "@playwright/test";
import type {
  ScipCallerLookupResponse,
  ScipGraphNode,
  ScipGraphResponse,
} from "../src/types/scip-graph";
import type { ScipRepositoryStatusItem } from "../src/types/scip-index";
import {
  fulfillCorsJson,
  mockAuthenticatedSession,
  setupStatefulScipIndexApi,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_PAYMENTS_ID = "11111111-1111-1111-1111-111111111101";
const PROJECT_ORDERS_ID = "11111111-1111-1111-1111-111111111102";

const REPO_FRESH_ID = "33333333-3333-3333-3333-000000000001";
const REPO_STALE_ID = "33333333-3333-3333-3333-000000000002";
const REPO_MISSING_ID = "33333333-3333-3333-3333-000000000003";

const SAMPLE_PROJECTS = [
  {
    id: PROJECT_PAYMENTS_ID,
    name: "Core Payments",
    slug: "core-payments",
    tenant_id: TENANT_ID,
  },
  {
    id: PROJECT_ORDERS_ID,
    name: "Order Platform",
    slug: "order-platform",
    tenant_id: TENANT_ID,
  },
];

const SAMPLE_REPOS: ScipRepositoryStatusItem[] = [
  {
    repository_id: REPO_FRESH_ID,
    project_id: PROJECT_PAYMENTS_ID,
    full_name: "acme/core-payments-api",
    default_branch: "main",
    commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
    latest_commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
    freshness: "FRESH",
    symbols_count: 24180,
    indexer_version: "scip-python 0.4.2",
    indexed_at: new Date(Date.now() - 12 * 60_000).toISOString(),
    graph_loaded_in_ram: true,
    scip_protobuf_storage_uri: "s3://manta-scip/tenants/acme/8f31c0d.scip",
  },
  {
    repository_id: REPO_STALE_ID,
    project_id: PROJECT_ORDERS_ID,
    full_name: "acme/order-orchestrator",
    default_branch: "main",
    commit_sha: "4a19e721b3c411223344556677889900ddeeff11",
    latest_commit_sha: "c92d01a8f40b91042c2233445566778899001122",
    freshness: "STALE",
    symbols_count: 16420,
    indexer_version: "scip-ts 0.3.14",
    indexed_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
    graph_loaded_in_ram: true,
    scip_protobuf_storage_uri: "s3://manta-scip/tenants/acme/4a19e72.scip",
  },
  {
    repository_id: REPO_MISSING_ID,
    project_id: PROJECT_PAYMENTS_ID,
    full_name: "acme/ledger-reconciler",
    default_branch: "develop",
    commit_sha: null,
    latest_commit_sha: "e71b30f99100aabbccddeeff0011223344556677",
    freshness: "MISSING",
    symbols_count: 0,
    indexer_version: null,
    indexed_at: null,
    graph_loaded_in_ram: false,
    scip_protobuf_storage_uri: null,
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

const NODE_EXPANDED_CALLER: ScipGraphNode = {
  id: "scip-py python manta 1.0 app/main/`verifyWebhookSignature`().",
  display_name: "verifyWebhookSignature()",
  file_path: "src/app/security.py",
  line: 14,
  kind: "function",
  enclosing_symbol: "security",
};

const NODE_EXPANDED_CALLEE: ScipGraphNode = {
  id: "scip-py python manta 1.0 metrics/emitter/`emitLockWaitMetric`().",
  display_name: "emitLockWaitMetric()",
  file_path: "src/metrics/emitter.py",
  line: 61,
  kind: "function",
  enclosing_symbol: "metrics",
};

const NODE_OFF_SLICE: ScipGraphNode = {
  id: "scip-py python manta 1.0 jobs/refunds/`reconcileRefunds`().",
  display_name: "reconcileRefunds()",
  file_path: "src/jobs/refunds.py",
  line: 108,
  kind: "function",
  enclosing_symbol: "refunds",
};

const INITIAL_FRESH_GRAPH: ScipGraphResponse = {
  project_id: PROJECT_PAYMENTS_ID,
  repository_id: REPO_FRESH_ID,
  commit_sha: SAMPLE_REPOS[0].commit_sha,
  freshness: "FRESH",
  symbols_count: 24180,
  lookup_ms: 0.78,
  nodes: [NODE_WEBHOOK, NODE_PROCESS, NODE_LOCK],
  edges: [
    { source: NODE_WEBHOOK.id, target: NODE_PROCESS.id, relation: "calls" },
    { source: NODE_PROCESS.id, target: NODE_LOCK.id, relation: "calls" },
  ],
};

const STALE_GRAPH: ScipGraphResponse = {
  project_id: PROJECT_ORDERS_ID,
  repository_id: REPO_STALE_ID,
  commit_sha: SAMPLE_REPOS[1].commit_sha,
  freshness: "STALE",
  symbols_count: 16420,
  lookup_ms: 0.92,
  nodes: [
    {
      id: "scip-ts npm orders 1.0 src/order/`dispatchOrder`().",
      display_name: "dispatchOrder()",
      file_path: "src/order/dispatch.ts",
      line: 30,
      kind: "function",
      enclosing_symbol: "order",
    },
  ],
  edges: [],
};

const CALLERS_MAP_FRESH: Record<string, ScipCallerLookupResponse> = {
  [NODE_LOCK.id]: {
    repository_id: REPO_FRESH_ID,
    commit_sha: SAMPLE_REPOS[0].commit_sha ?? "",
    target_symbol: NODE_LOCK.id,
    node: NODE_LOCK,
    callers: [NODE_PROCESS],
    callees: [NODE_EXPANDED_CALLEE],
    lookup_ms: 0.51,
  },
  [NODE_WEBHOOK.id]: {
    repository_id: REPO_FRESH_ID,
    commit_sha: SAMPLE_REPOS[0].commit_sha ?? "",
    target_symbol: NODE_WEBHOOK.id,
    node: NODE_WEBHOOK,
    callers: [NODE_EXPANDED_CALLER],
    callees: [NODE_PROCESS],
    lookup_ms: 0.44,
  },
  [NODE_PROCESS.id]: {
    repository_id: REPO_FRESH_ID,
    commit_sha: SAMPLE_REPOS[0].commit_sha ?? "",
    target_symbol: NODE_PROCESS.id,
    node: NODE_PROCESS,
    callers: [NODE_WEBHOOK],
    callees: [NODE_LOCK],
    lookup_ms: 0.39,
  },
  "reconcileRefunds()": {
    repository_id: REPO_FRESH_ID,
    commit_sha: SAMPLE_REPOS[0].commit_sha ?? "",
    target_symbol: "reconcileRefunds()",
    node: NODE_OFF_SLICE,
    callers: [NODE_PROCESS],
    callees: [],
    lookup_ms: 0.47,
  },
  [NODE_OFF_SLICE.id]: {
    repository_id: REPO_FRESH_ID,
    commit_sha: SAMPLE_REPOS[0].commit_sha ?? "",
    target_symbol: NODE_OFF_SLICE.id,
    node: NODE_OFF_SLICE,
    callers: [NODE_PROCESS],
    callees: [],
    lookup_ms: 0.47,
  },
};

test.describe("SCIP Call Graph Explorer (TASK-408-1 / SCRUM-623)", () => {
  test("1. Opens Call Graph Explorer from Index Matrix row, renders live React Flow nodes/edges, MiniMap & zoom controls with zero horizontal overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    const api = await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_REPOS,
      graphsByRepo: {
        [REPO_FRESH_ID]: INITIAL_FRESH_GRAPH,
        [REPO_STALE_ID]: STALE_GRAPH,
      },
      callersByRepo: {
        [REPO_FRESH_ID]: CALLERS_MAP_FRESH,
      },
    });

    await page.goto("/refactoring-verification");

    await expect(
      page.getByTestId(`scip-explore-graph-button-${REPO_FRESH_ID}`),
    ).toBeVisible();
    await page.getByTestId(`scip-explore-graph-button-${REPO_FRESH_ID}`).click();

    await expect(page.getByTestId("scip-call-graph-explorer")).toBeVisible();
    await expect(page.getByTestId("scip-call-graph-canvas")).toBeVisible();

    const nodes = page.getByTestId("scip-graph-node");
    await expect(nodes).toHaveCount(3);
    await expect(page.getByTestId("scip-graph-stats")).toContainText(
      "3 nodes · 2 edges",
    );
    await expect(page.locator(".react-flow__controls")).toBeVisible();
    await expect(page.locator(".react-flow__minimap")).toBeVisible();

    expect(api.getGraphRequests().length).toBeGreaterThanOrEqual(1);
    expect(api.getGraphRequests()[0].repositoryId).toBe(REPO_FRESH_ID);

    const hasOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(hasOverflow).toBe(false);
  });

  test("2. Supports symbol search autocomplete, direct off-slice lookup, and clean Symbol Not Found state", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_REPOS,
      graphsByRepo: {
        [REPO_FRESH_ID]: (url) => {
          const root = url.searchParams.get("root_symbol");
          if (root === NODE_OFF_SLICE.id) {
            return {
              ...INITIAL_FRESH_GRAPH,
              nodes: [NODE_PROCESS, NODE_OFF_SLICE],
              edges: [
                {
                  source: NODE_PROCESS.id,
                  target: NODE_OFF_SLICE.id,
                  relation: "calls",
                },
              ],
            };
          }
          return INITIAL_FRESH_GRAPH;
        },
      },
      callersByRepo: {
        [REPO_FRESH_ID]: CALLERS_MAP_FRESH,
      },
    });

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_FRESH_ID}`);
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(3);

    // Search unknown symbol -> clean inline error
    const searchInput = page.getByTestId("scip-symbol-search-input");
    await searchInput.fill("missingSymbolNowhere");
    await page.getByTestId("scip-symbol-lookup-button").click();
    await expect(page.getByTestId("scip-symbol-lookup-error")).toContainText(
      'Symbol "missingSymbolNowhere" not found in SCIP index.',
    );
    // Graph stays intact
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(3);

    // Search off-slice known backend symbol -> resolves and focuses root
    await searchInput.fill("reconcileRefunds()");
    await page.getByTestId("scip-symbol-lookup-button").click();

    await expect(page.getByTestId("scip-symbol-drawer")).toBeVisible();
    await expect(page.getByTestId("scip-symbol-drawer-name")).toHaveText(
      "reconcileRefunds()",
    );
    await expect(
      page.locator(`[data-symbol-id="${NODE_OFF_SLICE.id}"]`),
    ).toBeVisible();
  });

  test("3. Clicking a node dynamically expands 1-hop neighbors, opens Symbol Metadata Drawer, avoids duplicate fetches, and supports Focus as Root", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    const api = await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_REPOS,
      graphsByRepo: {
        [REPO_FRESH_ID]: (url) => {
          const root = url.searchParams.get("root_symbol");
          if (root === NODE_LOCK.id) {
            return {
              ...INITIAL_FRESH_GRAPH,
              nodes: [NODE_PROCESS, NODE_LOCK, NODE_EXPANDED_CALLEE],
              edges: [
                {
                  source: NODE_PROCESS.id,
                  target: NODE_LOCK.id,
                  relation: "calls",
                },
                {
                  source: NODE_LOCK.id,
                  target: NODE_EXPANDED_CALLEE.id,
                  relation: "calls",
                },
              ],
            };
          }
          return INITIAL_FRESH_GRAPH;
        },
      },
      callersByRepo: {
        [REPO_FRESH_ID]: CALLERS_MAP_FRESH,
      },
    });

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_FRESH_ID}`);
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(3);

    // Click acquireRedisLock() node to expand its outgoing neighbor emitLockWaitMetric()
    const lockNode = page.locator(`[data-symbol-id="${NODE_LOCK.id}"]`);
    await lockNode.click();

    await expect(page.getByTestId("scip-symbol-drawer")).toBeVisible();
    await expect(page.getByTestId("scip-symbol-drawer-name")).toHaveText(
      "acquireRedisLock()",
    );
    await expect(page.getByTestId("scip-symbol-drawer-location")).toHaveText(
      "src/lib/redis.py:19",
    );

    // New neighbor node and edge merged dynamically
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(4);
    await expect(
      page.locator(`[data-symbol-id="${NODE_EXPANDED_CALLEE.id}"]`),
    ).toBeVisible();
    await expect(page.getByTestId("scip-graph-stats")).toContainText(
      "4 nodes · 3 edges",
    );
    await expect(
      page.getByTestId("scip-drawer-callee-item"),
    ).toContainText("emitLockWaitMetric()");

    const callersCountAfterFirstClick = api.getCallerRequests().length;
    expect(callersCountAfterFirstClick).toBe(1);
    expect(api.getCallerRequests()[0]).toEqual({
      repositoryId: REPO_FRESH_ID,
      symbol: NODE_LOCK.id,
      depth: "1",
    });

    // Clicking the same expanded node again must NOT fire a duplicate API call
    await lockNode.click();
    expect(api.getCallerRequests().length).toBe(1);

    // Focus as Root reloads /scip-graph with root_symbol=NODE_LOCK.id
    await page.getByTestId("scip-symbol-focus-root-btn").click();
    await expect
      .poll(() =>
        api
          .getGraphRequests()
          .some((req) => req.rootSymbol === NODE_LOCK.id),
      )
      .toBe(true);
  });

  test("4. Shows STALE banner with Re-index trigger and MISSING empty state with Index Now action", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_REPOS,
      graphsByRepo: {
        [REPO_FRESH_ID]: INITIAL_FRESH_GRAPH,
        [REPO_STALE_ID]: STALE_GRAPH,
      },
    });

    // STALE repository
    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_STALE_ID}`);
    await expect(page.getByTestId("scip-explorer-stale-banner")).toBeVisible();
    await expect(
      page.getByTestId("scip-explorer-stale-reindex-btn"),
    ).toBeVisible();
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(1);

    // Switch to MISSING repository via repository dropdown
    await page.getByTestId("scip-explorer-repo-trigger").click();
    await page
      .getByTestId("scip-explorer-repo-popover")
      .getByRole("option", { name: /ledger-reconciler/i })
      .click();

    await expect(page.getByTestId("scip-explorer-missing-state")).toBeVisible();
    await expect(
      page.getByTestId("scip-explorer-missing-index-btn"),
    ).toBeVisible();
  });

  test("5. Displays Access denied heading and hides Retry button on HTTP 403 ABAC denial", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_REPOS,
    });

    await page.route(
      (url) =>
        /^\/api\/v1\/refactoring\/projects\/[^/]+\/scip-graph$/.test(
          url.pathname,
        ),
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          await fulfillCorsJson(route, 204);
          return;
        }
        await fulfillCorsJson(route, 403, {
          detail: "Access denied: user is not a member of this project.",
        });
      },
    );

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_FRESH_ID}`);

    const errorPanel = page.getByTestId("scip-explorer-error");
    await expect(errorPanel).toBeVisible();
    await expect(errorPanel).toContainText(
      "Access denied to project SCIP graph",
    );
    await expect(errorPanel).toContainText(
      "Access denied: user is not a member of this project.",
    );
    await expect(page.getByTestId("scip-explorer-retry-btn")).toHaveCount(0);
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(0);
  });

  test("6. Keeps viewport anchored when clicking a secondary lower-cluster node on desktop (no jump back to top focus cluster)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });

    const clusterNodes: ScipGraphNode[] = [];
    const clusterEdges: ScipGraphResponse["edges"] = [];

    // Primary high-degree hub cluster (7 nodes) so initial auto-fit focuses this cluster only
    const hubId = "scip-py python manta 1.0 hub/`primaryHub`().";
    clusterNodes.push({
      id: hubId,
      display_name: "primaryHub()",
      file_path: "src/hub/primary.py",
      line: 10,
      kind: "function",
      enclosing_symbol: "hub",
    });
    for (let i = 0; i < 6; i++) {
      const spokeId = `scip-py python manta 1.0 hub/\`spoke_${i}\`().`;
      clusterNodes.push({
        id: spokeId,
        display_name: `spoke_${i}()`,
        file_path: "src/hub/spokes.py",
        line: 20 + i,
        kind: "function",
        enclosing_symbol: "hub",
      });
      clusterEdges.push({ source: hubId, target: spokeId, relation: "calls" });
    }

    // 6 secondary chains (30 nodes -> 37 total > 25 auto-fit threshold)
    for (let c = 1; c <= 6; c++) {
      for (let i = 0; i < 5; i++) {
        const nodeId = `scip-py python manta 1.0 c${c}/\`c${c}_n${i}\`().`;
        clusterNodes.push({
          id: nodeId,
          display_name: `c${c}_n${i}()`,
          file_path: `src/clusters/c${c}.py`,
          line: 10 + i * 5,
          kind: "method",
          enclosing_symbol: `Cluster${c}`,
        });
        if (i > 0) {
          clusterEdges.push({
            source: `scip-py python manta 1.0 c${c}/\`c${c}_n${i - 1}\`().`,
            target: nodeId,
            relation: "calls",
          });
        }
      }
    }

    const targetNode = clusterNodes.find((n) => n.display_name === "c6_n2()")!;
    const prevNode = clusterNodes.find((n) => n.display_name === "c6_n1()")!;
    const newNeighbor: ScipGraphNode = {
      id: "scip-py python manta 1.0 c6/`c6_expanded_leaf`().",
      display_name: "c6_expanded_leaf()",
      file_path: "src/clusters/c6_leaf.py",
      line: 99,
      kind: "function",
      enclosing_symbol: "Cluster6",
    };

    const multiClusterGraph: ScipGraphResponse = {
      project_id: PROJECT_PAYMENTS_ID,
      repository_id: REPO_FRESH_ID,
      commit_sha: SAMPLE_REPOS[0].commit_sha,
      freshness: "FRESH",
      symbols_count: 37,
      lookup_ms: 0.65,
      nodes: clusterNodes,
      edges: clusterEdges,
    };

    await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_REPOS,
      graphsByRepo: {
        [REPO_FRESH_ID]: multiClusterGraph,
      },
      callersByRepo: {
        [REPO_FRESH_ID]: {
          [targetNode.id]: {
            repository_id: REPO_FRESH_ID,
            commit_sha: SAMPLE_REPOS[0].commit_sha ?? "",
            target_symbol: targetNode.id,
            node: targetNode,
            callers: [prevNode],
            callees: [newNeighbor],
            lookup_ms: 0.42,
          },
        },
      },
    });

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_FRESH_ID}`);
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(37);
    await expect(
      page.getByTestId("scip-graph-focus-cluster-button"),
    ).toBeVisible();

    const viewport = page.locator(".react-flow__viewport");
    await page.waitForTimeout(300);
    const initialFocusTransform = await viewport.evaluate(
      (el) => getComputedStyle(el).transform,
    );

    // Fit All so the secondary lower cluster is clickable
    await page.getByTestId("scip-graph-fit-view-button").click();
    await page.waitForTimeout(450);

    const transformBeforeClick = await viewport.evaluate(
      (el) => getComputedStyle(el).transform,
    );
    expect(transformBeforeClick).not.toBe(initialFocusTransform);

    const secondaryNodeLocator = page.locator(
      `[data-symbol-id="${targetNode.id}"]`,
    );
    await expect(secondaryNodeLocator).toBeVisible();
    await secondaryNodeLocator.click();

    await expect(page.getByTestId("scip-symbol-drawer")).toBeVisible();
    await expect(page.getByTestId("scip-symbol-drawer-name")).toHaveText(
      "c6_n2()",
    );
    // Neighbor expansion merged a new node (37 -> 38)
    await expect(page.getByTestId("scip-graph-node")).toHaveCount(38);

    // Wait long enough that any buggy fitView animation would have jumped back up
    await page.waitForTimeout(450);

    const transformAfterClick = await viewport.evaluate(
      (el) => getComputedStyle(el).transform,
    );
    expect(transformAfterClick).not.toBe(initialFocusTransform);

    const canvasBox = await page
      .getByTestId("scip-call-graph-canvas")
      .boundingBox();
    const nodeBox = await secondaryNodeLocator.boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(nodeBox).not.toBeNull();
    if (canvasBox && nodeBox) {
      expect(nodeBox.x + nodeBox.width).toBeGreaterThan(canvasBox.x);
      expect(nodeBox.x).toBeLessThan(canvasBox.x + canvasBox.width);
      expect(nodeBox.y + nodeBox.height).toBeGreaterThan(canvasBox.y);
      expect(nodeBox.y).toBeLessThan(canvasBox.y + canvasBox.height);
    }
  });

  test("7. Renders Call Graph canvas with non-zero height, visible nodes, and non-overlapping toolbar controls on mobile (375px & 320px)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });

    const isolatedNodes: ScipGraphNode[] = [
      {
        id: "scip-py python manta 1.0 utils/`orphanHelperA`().",
        display_name: "orphanHelperA()",
        file_path: "src/utils/orphan_a.py",
        line: 5,
        kind: "function",
        enclosing_symbol: "utils",
      },
      {
        id: "scip-py python manta 1.0 utils/`orphanHelperB`().",
        display_name: "orphanHelperB()",
        file_path: "src/utils/orphan_b.py",
        line: 12,
        kind: "function",
        enclosing_symbol: "utils",
      },
    ];

    await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_REPOS,
      graphsByRepo: {
        [REPO_FRESH_ID]: {
          ...INITIAL_FRESH_GRAPH,
          nodes: [...INITIAL_FRESH_GRAPH.nodes, ...isolatedNodes],
        },
      },
    });

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_FRESH_ID}`);
    await expect(page.getByTestId("scip-call-graph-explorer")).toBeVisible();
    await expect(page.getByTestId("scip-call-graph-canvas")).toBeVisible();
    await expect(page.getByTestId("scip-toggle-isolated-button")).toBeVisible();

    const checkMobileLayout = async (minCanvasWidth: number) => {
      const flowBox = await page
        .getByTestId("scip-call-graph-canvas")
        .locator(".react-flow")
        .boundingBox();
      expect(flowBox).not.toBeNull();
      expect(flowBox!.height).toBeGreaterThanOrEqual(300);
      expect(flowBox!.width).toBeGreaterThanOrEqual(minCanvasWidth);

      const graphNodes = page.getByTestId("scip-graph-node");
      await expect(graphNodes).toHaveCount(3);
      await expect
        .poll(async () => {
          const allBoxes = await Promise.all(
            [0, 1, 2].map((i) => graphNodes.nth(i).boundingBox()),
          );
          return allBoxes.every(
            (box) =>
              box !== null &&
              box.width > 0 &&
              box.height > 0 &&
              box.x + box.width > flowBox!.x &&
              box.x < flowBox!.x + flowBox!.width &&
              box.y + box.height > flowBox!.y &&
              box.y < flowBox!.y + flowBox!.height,
          );
        })
        .toBe(true);

      const controls = [
        { name: "repo", locator: page.getByTestId("scip-explorer-repo-trigger") },
        { name: "search", locator: page.getByTestId("scip-symbol-search-input") },
        { name: "depth-1", locator: page.getByTestId("scip-depth-1") },
        { name: "isolated", locator: page.getByTestId("scip-toggle-isolated-button") },
        { name: "reset", locator: page.getByTestId("scip-explorer-reset-button") },
      ];
      const boxes: Array<{
        name: string;
        box: { x: number; y: number; width: number; height: number };
      }> = [];
      for (const control of controls) {
        const box = await control.locator.boundingBox();
        expect(box, `${control.name} should have bounding box`).not.toBeNull();
        boxes.push({ name: control.name, box: box! });
      }
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i].box;
          const b = boxes[j].box;
          const overlaps =
            a.x < b.x + b.width - 1 &&
            a.x + a.width > b.x + 1 &&
            a.y < b.y + b.height - 1 &&
            a.y + a.height > b.y + 1;
          expect(
            overlaps,
            `Expected ${boxes[i].name} and ${boxes[j].name} not to overlap`,
          ).toBe(false);
        }
      }

      const hasOverflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      );
      expect(hasOverflow).toBe(false);
    };

    await checkMobileLayout(260);

    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_FRESH_ID}`);
    await expect(page.getByTestId("scip-call-graph-explorer")).toBeVisible();
    await expect(page.getByTestId("scip-call-graph-canvas")).toBeVisible();
    await expect(page.getByTestId("scip-toggle-isolated-button")).toBeVisible();
    await checkMobileLayout(220);
  });

  test("lookup with plain symbol name renders graph without blanking canvas", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_REPOS,
      graphsByRepo: {
        [REPO_FRESH_ID]: INITIAL_FRESH_GRAPH,
      },
      callersByRepo: {
        [REPO_FRESH_ID]: {
          ...CALLERS_MAP_FRESH,
          emitLockWaitMetric: {
            repository_id: REPO_FRESH_ID,
            commit_sha: SAMPLE_REPOS[0].commit_sha ?? "",
            target_symbol: NODE_EXPANDED_CALLEE.id,
            node: NODE_EXPANDED_CALLEE,
            callers: [NODE_LOCK],
            callees: [],
            lookup_ms: 0.4,
          },
          [NODE_EXPANDED_CALLEE.id]: {
            repository_id: REPO_FRESH_ID,
            commit_sha: SAMPLE_REPOS[0].commit_sha ?? "",
            target_symbol: NODE_EXPANDED_CALLEE.id,
            node: NODE_EXPANDED_CALLEE,
            callers: [NODE_LOCK],
            callees: [],
            lookup_ms: 0.4,
          },
        },
      },
    });

    await page.goto(`/refactoring-verification?view=graph&repo=${REPO_FRESH_ID}`);
    await expect(page.getByTestId("scip-call-graph-canvas")).toBeVisible();

    await page.getByTestId("scip-symbol-search-input").fill("emitLockWaitMetric");
    await page.getByTestId("scip-symbol-lookup-button").click();

    await expect(page.getByTestId("scip-call-graph-canvas")).toBeVisible();
    await expect(
      page.locator(`[data-symbol-id="${NODE_EXPANDED_CALLEE.id}"]`),
    ).toBeVisible();
  });
});
