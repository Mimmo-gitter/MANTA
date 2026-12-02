import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

import {
  fulfillCorsJson,
  makeMockProject,
  mockAuthenticatedSession,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "11111111-1111-1111-1111-000000000001";
const SPRINT_ID = "sprint-uuid-42";

const INITIAL_SEQ = "1764700000000-0";
const EVENT_SEQ = "1764700001000-0";
const SNAPSHOT_SEQ = "1764700000500-0";

const mockSprint = {
  id: SPRINT_ID,
  external_sprint_id: "jira-sprint-42",
  name: "Sprint 42",
  state: "active",
  start_date: "2026-11-01T00:00:00Z",
  end_date: "2026-12-10T23:59:59Z",
  complete_date: null,
  goal: "Dashboard stream recovery test",
};

const mockFlowMetrics = {
  sprint: {
    id: SPRINT_ID,
    name: "Sprint 42",
    state: "active",
  },
  burndown: [],
  wip: [],
  wip_by_developer: {
    limit_per_developer: 2,
    developers: [],
    unassigned_count: 0,
  },
};

async function setupPage(page: Page) {
  const project = makeMockProject({
    id: PROJECT_ID,
    name: "Core Payments",
    slug: "core-payments",
    wip_limit_per_dev: 2,
  });

  await mockAuthenticatedSession(page, {
    preferredUsername: "alpha_scrum",
    name: "Alpha Scrum Master",
    email: "alpha_scrum@manta.local",
    tenantId: TENANT_ID,
    roles: ["SCRUM_MASTER"],
    projects: [project],
  });

  let flowMetricsRequestCount = 0;

  await page.route("**/api/v1/projects/*/sprints*", async (route) => {
    if (route.request().method() === "OPTIONS") {
      await fulfillCorsJson(route, 204);
      return;
    }

    await fulfillCorsJson(route, 200, [mockSprint]);
  });

  await page.route("**/api/v1/projects/*/flow-metrics*", async (route) => {
    if (route.request().method() === "OPTIONS") {
      await fulfillCorsJson(route, 204);
      return;
    }

    flowMetricsRequestCount += 1;
    await fulfillCorsJson(route, 200, mockFlowMetrics);
  });

  return {
    getFlowMetricsRequestCount: () => flowMetricsRequestCount,
  };
}

function makeStreamEvent(seq: string) {
  return {
    type: "event",
    seq,
    event_id: `event-${seq}`,
    event_type: "issue.updated",
    schema_version: "1",
    tenant_id: TENANT_ID,
    project_id: PROJECT_ID,
    occurred_at: new Date().toISOString(),
    data: {},
    trace_id: null,
  };
}

async function openSprintWip(page: Page) {
  await page.goto("/sprint-wip", {
    waitUntil: "domcontentloaded",
  });

  await expect(page.getByTestId("sprint-wip-page")).toBeVisible({
    timeout: 15000,
  });
}

test.describe("Dashboard WebSocket stream recovery (TASK-305-2)", () => {
  test("deduplicates replayed events after reconnect", async ({ page }) => {
    const api = await setupPage(page);

    const sockets: WebSocketRoute[] = [];

    await page.routeWebSocket("**/api/v1/ws/tenants/*/stream**", (ws) => {
      sockets.push(ws);
    });

    await openSprintWip(page);

    // Wait until the WebSocket connection is established.
    await expect.poll(() => sockets.length).toBe(1);

    // Wait until the initial Flow Metrics query has completed.
    await expect
      .poll(() => api.getFlowMetricsRequestCount())
      .toBeGreaterThan(0);

    const initialRequestCount = api.getFlowMetricsRequestCount();

    sockets[0].send(JSON.stringify(makeStreamEvent(EVENT_SEQ)));

    await expect
      .poll(() => api.getFlowMetricsRequestCount())
      .toBeGreaterThan(initialRequestCount);

    const countAfterFirstEvent = api.getFlowMetricsRequestCount();

    sockets[0].close({
      code: 1011,
      reason: "Simulated server interruption",
    });

    // The hook should establish a new connection after disconnection.
    await expect
      .poll(() => sockets.length, {
        timeout: 15000,
        intervals: [250, 500, 1000],
      })
      .toBe(2);

    // The reconnect URL should contain the last processed sequence.
    const reconnectUrl = new URL(sockets[1].url());

    expect(reconnectUrl.searchParams.get("last_seq")).toBe(EVENT_SEQ);

    sockets[1].send(JSON.stringify(makeStreamEvent(EVENT_SEQ)));

    // Give React Query time to process a possible invalidation.
    await page.waitForTimeout(1000);

    // A duplicate must not cause another Flow Metrics request.
    expect(api.getFlowMetricsRequestCount()).toBe(countAfterFirstEvent);
  });

  test("automatically resyncs dashboard state after REPLAY_GAP", async ({
    page,
  }) => {
    await setupPage(page);

    let dashboardStateRequestCount = 0;

    await page.route(
      `**/api/v1/projects/${PROJECT_ID}/dashboard-state`,
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          await fulfillCorsJson(route, 204);
          return;
        }

        dashboardStateRequestCount += 1;

        await fulfillCorsJson(route, 200, {
          project_id: PROJECT_ID,
          generated_at: new Date().toISOString(),
          dora: {},
          active_risks: [],
          last_seq: SNAPSHOT_SEQ,
        });
      },
    );

    const sockets: WebSocketRoute[] = [];
    const clientMessages: string[] = [];

    await page.routeWebSocket("**/api/v1/ws/tenants/*/stream**", (ws) => {
      sockets.push(ws);

      ws.onMessage((message) => {
        if (typeof message === "string") {
          clientMessages.push(message);
        }
      });
    });

    await openSprintWip(page);

    await expect.poll(() => sockets.length).toBe(1);

    // Simulate the backend reporting that the requested cursor
    // is older than the available replay buffer.
    sockets[0].send(
      JSON.stringify({
        type: "REPLAY_GAP",
        code: "REPLAY_GAP",
        latest_seq: EVENT_SEQ,
        action: "RESYNC_DASHBOARD_STATE",
      }),
    );

    // The hook must fetch a fresh dashboard snapshot.
    await expect.poll(() => dashboardStateRequestCount).toBe(1);

    // The hook must resume from the snapshot cursor.
    await expect
      .poll(() =>
        clientMessages.some((message) => {
          try {
            const parsed = JSON.parse(message);

            return parsed.type === "resume" && parsed.last_seq === SNAPSHOT_SEQ;
          } catch {
            return false;
          }
        }),
      )
      .toBe(true);
  });
});
