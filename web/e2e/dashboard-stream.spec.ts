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
  test.beforeEach(() => {
    test.setTimeout(60000);
  });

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

    // Let the stream hook attach its message handler before the first event,
    // otherwise an event sent right after the socket opens can be dropped.
    await page.waitForTimeout(500);

    const initialRequestCount = api.getFlowMetricsRequestCount();

    sockets[0].send(JSON.stringify(makeStreamEvent(EVENT_SEQ)));

    await expect
      .poll(() => api.getFlowMetricsRequestCount(), { timeout: 15000 })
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

  test("replays 3 missed events in order on reconnect from last_seq without duplicates", async ({
    page,
  }) => {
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

    let currentWipCount = 1;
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
      await fulfillCorsJson(route, 200, {
        ...mockFlowMetrics,
        wip_by_developer: {
          limit_per_developer: 2,
          developers: [
            {
              developer_label: "Developer Alpha",
              count: currentWipCount,
              limit: 2,
              over_limit: currentWipCount > 2,
            },
          ],
          unassigned_count: 0,
        },
      });
    });

    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket("**/api/v1/ws/tenants/*/stream**", (ws) => {
      sockets.push(ws);
    });

    await openSprintWip(page);
    await expect.poll(() => sockets.length).toBe(1);
    await expect(page.getByText("Developer Alpha")).toBeVisible();

    const s1 = "1764700001000-0";
    const s2 = "1764700002000-0";
    const s3 = "1764700003000-0";
    const s4 = "1764700004000-0";

    // Process initial event S1
    sockets[0].send(JSON.stringify(makeStreamEvent(s1)));
    await expect.poll(() => flowMetricsRequestCount).toBeGreaterThan(1);

    // Disconnect and wait for reconnect with ?last_seq=S1
    sockets[0].close({ code: 1011, reason: "Simulated disconnect" });
    await expect
      .poll(() => sockets.length, {
        timeout: 15000,
        intervals: [250, 500, 1000],
      })
      .toBe(2);

    const reconnectUrl = new URL(sockets[1].url());
    expect(reconnectUrl.searchParams.get("last_seq")).toBe(s1);

    // Server replays duplicate S1 (must be ignored) followed by 3 ordered missed events S2, S3, S4
    currentWipCount = 3;
    sockets[1].send(JSON.stringify(makeStreamEvent(s1)));
    sockets[1].send(JSON.stringify(makeStreamEvent(s2)));
    sockets[1].send(JSON.stringify(makeStreamEvent(s3)));
    sockets[1].send(JSON.stringify(makeStreamEvent(s4)));

    // UI reflects updated authoritative state after ordered replay
    await expect(page.getByText("3 / 2")).toBeVisible({ timeout: 10000 });

    // Next reconnect proves monotonic cursor advanced to S4
    sockets[1].close({ code: 1011, reason: "Verify cursor advance" });
    await expect
      .poll(() => sockets.length, {
        timeout: 15000,
        intervals: [250, 500, 1000],
      })
      .toBe(3);

    const thirdUrl = new URL(sockets[2].url());
    expect(thirdUrl.searchParams.get("last_seq")).toBe(s4);
  });

  test("automatically resyncs dashboard state after REPLAY_GAP with zero state drift", async ({
    page,
  }) => {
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

    let currentLeadTimeHours = 11.4;
    let dashboardStateRequestCount = 0;

    await page.route(
      `**/api/v1/projects/${PROJECT_ID}/dora-metrics*`,
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          await fulfillCorsJson(route, 204);
          return;
        }
        await fulfillCorsJson(route, 200, {
          project_id: PROJECT_ID,
          window: "30d",
          authoritative_deployment_signal: "github_deployments_api",
          aggregates: {
            lead_time_hours: currentLeadTimeHours,
            deployment_frequency_per_day: 2.5,
            change_failure_rate_pct: 6.0,
            mttr_hours: 1.5,
          },
          notes: [],
          trend: [
            {
              date: "2026-11-20",
              lead_time_hours: currentLeadTimeHours,
              deployment_frequency_per_day: 2.5,
              change_failure_rate_pct: 6.0,
              mttr_hours: 1.5,
            },
          ],
        });
      },
    );

    await page.route(
      `**/api/v1/projects/${PROJECT_ID}/dashboard-state`,
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          await fulfillCorsJson(route, 204);
          return;
        }
        dashboardStateRequestCount += 1;
        const seq =
          dashboardStateRequestCount === 1 ? INITIAL_SEQ : SNAPSHOT_SEQ;
        await fulfillCorsJson(route, 200, {
          project_id: PROJECT_ID,
          generated_at: new Date().toISOString(),
          dora: {
            project_id: PROJECT_ID,
            window: "30d",
            authoritative_deployment_signal: "github_deployments_api",
            aggregates: {
              lead_time_hours: currentLeadTimeHours,
              deployment_frequency_per_day: 2.5,
              change_failure_rate_pct: 6.0,
              mttr_hours: 1.5,
            },
            notes: [],
            trend: [],
          },
          active_risks: [],
          last_seq: seq,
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

    await page.goto("/delivery-analytics?timeframe=30", {
      waitUntil: "domcontentloaded",
    });

    await expect.poll(() => sockets.length).toBe(1);
    await expect(page.getByText("11.4hours")).toBeVisible({ timeout: 15000 });

    // Backend trimmed old entries -> emits REPLAY_GAP; authoritative lead time is now 4.2h
    currentLeadTimeHours = 4.2;
    sockets[0].send(
      JSON.stringify({
        type: "REPLAY_GAP",
        code: "REPLAY_GAP",
        reason: "sequence_evicted",
        latest_seq: EVENT_SEQ,
        action: "RESYNC_DASHBOARD_STATE",
      }),
    );

    // Snapshot fetched again + DORA UI reconciled to authoritative post-gap state (zero drift)
    await expect.poll(() => dashboardStateRequestCount).toBe(2);
    await expect(page.getByText("4.2hours")).toBeVisible({ timeout: 10000 });

    // Resume cursor reset to SNAPSHOT_SEQ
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

    // Post-snapshot event advances state cleanly to 2.1h without reverting
    currentLeadTimeHours = 2.1;
    sockets[0].send(JSON.stringify(makeStreamEvent(EVENT_SEQ)));
    await expect(page.getByText("2.1hours")).toBeVisible({ timeout: 10000 });
  });
});
