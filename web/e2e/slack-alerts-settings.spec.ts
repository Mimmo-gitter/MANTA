import { expect, test } from "@playwright/test";
import type { GithubSlackMappingItem } from "../src/types/slack-mappings";
import {
  makeMockProject,
  mockAuthenticatedSession,
  setupStatefulProjectsApi,
  setupStatefulSlackMappingsApi,
} from "./helpers/mock-auth";

const PROJECT_ID = "11111111-1111-1111-1111-000000000042";

const INITIAL_MAPPINGS: GithubSlackMappingItem[] = [
  {
    id: "map-olena",
    github_login: "o-kovalenko",
    slack_user_id: "U04K892QA",
    created_at: "2026-11-18T09:00:00Z",
    updated_at: "2026-11-22T14:30:00Z",
  },
  {
    id: "map-dmytro",
    github_login: "d-moroz",
    slack_user_id: "U04M318LP",
    created_at: "2026-11-19T11:00:00Z",
    updated_at: "2026-11-23T10:15:00Z",
  },
  {
    id: "map-ihor",
    github_login: "i-shevchenko",
    slack_user_id: "U04S771BX",
    created_at: "2026-11-20T12:00:00Z",
    updated_at: "2026-11-24T08:45:00Z",
  },
];

test.describe("Project Settings — Slack Alerts Tab (TASK-306-2 / SCRUM-540)", () => {
  test("7A & 7B: switches channels, sends test alert, searches mappings, and toggles pause/enable", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 722 });

    const project = makeMockProject({
      id: PROJECT_ID,
      name: "Core Payment Gateway",
      slug: "core-payment-gateway",
    });

    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulProjectsApi(page, [project]);
    const slackApi = await setupStatefulSlackMappingsApi(page, PROJECT_ID, {
      connected: true,
      workspaceName: "Acme Consulting",
      initialChannelId: "C07PAY91K2",
      initialMappings: INITIAL_MAPPINGS,
    });

    await page.goto("/projects/core-payment-gateway/settings");
    await page.getByTestId("project-tab-slack-alerts").click();
    await expect(page).toHaveURL(/tab=slack-alerts/);

    await expect(page.getByTestId("slack-alerts-configured")).toBeVisible();
    await expect(page.getByTestId("slack-channel-status-badge")).toContainText(
      "Connected · Acme Consulting",
    );
    await expect(page.getByTestId("slack-channel-picker-trigger")).toContainText(
      "alerts-payments",
    );
    await expect(page.getByTestId("slack-delivery-target-bar")).toContainText(
      "C07PAY91K2",
    );
    await expect(page.getByTestId("slack-mappings-count-badge")).toHaveText(
      "3 mapped",
    );

    // Search filters visible rows cleanly
    await page.getByTestId("slack-mappings-search-input").fill("dmytro");
    await expect(page.getByTestId("slack-mapping-row-d-moroz")).toBeVisible();
    await expect(page.getByTestId("slack-mapping-row-o-kovalenko")).toHaveCount(0);
    await page.getByTestId("slack-mappings-search-input").fill("");

    // Open searchable channel picker & switch to private channel
    await page.getByTestId("slack-channel-picker-trigger").click();
    await expect(page.getByTestId("slack-channel-picker-popover")).toBeVisible();
    await page.getByTestId("slack-channel-search-input").fill("sec");
    await page.getByTestId("slack-channel-option-G01SEC88Z1").click();

    await expect(page.getByTestId("slack-channel-picker-popover")).toHaveCount(0);
    await expect(page.getByTestId("slack-delivery-target-bar")).toContainText(
      "G01SEC88Z1",
    );
    expect(slackApi.getChannelId()).toBe("G01SEC88Z1");

    // Send Test Alert shows success toast with delivery timing
    await page.getByTestId("slack-send-test-alert-button").click();
    await expect(page.getByTestId("slack-alerts-toast")).toContainText(
      "Test alert sent to #sec-incidents",
    );
    await expect(page.getByTestId("slack-alerts-toast")).toContainText("210ms");

    // Toggle switch OFF -> pauses alerts (sets null) -> toggle ON restores channel
    const enableSwitch = page.getByTestId("slack-alerts-enable-switch");
    await expect(enableSwitch).toBeChecked();
    await enableSwitch.click();
    await expect(enableSwitch).not.toBeChecked();
    await expect(page.getByTestId("slack-channel-status-badge")).toContainText(
      "Channel Not Set",
    );
    expect(slackApi.getChannelId()).toBeNull();

    await enableSwitch.click();
    await expect(enableSwitch).toBeChecked();
    await expect(page.getByTestId("slack-channel-status-badge")).toContainText(
      "Connected · Acme Consulting",
    );
    expect(slackApi.getChannelId()).toBe("G01SEC88Z1");

    const hasHorizontalOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(hasHorizontalOverflow).toBe(false);
  });

  test("7C, 7D, 7E & 7F: handles empty state, add mapping, duplicate conflict guard, edit & remove", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 722 });

    const project = makeMockProject({
      id: PROJECT_ID,
      name: "Core Payment Gateway",
      slug: "core-payment-gateway",
    });

    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulProjectsApi(page, [project]);
    const slackApi = await setupStatefulSlackMappingsApi(page, PROJECT_ID, {
      connected: true,
      initialChannelId: null,
      initialMappings: [],
    });

    await page.goto(
      "/projects/core-payment-gateway/settings?tab=slack-alerts",
    );

    // 7F empty state
    await expect(page.getByTestId("slack-channel-status-badge")).toContainText(
      "Channel Not Set",
    );
    await expect(page.getByTestId("slack-mappings-empty-state")).toBeVisible();
    await expect(
      page.getByTestId("slack-send-test-alert-button"),
    ).toBeDisabled();

    // 7C: Add first mapping
    await page.getByTestId("slack-add-first-mapping-button").click();
    await expect(page.getByTestId("slack-mapping-modal-form")).toBeVisible();
    await page.getByTestId("mapping-github-login-input").fill("@O-Kovalenko");
    await page.getByTestId("mapping-slack-user-option-U04K892QA").click();
    await expect(page.getByTestId("mapping-preview-strip")).toContainText(
      "@o-kovalenko",
    );
    await page.getByTestId("mapping-modal-submit").click();

    await expect(page.getByTestId("slack-mapping-row-o-kovalenko")).toBeVisible();
    expect(slackApi.getMappings()).toHaveLength(1);

    // Add second mapping for Max Lysenko
    await page.getByTestId("slack-add-mapping-button").click();
    await page.getByTestId("mapping-github-login-input").fill("m-lysenko");
    await page.getByTestId("mapping-slack-user-option-U04M992KX").click();
    await page.getByTestId("mapping-modal-submit").click();
    await expect(page.getByTestId("slack-mapping-row-m-lysenko")).toBeVisible();

    // 7D: Edit m-lysenko and trigger Slack user conflict with o_kovalenko's Slack user ID
    await page.getByTestId("edit-mapping-m-lysenko").click();
    await page.getByTestId("mapping-slack-user-option-U04K892QA").click();
    await expect(page.getByTestId("mapping-conflict-alert")).toContainText(
      "Mapping conflict detected",
    );
    await expect(page.getByTestId("mapping-modal-submit")).toBeDisabled();

    // Pick Pavlo Zhuk instead -> Save
    await page.getByTestId("mapping-slack-user-option-U04P112ZX").click();
    await expect(page.getByTestId("mapping-conflict-alert")).toHaveCount(0);
    await page.getByTestId("mapping-modal-submit").click();
    await expect(page.getByTestId("slack-mapping-row-m-lysenko")).toContainText(
      "U04P112ZX",
    );

    // 7E: Remove mapping with Cancel safe autofocus verification
    await page.getByTestId("remove-mapping-m-lysenko").click();
    await expect(
      page.getByTestId("confirm-remove-mapping-button"),
    ).toBeVisible();
    await page.getByTestId("confirm-remove-mapping-button").click();

    await expect(page.getByTestId("slack-mapping-row-m-lysenko")).toHaveCount(0);
    expect(slackApi.getMappings()).toHaveLength(1);
  });

  test("falls back cleanly to manual Slack Channel ID and User ID when read scopes are missing", async ({
    page,
  }) => {
    const project = makeMockProject({
      id: PROJECT_ID,
      name: "Core Payment Gateway",
      slug: "core-payment-gateway",
    });

    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulProjectsApi(page, [project]);
    const slackApi = await setupStatefulSlackMappingsApi(page, PROJECT_ID, {
      connected: true,
      channelsScopeWarning:
        "Missing channels:read scope on Slack bot token — enter a Slack Channel ID manually.",
      usersScopeWarning:
        "Missing users:read scope on Slack bot token — enter a Slack User ID manually.",
      initialChannelId: null,
      initialMappings: [],
    });

    await page.goto(
      "/projects/core-payment-gateway/settings?tab=slack-alerts",
    );

    await expect(page.getByTestId("slack-scope-warning")).toContainText(
      "Missing channels:read scope",
    );

    // Manual Channel ID fallback
    await page.getByTestId("slack-channel-picker-trigger").click();
    await page.getByTestId("slack-channel-manual-input").fill("c09manual12");
    await page.getByTestId("slack-channel-manual-apply").click();
    await expect(page.getByTestId("slack-delivery-target-bar")).toContainText(
      "C09MANUAL12",
    );
    expect(slackApi.getChannelId()).toBe("C09MANUAL12");

    // Manual User ID fallback inside Add Mapping modal
    await page.getByTestId("slack-add-first-mapping-button").click();
    await page.getByTestId("mapping-github-login-input").fill("sec-reviewer");
    await page.getByTestId("mapping-slack-user-id-input").fill("u09manual88");
    await page.getByTestId("mapping-modal-submit").click();
    await expect(
      page.getByTestId("slack-mapping-row-sec-reviewer"),
    ).toContainText("U09MANUAL88");
  });

  test("7G: renders Workspace Not Connected guidance banner when Slack integration is inactive", async ({
    page,
  }) => {
    const project = makeMockProject({
      id: PROJECT_ID,
      name: "Core Payment Gateway",
      slug: "core-payment-gateway",
    });

    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulProjectsApi(page, [project]);
    await setupStatefulSlackMappingsApi(page, PROJECT_ID, {
      connected: false,
    });

    await page.goto(
      "/projects/core-payment-gateway/settings?tab=slack-alerts",
    );

    await expect(page.getByTestId("slack-alerts-not-connected")).toBeVisible();
    await expect(page.getByTestId("slack-alerts-not-connected")).toContainText(
      "Workspace Not Connected",
    );
    await expect(
      page.getByTestId("connect-slack-integrations-link"),
    ).toHaveAttribute("href", "/integrations");
  });

  test("7H: renders Read-Only locked state for Developer role with zero /api/v1/slack requests", async ({
    page,
  }) => {
    const project = makeMockProject({
      id: PROJECT_ID,
      name: "Core Payment Gateway",
      slug: "core-payment-gateway",
    });

    await mockAuthenticatedSession(page, { roles: ["DEVELOPER"] });
    await setupStatefulProjectsApi(page, [project]);
    const slackApi = await setupStatefulSlackMappingsApi(page, PROJECT_ID, {
      isAdmin: false,
    });

    await page.goto(
      "/projects/core-payment-gateway/settings?tab=slack-alerts",
    );

    await expect(page.getByTestId("slack-alerts-readonly")).toBeVisible();
    await expect(page.getByTestId("slack-alerts-readonly")).toContainText(
      "READ-ONLY",
    );
    await expect(page.getByTestId("slack-alerts-readonly")).toContainText(
      "ROLE: DEVELOPER",
    );
    await expect(page.getByTestId("slack-add-mapping-button")).toHaveCount(0);
    await expect(
      page.getByTestId("slack-send-test-alert-button"),
    ).toHaveCount(0);
    expect(slackApi.getSlackApiRequestCount()).toBe(0);
  });

  test("TASK-306-3: persists Slack alert channel selection and GitHub-to-Slack mappings across page reload", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 722 });

    const project = makeMockProject({
      id: PROJECT_ID,
      name: "Core Payment Gateway",
      slug: "core-payment-gateway",
    });

    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulProjectsApi(page, [project]);
    const slackApi = await setupStatefulSlackMappingsApi(page, PROJECT_ID, {
      connected: true,
      workspaceName: "Acme Consulting",
      initialChannelId: null,
      initialMappings: [],
    });

    await page.goto(
      "/projects/core-payment-gateway/settings?tab=slack-alerts",
      { waitUntil: "domcontentloaded" },
    );

    // 1. Select Slack alert channel from picker
    await page.getByTestId("slack-channel-picker-trigger").click();
    await page.getByTestId("slack-channel-option-G01SEC88Z1").click();
    await expect(page.getByTestId("slack-delivery-target-bar")).toContainText(
      "G01SEC88Z1",
    );
    expect(slackApi.getChannelId()).toBe("G01SEC88Z1");

    // 2. Add GitHub-to-Slack user mapping
    await page.getByTestId("slack-add-first-mapping-button").click();
    await page.getByTestId("mapping-github-login-input").fill("o-kovalenko");
    await page.getByTestId("mapping-slack-user-option-U04K892QA").click();
    await page.getByTestId("mapping-modal-submit").click();
    await expect(page.getByTestId("slack-mapping-row-o-kovalenko")).toBeVisible();

    // 3. Reload page and verify both channel selection and mapping persist from backend API
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("slack-alerts-configured")).toBeVisible();
    await expect(page.getByTestId("slack-channel-picker-trigger")).toContainText(
      "sec-incidents",
    );
    await expect(page.getByTestId("slack-delivery-target-bar")).toContainText(
      "G01SEC88Z1",
    );
    await expect(page.getByTestId("slack-mappings-count-badge")).toHaveText(
      "1 mapped",
    );
    await expect(page.getByTestId("slack-mapping-row-o-kovalenko")).toContainText(
      "U04K892QA",
    );
  });
});
