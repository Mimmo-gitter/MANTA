import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

import {
  fulfillCorsJson,
  makeMockProject,
  mockAuthenticatedSession,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_A = "11111111-1111-1111-1111-000000000001";
const PROJECT_B = "11111111-1111-1111-1111-000000000002";

const SEQ_A = "1764700000500-0";
const SEQ_B = "1764700000900-0"; // later snapshot cursor
const EVENT_NEW = "1764700002000-0";
const EVENT_OLD = "1764700000100-0";

const NOW = Date.now();
const iso = (minutesAgo: number) =>
  new Date(NOW - minutesAgo * 60_000).toISOString();

const RISK_CRITICAL = "aaaaaaaa-0000-4000-8000-000000000001";
const RISK_HIGH = "aaaaaaaa-0000-4000-8000-000000000002";
const RISK_MEDIUM = "bbbbbbbb-0000-4000-8000-000000000001";
const RISK_LIVE = "cccccccc-0000-4000-8000-000000000001";

function snapshot(projectId: string, risks: unknown[], lastSeq: string) {
  return {
    project_id: projectId,
    generated_at: new Date().toISOString(),
    dora: {},
    active_risks: risks,
    last_seq: lastSeq,
  };
}

const RISKS_A = [
  {
    id: RISK_CRITICAL,
    type: "STALE_PR",
    severity: "CRITICAL",
    status: "OPEN",
    subject_type: "pull_request",
    subject_id: "pr-418",
    created_at: iso(18),
  },
  {
    id: RISK_HIGH,
    type: "INCIDENT_SPIKE",
    severity: "HIGH",
    status: "OPEN",
    subject_type: "project",
    subject_id: PROJECT_A,
    created_at: iso(120),
  },
];

const RISKS_B = [
  {
    id: RISK_MEDIUM,
    type: "STALE_PR",
    severity: "MEDIUM",
    status: "OPEN",
    subject_type: "pull_request",
    subject_id: "pr-77",
    created_at: iso(240),
  },
];

interface SetupOptions {
  roles?: string[];
  riskStatus?: number;
  riskSnapshots?: Record<string, ReturnType<typeof snapshot>>;
}

async function setup(page: Page, options: SetupOptions = {}) {
  await mockAuthenticatedSession(page, {
    tenantId: TENANT_ID,
    roles: options.roles ?? ["TENANT_ADMIN"],
    projects: [
      makeMockProject({
        id: PROJECT_A,
        name: "Core Platform",
        slug: "core-platform",
      }),
      makeMockProject({ id: PROJECT_B, name: "Payments", slug: "payments" }),
    ],
  });

  const snapshots = options.riskSnapshots ?? {
    [PROJECT_A]: snapshot(PROJECT_A, RISKS_A, SEQ_A),
    [PROJECT_B]: snapshot(PROJECT_B, RISKS_B, SEQ_B),
  };

  await page.route("**/api/v1/projects/*/dashboard-state", async (route) => {
    if (route.request().method() === "OPTIONS") {
      await fulfillCorsJson(route, 204);
      return;
    }
    if (options.riskStatus && options.riskStatus >= 400) {
      await fulfillCorsJson(route, options.riskStatus, {
        detail: "Snapshot failed",
      });
      return;
    }
    const id = route.request().url().split("/projects/")[1].split("/")[0];
    await fulfillCorsJson(route, 200, snapshots[id] ?? snapshot(id, [], SEQ_A));
  });

  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/api/v1/ws/tenants/*/stream**", (ws) => {
    sockets.push(ws);
  });

  return { sockets };
}

function riskEvent(
  seq: string,
  riskId: string,
  overrides: Record<string, unknown> = {},
) {
  return JSON.stringify({
    type: "event",
    seq,
    event_id: `event-${seq}-${riskId}`,
    event_type: "risk.detected",
    schema_version: "1",
    tenant_id: TENANT_ID,
    project_id: PROJECT_A,
    occurred_at: new Date().toISOString(),
    trace_id: null,
    data: {
      risk_id: riskId,
      risk_type: "STALE_PR",
      severity: "CRITICAL",
      status: "OPEN",
      subject_type: "pull_request",
      subject_id: "pr-900",
      project_id: PROJECT_A,
      detected_at: new Date().toISOString(),
      external_pr_number: 900,
      pr_title: "Rewrite ledger",
      idle_hours: 61,
      ...overrides,
    },
  });
}

async function openPage(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/risks-alerts", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("risks-alerts-page")).toBeVisible({
    timeout: 15000,
  });
}

test.describe("Risks & Alerts (TASK-308-1)", () => {
  test("replaces the placeholder and renders summary cards, feed and live status", async ({
    page,
  }) => {
    const { sockets } = await setup(page);
    await openPage(page);

    await expect(page.getByTestId("placeholder-page")).not.toBeAttached();
    await expect(
      page.getByRole("heading", { level: 1, name: "Risks & Alerts" }),
    ).toBeVisible();

    await expect(page.getByTestId("risk-alert-card")).toHaveCount(3);
    await expect(page.getByTestId("risk-summary-active-count")).toHaveText("3");
    await expect(page.getByTestId("risk-summary-critical-count")).toHaveText(
      "1",
    );
    await expect(page.getByTestId("risk-summary-high-count")).toHaveText("1");
    await expect(page.getByTestId("risk-summary-medium-count")).toHaveText("1");

    await expect.poll(() => sockets.length).toBe(1);
    await expect(page.getByTestId("risks-stream-label")).toHaveText(
      "LIVE INGESTION",
    );
  });

  test("card follows the Figma composition and shows an enabled Acknowledge", async ({
    page,
  }) => {
    await setup(page);
    await openPage(page);

    const card = page.getByTestId("risk-alert-card").first();
    await expect(card.getByTestId("risk-severity-tag")).toBeVisible();
    await expect(card.getByRole("heading", { level: 3 })).toBeVisible();
    await expect(card.getByTestId("risk-project-tag")).toBeVisible();
    await expect(card.getByTestId("risk-status-pill")).toHaveText(
      "UNACKNOWLEDGED",
    );
    await expect(card.getByTestId("risk-card-view-details")).toBeVisible();

    // Acknowledge is enabled for a user who may view project metrics.
    const acknowledge = card.getByTestId("risk-card-acknowledge");
    await expect(acknowledge).toBeVisible();
    await expect(acknowledge).toBeEnabled();

    // Acknowledge sits above View Details in the right-hand action area.
    const ackBox = await acknowledge.boundingBox();
    const viewBox = await card
      .getByTestId("risk-card-view-details")
      .boundingBox();
    expect(ackBox && viewBox && ackBox.y < viewBox.y).toBe(true);

    // Fields the backend does not provide are never invented.
    await expect(page.getByText(/SLA BREACHED/i)).toHaveCount(0);
    await expect(page.getByText(/SRC:/)).toHaveCount(0);
    await expect(page.getByText(/Assigned:/)).toHaveCount(0);
  });

  test("renders the ACKNOWLEDGED state only from real snapshot status", async ({
    page,
  }) => {
    await setup(page, {
      riskSnapshots: {
        [PROJECT_A]: snapshot(
          PROJECT_A,
          [
            ...RISKS_A,
            {
              id: "dddddddd-0000-4000-8000-000000000009",
              type: "STALE_PR",
              severity: "HIGH",
              status: "ACKNOWLEDGED",
              subject_type: "pull_request",
              subject_id: "pr-192",
              created_at: iso(300),
            },
          ],
          SEQ_A,
        ),
        [PROJECT_B]: snapshot(PROJECT_B, RISKS_B, SEQ_B),
      },
    });
    await openPage(page);

    // Default view = unacknowledged only.
    await expect(page.getByTestId("risk-alert-card")).toHaveCount(3);
    await expect(page.getByTestId("risk-card-acknowledged")).toHaveCount(0);

    await page.getByTestId("risk-status-select").selectOption("ACKNOWLEDGED");
    const card = page.getByTestId("risk-alert-card");
    await expect(card).toHaveCount(1);
    await expect(card).toHaveAttribute("data-status", "ACKNOWLEDGED");
    await expect(card.getByTestId("risk-status-pill")).toHaveText(
      "ACKNOWLEDGED",
    );
    await expect(card.getByTestId("risk-card-acknowledged")).toBeVisible();
    await expect(card.getByTestId("risk-card-acknowledge")).toHaveCount(0);
    await expect(card.getByText(/risk not resolved/i)).toBeVisible();

    // No invented acknowledger, timestamp or audit trail.
    await expect(card.getByText(/acknowledged by/i)).toHaveCount(0);
    await expect(card.getByText(/audit log/i)).toHaveCount(0);

    // It is still an active risk, so it is counted.
    await expect(page.getByTestId("risk-summary-active-count")).toHaveText("4");
  });

  test("filters by severity, project, status and search, with chips and clear", async ({
    page,
  }) => {
    await setup(page);
    await openPage(page);

    await page.getByTestId("risk-severity-select").selectOption("HIGH");
    await expect(page.getByTestId("risk-alert-card")).toHaveCount(1);
    await expect(page.getByTestId("risk-chip-severity")).toBeVisible();
    await expect(page.getByTestId("risk-showing-count")).toContainText(
      "Showing 1 of 3",
    );

    await page.getByTestId("risk-clear-filters").click();
    await expect(page.getByTestId("risk-alert-card")).toHaveCount(3);

    await page.getByTestId("risk-project-select").selectOption(PROJECT_B);
    await expect(page.getByTestId("risk-alert-card")).toHaveCount(1);
    await expect(page.getByTestId("risk-project-tag")).toHaveText("Payments");

    await page.getByTestId("risk-clear-filters").click();
    await page.getByTestId("risk-search-input").fill("incident");
    await expect(page.getByTestId("risk-alert-card")).toHaveCount(1);

    await page.getByTestId("risk-search-input").fill("zzz-no-match");
    await expect(page.getByTestId("risks-no-match")).toBeVisible();
    await page.getByTestId("risks-no-match-clear").click();
    await expect(page.getByTestId("risk-alert-card")).toHaveCount(3);
  });

  test("severity summary card toggles the severity filter", async ({
    page,
  }) => {
    await setup(page);
    await openPage(page);

    await page.getByTestId("risk-summary-critical").click();
    await expect(page.getByTestId("risk-alert-card")).toHaveCount(1);
    await expect(page.getByTestId("risk-summary-critical")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await page.getByTestId("risk-summary-critical").click();
    await expect(page.getByTestId("risk-alert-card")).toHaveCount(3);
  });

  test("opens and closes the detail drawer with real fields only", async ({
    page,
  }) => {
    await setup(page);
    await openPage(page);

    await page.getByTestId("risk-alert-card").first().click();
    const drawer = page.getByTestId("risk-detail-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole("heading", { level: 2 })).toBeVisible();
    await expect(drawer.getByTestId("risk-drawer-project")).toBeVisible();

    await page.getByTestId("risk-drawer-close").click();
    await expect(drawer).not.toBeAttached();
  });

  test("drawer is structured and truthful", async ({ page }) => {
    await setup(page);
    await openPage(page);

    await page.getByTestId("risk-alert-card").first().click();
    const drawer = page.getByTestId("risk-detail-drawer");
    await expect(drawer).toBeVisible();

    await expect(drawer.getByRole("heading", { level: 2 })).toBeVisible();
    await expect(drawer.getByTestId("risk-drawer-project")).toBeVisible();
    await expect(drawer.getByTestId("risk-drawer-type-chip")).toBeVisible();
    await expect(drawer.getByTestId("risk-severity-tag")).toBeVisible();
    await expect(
      drawer.getByTestId("risk-drawer-timeline").getByText("Risk detected"),
    ).toBeVisible();
    await expect(drawer.getByTestId("risk-drawer-explanation")).toBeVisible();
    await expect(drawer.getByTestId("risk-drawer-elapsed")).toBeVisible();
    // Human-readable title: no raw UUID in the headline, full id kept in Metadata.
    await expect(drawer.getByRole("heading", { level: 2 })).not.toContainText(
      /[0-9a-f]{8}-[0-9a-f]{4}-/i,
    );
    await expect(
      drawer.getByTestId("risk-drawer-timeline-event").last(),
    ).toContainText("Risk detected");
    await expect(drawer.getByTestId("risk-drawer-lifecycle")).toBeVisible();

    await expect(drawer.getByTestId("risk-drawer-acknowledge")).toBeEnabled();
    await expect(drawer.getByTestId("risk-drawer-lifecycle-chip")).toHaveText(
      "UNACKNOWLEDGED",
    );

    // Sections without backend data are absent, not faked.
    await expect(drawer.getByText(/reviewer/i)).toHaveCount(0);
    await expect(drawer.getByText(/assigned reviewers/i)).toHaveCount(0);
    await expect(drawer.getByText(/SLA (breached|stalled)/i)).toHaveCount(0);
    await expect(drawer.getByText(/complexity/i)).toHaveCount(0);
    await expect(
      drawer.getByRole("link", { name: /open in (jira|slack)/i }),
    ).toHaveCount(0);
    // A GitHub button, when present, only ever points at github.com.
    const github = drawer.getByTestId("risk-drawer-open-github");
    if ((await github.count()) > 0) {
      await expect(github).toHaveAttribute("href", /^https:\/\/github\.com\//);
    }
  });

  test("drawer shows the ACKNOWLEDGED lifecycle without invented history", async ({
    page,
  }) => {
    await setup(page, {
      riskSnapshots: {
        [PROJECT_A]: snapshot(
          PROJECT_A,
          [
            {
              id: "dddddddd-0000-4000-8000-000000000009",
              type: "STALE_PR",
              severity: "HIGH",
              status: "ACKNOWLEDGED",
              subject_type: "pull_request",
              subject_id: "pr-192",
              created_at: iso(300),
            },
          ],
          SEQ_A,
        ),
        [PROJECT_B]: snapshot(PROJECT_B, RISKS_B, SEQ_B),
      },
    });
    await openPage(page);
    await page.getByTestId("risk-status-select").selectOption("ACKNOWLEDGED");
    await page.getByTestId("risk-alert-card").first().click();

    const drawer = page.getByTestId("risk-detail-drawer");
    await expect(drawer.getByTestId("risk-drawer-acknowledged")).toBeVisible();
    await expect(drawer.getByTestId("risk-drawer-acknowledge")).toHaveCount(0);
    await expect(drawer.getByTestId("risk-drawer-lifecycle-chip")).toHaveText(
      "ACKNOWLEDGED",
    );
    await expect(drawer.getByTestId("risk-drawer-lifecycle")).toContainText(
      /not resolved/i,
    );
    // The snapshot carries no acknowledger: nothing is invented.
    await expect(drawer.getByTestId("risk-drawer-ack-identity")).toHaveText(
      "Acknowledged",
    );
  });

  test("shows a toast only for a genuinely new risk.detected event, once", async ({
    page,
  }) => {
    const { sockets } = await setup(page);
    await openPage(page);
    await expect.poll(() => sockets.length).toBe(1);

    // History at/before the earliest snapshot cursor: no toast.
    sockets[0].send(
      riskEvent(EVENT_OLD, "dddddddd-0000-4000-8000-000000000001"),
    );
    // Replay of a risk that is already in the feed: no toast.
    sockets[0].send(riskEvent("1764700001000-0", RISK_CRITICAL));
    await expect(page.getByTestId("risk-toast")).toHaveCount(0);

    // Genuinely new risk after the floor.
    sockets[0].send(riskEvent(EVENT_NEW, RISK_LIVE));
    const toast = page.getByTestId("risk-toast");
    await expect(toast).toHaveCount(1);
    await expect(page.getByTestId("risk-toast-detail")).toContainText(
      "PR #900",
    );

    // Duplicate delivery of the same risk: still one toast.
    sockets[0].send(riskEvent("1764700002500-0", RISK_LIVE));
    await expect(toast).toHaveCount(1);

    await page.getByTestId("risk-toast-dismiss").click();
    await expect(toast).toHaveCount(0);
  });

  test("exports the currently filtered alerts as CSV", async ({ page }) => {
    await setup(page);
    await openPage(page);

    await page.getByTestId("risk-severity-select").selectOption("CRITICAL");

    const downloadPromise = page.waitForEvent("download");
    await page.getByTestId("risks-export-button").click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toMatch(
      /^risks-alerts-\d{4}-\d{2}-\d{2}\.csv$/,
    );
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8");
    expect(text).toContain(RISK_CRITICAL);
    expect(text).not.toContain(RISK_HIGH);
  });

  test("shows an empty state when there are no active risks", async ({
    page,
  }) => {
    await setup(page, {
      riskSnapshots: {
        [PROJECT_A]: snapshot(PROJECT_A, [], SEQ_A),
        [PROJECT_B]: snapshot(PROJECT_B, [], SEQ_B),
      },
    });
    await openPage(page);
    await expect(page.getByTestId("risks-empty")).toBeVisible();
    await expect(page.getByTestId("risk-summary-active-count")).toHaveText("0");
  });

  test("shows an error state with retry when snapshots fail", async ({
    page,
  }) => {
    await setup(page, { riskStatus: 500 });
    await openPage(page);
    await expect(page.getByTestId("risks-error")).toBeVisible({
      timeout: 20000,
    });
    await expect(page.getByTestId("risks-retry")).toBeVisible();
  });

  test("header actions: Export Report is available, no Configure Alert Rules", async ({
    page,
  }) => {
    await setup(page, { roles: ["TENANT_ADMIN"] });
    await openPage(page);

    await expect(page.getByTestId("risks-export-button")).toBeVisible();
    await expect(page.getByTestId("risks-configure-link")).toHaveCount(0);
  });

  test("is usable on a narrow viewport without horizontal overflow", async ({
    page,
  }) => {
    await setup(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/risks-alerts", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("risks-alerts-page")).toBeVisible({
      timeout: 15000,
    });
    await expect(page.getByTestId("risk-alert-card")).toHaveCount(3);

    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test("header bell shows an indicator and a dropdown with real alerts", async ({
    page,
  }) => {
    await setup(page);
    await openPage(page);

    const bell = page.getByTestId("header-alerts-link");
    await expect(bell).toBeVisible();
    await expect(page.getByTestId("header-alerts-indicator")).toBeVisible();
    await expect(page.getByTestId("nav-risks-alerts-dot")).toBeVisible();

    await bell.click();
    await expect(page.getByTestId("header-alerts-dropdown")).toBeVisible();
    await expect(page.getByTestId("header-alert-item")).toHaveCount(3);
    await expect(page.getByTestId("header-alerts-count")).toContainText(
      "3 Unacknowledged",
    );
    await expect(page.getByTestId("header-alerts-view-all")).toContainText(
      "View All 3 Risks",
    );

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("header-alerts-dropdown")).not.toBeAttached();
  });

  test("header bell and sidebar show no indicator when there are no open risks", async ({
    page,
  }) => {
    await setup(page, {
      riskSnapshots: {
        [PROJECT_A]: snapshot(PROJECT_A, [], SEQ_A),
        [PROJECT_B]: snapshot(PROJECT_B, [], SEQ_B),
      },
    });
    await openPage(page);
    await expect(page.getByTestId("header-alerts-indicator")).toHaveCount(0);
    await expect(page.getByTestId("nav-risks-alerts-dot")).toHaveCount(0);

    await page.getByTestId("header-alerts-link").click();
    await expect(page.getByTestId("header-alerts-empty")).toBeVisible();
  });
});
