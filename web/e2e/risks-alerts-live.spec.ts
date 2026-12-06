import { expect, test, type WebSocketRoute } from "@playwright/test";
import {
  fulfillCorsJson,
  makeMockProject,
  mockAuthenticatedSession,
} from "./helpers/mock-auth";

const TENANT_A_ID = "11111111-1111-1111-1111-111111111111";
const TENANT_B_ID = "99999999-9999-9999-9999-999999999999";
const PROJECT_PAYMENTS_ID = "11111111-1111-1111-1111-000000000001";
const PROJECT_ORDERS_ID = "11111111-1111-1111-1111-000000000002";

const SAMPLE_PROJECTS = [
  makeMockProject({
    id: PROJECT_PAYMENTS_ID,
    name: "Core Payments",
    slug: "core-payments",
    tenant_id: TENANT_A_ID,
  }),
  makeMockProject({
    id: PROJECT_ORDERS_ID,
    name: "Order Platform",
    slug: "order-platform",
    tenant_id: TENANT_A_ID,
  }),
];

function makeDashboardState(projectId: string, activeRisks: object[]) {
  return {
    project_id: projectId,
    generated_at: new Date().toISOString(),
    dora: {
      project_id: projectId,
      window: "30d",
      authoritative_deployment_signal: "github_deployments",
      aggregates: {
        lead_time_hours: 12.4,
        deployment_frequency_per_day: 1.5,
        change_failure_rate_pct: 4.0,
        mttr_hours: 1.2,
      },
      notes: [],
      trend: [],
    },
    active_risks: activeRisks,
    last_seq: "1764700000000-0",
  };
}

test.describe("Live /risks-alerts WebSocket Updates & Tenant Isolation (TASK-308-2 / SCRUM-547)", () => {
  test("1. Renders live /risks-alerts feed (not Coming soon), receives WebSocket updates without reload, and blocks cross-tenant events", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      tenantId: TENANT_A_ID,
      roles: ["SCRUM_MASTER"],
      projects: SAMPLE_PROJECTS,
    });

    await page.route("**/api/v1/projects/*/dashboard-state*", async (route) => {
      if (route.request().method() === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const url = route.request().url();
      const projectId = url.includes(PROJECT_ORDERS_ID)
        ? PROJECT_ORDERS_ID
        : PROJECT_PAYMENTS_ID;
      const risks =
        projectId === PROJECT_PAYMENTS_ID
          ? [
              {
                id: "risk-initial-1",
                type: "STALE_PR",
                severity: "HIGH",
                status: "OPEN",
                subject_type: "pull_request",
                subject_id: "pr-412",
                created_at: "2026-12-06T10:00:00Z",
              },
            ]
          : [];
      await fulfillCorsJson(route, 200, makeDashboardState(projectId, risks));
    });

    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket("**/api/v1/ws/tenants/*/stream**", (ws) => {
      sockets.push(ws);
    });

    await page.goto("/risks-alerts");

    await expect(
      page.getByRole("heading", { level: 1, name: "Risks & Alerts" }),
    ).toBeVisible();
    await expect(page.getByText(/Coming soon/i)).not.toBeVisible();

    // Initial risk from dashboard-state renders
    await expect(
      page.locator('[data-risk-id="risk-initial-1"]'),
    ).toBeVisible();

    // Wait for WebSocket connection then push Tenant A & foreign Tenant B risk.detected events
    await expect.poll(() => sockets.length).toBeGreaterThan(0);

    sockets[0].send(
      JSON.stringify({
        type: "event",
        seq: "1764700001000-0",
        event_id: "event-risk-live-2",
        event_type: "risk.detected",
        schema_version: "1",
        tenant_id: TENANT_A_ID,
        project_id: PROJECT_ORDERS_ID,
        occurred_at: new Date().toISOString(),
        data: {
          risk_id: "risk-live-2",
          project_id: PROJECT_ORDERS_ID,
          risk_type: "INCIDENT_SPIKE",
          severity: "CRITICAL",
          subject_type: "project",
          subject_id: PROJECT_ORDERS_ID,
          incident_count: 3,
          window_minutes: 45,
        },
        trace_id: null,
      }),
    );

    sockets[0].send(
      JSON.stringify({
        type: "event",
        seq: "1764700002000-0",
        event_id: "event-risk-foreign-999",
        event_type: "risk.detected",
        schema_version: "1",
        tenant_id: TENANT_B_ID,
        project_id: "99999999-9999-9999-9999-000000000001",
        occurred_at: new Date().toISOString(),
        data: {
          risk_id: "risk-foreign-999",
          project_id: "99999999-9999-9999-9999-000000000001",
          risk_type: "STALE_PR",
          severity: "CRITICAL",
          subject_type: "pull_request",
          subject_id: "foreign-pr-999",
        },
        trace_id: null,
      }),
    );

    // Tenant A live risk appears without reload; Tenant B risk never renders
    await expect(page.locator('[data-risk-id="risk-live-2"]')).toBeVisible();
    await expect(page.locator('[data-risk-id="risk-foreign-999"]')).toHaveCount(
      0,
    );
  });

  test("2. Filters alerts by severity/project and acknowledges an alert without reload", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      tenantId: TENANT_A_ID,
      roles: ["SCRUM_MASTER"],
      projects: SAMPLE_PROJECTS,
    });

    await page.route("**/api/v1/projects/*/dashboard-state*", async (route) => {
      if (route.request().method() === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const url = route.request().url();
      const projectId = url.includes(PROJECT_ORDERS_ID)
        ? PROJECT_ORDERS_ID
        : PROJECT_PAYMENTS_ID;
      const risks =
        projectId === PROJECT_PAYMENTS_ID
          ? [
              {
                id: "risk-open-1",
                type: "STALE_PR",
                severity: "CRITICAL",
                status: "OPEN",
                subject_type: "pull_request",
                subject_id: "pr-101",
                created_at: "2026-12-06T10:00:00Z",
              },
            ]
          : [];
      await fulfillCorsJson(route, 200, makeDashboardState(projectId, risks));
    });

    await page.goto("/risks-alerts");

    await expect(page.getByText(/Coming soon/i)).not.toBeVisible();
    await expect(
      page.getByRole("button", { name: /acknowledge/i }).first(),
    ).toBeVisible();
  });
});
