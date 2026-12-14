import { expect, test, type Page } from "@playwright/test";

import {
  fulfillCorsJson,
  makeMockProject,
  mockAuthenticatedSession,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "11111111-1111-1111-1111-000000000001";
const SPRINT_ID = "22222222-2222-4222-8222-000000000001";

const RISK_2FA = "aaaaaaaa-0000-4000-8000-000000000416";
const CHANGE_2FA = "bbbbbbbb-0000-4000-8000-000000000416";
const ISSUE_2FA = "cccccccc-0000-4000-8000-000000000416";

const RISK_FALLBACK = "aaaaaaaa-0000-4000-8000-000000000417";
const CHANGE_FALLBACK = "bbbbbbbb-0000-4000-8000-000000000417";
const ISSUE_FALLBACK = "cccccccc-0000-4000-8000-000000000417";

const NOW = Date.now();
const iso = (minutesAgo: number) =>
  new Date(NOW - minutesAgo * 60_000).toISOString();

function makeBackendAlerts() {
  return [
    {
      requirement_change_id: CHANGE_2FA,
      risk_id: RISK_2FA,
      issue_id: ISSUE_2FA,
      issue_key: "MANTA-416",
      issue_title: "Enforce 2FA on user login",
      project_id: PROJECT_ID,
      project_name: "Core Platform",
      sprint_id: SPRINT_ID,
      sprint_name: "Sprint 14",
      sprint_state: "active",
      changed_at: iso(15),
      detected_at: iso(15),
      severity: "CRITICAL",
      status: "OPEN",
      reason: "Flips mandatory 2FA requirement to prohibited.",
      change_types: ["polarity"],
      verified_by: "llm",
      reviewed_by: null,
      reviewed_at: null,
      from_version: 1,
      to_version: 2,
      constraint_changes: [
        {
          type: "polarity",
          before: "must require 2FA",
          after: "must not require 2FA",
          context: "The login flow must not require 2FA for all users.",
        },
      ],
      volume_change_ratio: 0.1,
      diff_elapsed_ms: 1.4,
      content_hash: "a1b2c3d4e5f6",
      ai_mode: "local_only",
      has_risk: true,
      scope_expansion: true,
      jira_url: "https://acme.atlassian.net/browse/MANTA-416",
      reviewer_name: null,
      reviewer_handle: null,
    },
    {
      requirement_change_id: CHANGE_FALLBACK,
      risk_id: RISK_FALLBACK,
      issue_id: ISSUE_FALLBACK,
      issue_key: "MANTA-417",
      issue_title: "Export billing report as CSV and PDF",
      project_id: PROJECT_ID,
      project_name: "Core Platform",
      sprint_id: SPRINT_ID,
      sprint_name: "Sprint 14",
      sprint_state: "active",
      changed_at: iso(45),
      detected_at: iso(45),
      severity: "HIGH",
      status: "OPEN",
      reason: "Stage-1 lexical (LLM timeout): AC volume +140%, changes: volume_expansion",
      change_types: ["volume_expansion"],
      verified_by: "lexical_fallback",
      reviewed_by: null,
      reviewed_at: null,
      from_version: 1,
      to_version: 2,
      constraint_changes: [
        {
          type: "volume_expansion",
          before: "10 words",
          after: "24 words",
        },
      ],
      volume_change_ratio: 1.4,
      diff_elapsed_ms: 2.1,
      content_hash: "f6e5d4c3b2a1",
      ai_mode: "local_only",
      has_risk: true,
      scope_expansion: true,
      jira_url: "https://acme.atlassian.net/browse/MANTA-417",
      reviewer_name: null,
      reviewer_handle: null,
    },
  ];
}

function makeAlertDetail(alert: ReturnType<typeof makeBackendAlerts>[number]) {
  return {
    ...alert,
    rev_a_version: 1,
    rev_b_version: 2,
    rev_a_text: "The login flow must require 2FA for all users.",
    rev_b_text: "The login flow must not require 2FA for all users.",
    segments: [
      { op: "equal", text: "The login flow must " },
      { op: "insert", text: "not " },
      { op: "equal", text: "require 2FA for all users." },
    ],
  };
}

interface SetupOptions {
  roles?: string[];
  listStatus?: number;
}

async function setupScopeCreepMocks(page: Page, options: SetupOptions = {}) {
  const alerts = makeBackendAlerts();
  let listCalls = 0;

  await mockAuthenticatedSession(page, {
    tenantId: TENANT_ID,
    roles: options.roles ?? ["PROJECT_MANAGER"],
    projects: [
      makeMockProject({
        id: PROJECT_ID,
        name: "Core Platform",
        slug: "core-platform",
      }),
    ],
  });

  await page.route("**/api/v1/projects/*/sprints", async (route) => {
    if (route.request().method() === "OPTIONS") {
      await fulfillCorsJson(route, 204);
      return;
    }
    await fulfillCorsJson(route, 200, [
      {
        id: SPRINT_ID,
        name: "Sprint 14",
        state: "active",
        start_date: iso(60 * 24 * 3),
        end_date: null,
      },
    ]);
  });

  await page.route("**/api/v1/projects/*/scope-alerts**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") {
      await fulfillCorsJson(route, 204);
      return;
    }

    const url = new URL(req.url());
    const parts = url.pathname.split("/").filter(Boolean);
    const scopeAlertsIdx = parts.indexOf("scope-alerts");
    const riskId = scopeAlertsIdx >= 0 ? parts[scopeAlertsIdx + 1] : undefined;
    const action = scopeAlertsIdx >= 0 ? parts[scopeAlertsIdx + 2] : undefined;

    if (!riskId) {
      listCalls += 1;
      if (options.listStatus && options.listStatus >= 400 && listCalls <= 2) {
        await fulfillCorsJson(route, options.listStatus, {
          detail: "Scope alerts upstream unavailable",
        });
        return;
      }
      await fulfillCorsJson(route, 200, alerts);
      return;
    }

    const target = alerts.find((a) => a.risk_id === riskId) ?? alerts[0];

    if (action === "history" && req.method() === "GET") {
      await fulfillCorsJson(route, 200, {
        requirement_change_id: target.requirement_change_id,
        issue_key: target.issue_key,
        issue_title: target.issue_title,
        from_version: 1,
        to_version: 2,
        events: [
          {
            kind: "modified",
            title: "Acceptance criteria updated",
            occurred_at: target.changed_at,
            actor: "Jira Webhook",
            description: "polarity",
            status: "COMPLETED",
            tags: ["polarity"],
            text: "The login flow must not require 2FA for all users.",
            segments: [],
          },
        ],
      });
      return;
    }

    if (action === "review" && req.method() === "POST") {
      const payload = JSON.parse(req.postData() || "{}") as {
        decision?: string;
      };
      target.status =
        payload.decision === "DISMISSED" ? "RESOLVED" : "ACKNOWLEDGED";
      target.reviewed_at = new Date().toISOString();
      target.reviewer_name = "Pavlo Zhuk";
      await fulfillCorsJson(route, 200, target);
      return;
    }

    if (req.method() === "GET") {
      await fulfillCorsJson(route, 200, makeAlertDetail(target));
      return;
    }

    await fulfillCorsJson(route, 404, { detail: "Not found" });
  });

  return { alerts };
}

