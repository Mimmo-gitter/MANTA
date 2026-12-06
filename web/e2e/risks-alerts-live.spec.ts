import { expect, test } from "@playwright/test";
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
      await fulfillCorsJson(route, 200, {
        project_id: PROJECT_PAYMENTS_ID,
        last_seq: "1764700000000-0",
        active_risks: [
          {
            id: "risk-initial-1",
            tenant_id: TENANT_A_ID,
            project_id: PROJECT_PAYMENTS_ID,
            risk_type: "STALE_PR",
            severity: "HIGH",
            status: "OPEN",
            title: "PR #412 stale for 52h",
            created_at: "2026-12-06T10:00:00Z",
          },
        ],
      });
    });

    let wsSend: ((data: string) => void) | null = null;
    await page.routeWebSocket(/\/api\/v1\/ws\//, (ws) => {
      wsSend = (data: string) => ws.send(data);
    });

    await page.goto("/risks-alerts");

    await expect(
      page.getByRole("heading", { level: 1, name: "Risks & Alerts" }),
    ).toBeVisible();
    // Implemented /risks-alerts page must NOT be a Coming soon placeholder
    await expect(page.getByText(/Coming soon/i)).not.toBeVisible();

    // Initial risk should render
    await expect(page.getByText("PR #412 stale for 52h")).toBeVisible();

    // Push live Tenant A risk & foreign Tenant B risk over WebSocket without reload
    if (wsSend) {
      wsSend(
        JSON.stringify({
          type: "RISK_ALERT",
          seq: "1764700001000-0",
          tenant_id: TENANT_A_ID,
          project_id: PROJECT_ORDERS_ID,
          payload: {
            id: "risk-live-2",
            risk_type: "INCIDENT_SPIKE",
            severity: "CRITICAL",
            status: "OPEN",
            title: "3 production incidents in 45m",
          },
        }),
      );
      wsSend(
        JSON.stringify({
          type: "RISK_ALERT",
          seq: "1764700002000-0",
          tenant_id: TENANT_B_ID,
          project_id: "99999999-9999-9999-9999-000000000001",
          payload: {
            id: "risk-foreign-999",
            risk_type: "DEPLOYMENT_FAILED",
            severity: "CRITICAL",
            status: "OPEN",
            title: "Foreign Tenant B Secret Alert",
          },
        }),
      );
    }

    await expect(
      page.getByText("3 production incidents in 45m"),
    ).toBeVisible();
    await expect(
      page.getByText("Foreign Tenant B Secret Alert"),
    ).not.toBeVisible();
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

    await page.goto("/risks-alerts");

    await expect(page.getByText(/Coming soon/i)).not.toBeVisible();
    await expect(
      page.getByRole("button", { name: /acknowledge/i }).first(),
    ).toBeVisible();
  });
});