test.describe("/scope-creep portal E2E", () => {
  test("renders KPI cards, 2FA polarity flip alert, and LLM timeout fallback row", async ({
    page,
  }) => {
    await setupScopeCreepMocks(page);
    await page.goto("/scope-creep");

    await expect(page.getByTestId("scope-creep-page")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("scope-kpi-cards")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("scope-kpi-total-value")).toHaveText("2");
    await expect(page.getByTestId("scope-kpi-potential-value")).toHaveText("2");
    await expect(page.getByTestId("scope-kpi-critical-value")).toHaveText("1");
    await expect(page.getByTestId("scope-kpi-awaiting-value")).toHaveText("2");

    const rows = page.getByTestId("scope-alert-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("MANTA-416");
    await expect(rows.nth(0)).toContainText("CRITICAL");
    await expect(rows.nth(1)).toContainText("MANTA-417");
    await expect(rows.nth(1)).toContainText("HIGH");
  });

  test("filters alerts by search input and clears filters", async ({ page }) => {
    await setupScopeCreepMocks(page);
    await page.goto("/scope-creep");

    await expect(page.getByTestId("scope-alert-row")).toHaveCount(2, {
      timeout: 15_000,
    });

    await page.getByTestId("scope-search").fill("MANTA-416");
    await expect(page.getByTestId("scope-alert-row")).toHaveCount(1);
    await expect(page.getByTestId("scope-alert-row").first()).toContainText(
      "MANTA-416",
    );

    await page.getByTestId("scope-clear-filters").click();
    await expect(page.getByTestId("scope-alert-row")).toHaveCount(2, {
      timeout: 15_000,
    });
  });

  test("opens drawer with Rev A vs Rev B diff, Stage 1/2 analysis, history, and confirms review", async ({
    page,
  }) => {
    await setupScopeCreepMocks(page);
    await page.goto("/scope-creep");

    await page.getByTestId("scope-inspect").first().click();

    const drawer = page.getByTestId("scope-alert-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId("scope-stage1")).toBeVisible();
    await expect(drawer.getByTestId("scope-stage1-polarity")).toContainText(
      "Changed",
    );
    await expect(drawer.getByTestId("scope-stage2")).toBeVisible();
    await expect(drawer.getByTestId("scope-stage2-reason")).toContainText(
      "2FA",
    );
    await expect(drawer.getByTestId("scope-diff-original")).toContainText(
      "The login flow must require 2FA for all users.",
    );
    await expect(drawer.getByTestId("scope-diff-modified")).toContainText(
      "not",
    );

    // Switch to History view and back
    await drawer.getByTestId("scope-view-history").click();
    await expect(drawer.getByTestId("scope-history")).toBeVisible();
    await drawer.getByTestId("scope-back-to-details").click();
    await expect(drawer.getByTestId("scope-stage1")).toBeVisible();

    // Confirm review via modal
    await drawer.getByTestId("scope-mark-reviewed").click();
    const modal = page.getByTestId("scope-review-modal");
    await expect(modal).toBeVisible();
    await modal.getByTestId("scope-confirm-review").click();

    await expect(modal).toBeHidden();
    await expect(page.getByTestId("scope-kpi-awaiting-value")).toHaveText("1");
  });

  test("enforces RBAC: QA_ENGINEER is redirected away from /scope-creep and nav link is hidden", async ({
    page,
  }) => {
    await setupScopeCreepMocks(page, { roles: ["QA_ENGINEER"] });
    await page.goto("/scope-creep");

    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("link", { name: "Scope Creep" })).toHaveCount(
      0,
    );
    await expect(page.getByTestId("scope-alerts-table")).toHaveCount(0);
  });

  test("shows error state on upstream 503 and recovers on retry", async ({
    page,
  }) => {
    await setupScopeCreepMocks(page, { listStatus: 503 });
    await page.goto("/scope-creep");

    await expect(page.getByTestId("scope-error-code")).toContainText(
      "ERR_UPSTREAM_503",
    );
    await page.getByTestId("scope-retry").click();
    await expect(page.getByTestId("scope-alerts-table")).toBeVisible();
    await expect(page.getByTestId("scope-alert-row")).toHaveCount(2, {
      timeout: 15_000,
    });
  });
});
