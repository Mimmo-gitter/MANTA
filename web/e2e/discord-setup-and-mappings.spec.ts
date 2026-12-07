import { expect, test } from "@playwright/test";
import type { GithubDiscordMappingItem } from "../src/types/discord-mappings";
import {
  makeMockProject,
  mockAuthenticatedSession,
  setupStatefulDiscordMappingsApi,
  setupStatefulProjectsApi,
  type MockIntegrationRow,
} from "./helpers/mock-auth";

const PROJECT_ID = "11111111-1111-1111-1111-000000000042";
const SAMPLE_GUILD_ID = "123456789012345678";
const SAMPLE_PUBLIC_KEY = "a".repeat(64);
const SAMPLE_BOT_TOKEN = [
  "MTIzNDU2Nzg5MDEyMzQ1Njc4OQ",
  "GhIjKl",
  "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-",
].join(".");

const INITIAL_MAPPINGS: GithubDiscordMappingItem[] = [
  {
    id: "dmap-olena",
    github_login: "o-kovalenko",
    discord_user_id: "200000000000000001",
    created_at: "2026-11-18T09:00:00Z",
    updated_at: "2026-11-22T14:30:00Z",
  },
  {
    id: "dmap-dmytro",
    github_login: "d-moroz",
    discord_user_id: "200000000000000002",
    created_at: "2026-11-19T11:00:00Z",
    updated_at: "2026-11-23T10:15:00Z",
  },
];

test.describe("Discord Integration Modal & Project Settings Mappings (TASK-424-4)", () => {
  test("/integrations Discord modal: validates inputs, connects Guild, displays Interactions URL, and handles 400 failure", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    let integrationsList: MockIntegrationRow[] = [
      {
        id: "int-gh-1",
        provider: "github",
        external_account_id: "acme-consulting",
        webhook_url: "https://api.manta.local/api/v1/webhooks/github",
        webhook_secret_masked: "****1234",
        is_active: true,
        created_at: "2026-10-01T10:00:00Z",
      },
    ];
    let shouldFailConnect = true;
    let capturedPayload: Record<string, unknown> | null = null;

    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });

    await page.route(
      (url) => url.pathname === "/api/v1/integrations",
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          await route.fulfill({ status: 204 });
          return;
        }
        if (route.request().method() === "GET") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(integrationsList),
          });
          return;
        }
        await route.fallback();
      },
    );

    await page.route(
      (url) => url.pathname === "/api/v1/integrations/discord/connect",
      async (route) => {
        const req = route.request();
        if (req.method() === "OPTIONS") {
          await route.fulfill({ status: 204 });
          return;
        }
        capturedPayload = req.postDataJSON() as Record<string, unknown>;
        if (shouldFailConnect) {
          await route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({
              detail: "Discord credential validation failed: invalid bot token.",
            }),
          });
          return;
        }
        const created: MockIntegrationRow = {
          id: "int-discord-99",
          provider: "discord",
          external_account_id: SAMPLE_GUILD_ID,
          webhook_url:
            "https://api.manta.local/api/v1/webhooks/integrations/int-discord-99",
          webhook_secret_masked: "****aaaa",
          is_active: true,
          created_at: "2026-12-07T12:00:00Z",
        };
        integrationsList = [...integrationsList, created];
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            ...created,
            tenant_id: "00000000-0000-0000-0000-000000000001",
            status: "connected",
            webhook_secret: SAMPLE_PUBLIC_KEY,
            updated_at: "2026-12-07T12:00:00Z",
          }),
        });
      },
    );

    await page.goto("/integrations");
    await page.getByRole("button", { name: "Connect Integration" }).click();
    await page.getByRole("button", { name: /Discord/i }).click();

    await expect(
      page.getByRole("heading", { name: "Connect Discord" }),
    ).toBeVisible();
    await expect(page.getByTestId("discord-public-key-note")).toBeVisible();

    // Validation guards: bad Guild ID & bad Public Key disable submit
    await page.getByTestId("discord-bot-token-input").fill(`Bot ${SAMPLE_BOT_TOKEN}`);
    await page.getByTestId("discord-guild-id-input").fill("123");
    await expect(
      page.getByText("Guild ID must be a 17-20 digit Discord Snowflake ID."),
    ).toBeVisible();
    await expect(page.getByTestId("discord-connect-submit")).toBeDisabled();

    await page.getByTestId("discord-guild-id-input").fill(SAMPLE_GUILD_ID);
    await page.getByTestId("discord-public-key-input").fill("not-hex");
    await expect(
      page.getByText("Application Public Key must be a 64-character hex Ed25519 key."),
    ).toBeVisible();
    await expect(page.getByTestId("discord-connect-submit")).toBeDisabled();

    // Valid inputs -> backend 400 failure -> FailedStep -> Retry
    await page.getByTestId("discord-public-key-input").fill(SAMPLE_PUBLIC_KEY);
    await expect(page.getByTestId("discord-connect-submit")).toBeEnabled();
    await page.getByTestId("discord-connect-submit").click();

    await expect(
      page.getByText("Discord credential validation failed: invalid bot token."),
    ).toBeVisible();

    shouldFailConnect = false;
    await page.getByRole("button", { name: /Try again|Retry/i }).click();
    await page.getByTestId("discord-connect-submit").click();

    // Connected step shows Interactions Endpoint URL, /blocker command & Ed25519 Ready
    await expect(
      page.getByText("Discord Connected Successfully"),
    ).toBeVisible();
    await expect(
      page.locator(
        'input[value="https://api.manta.local/api/v1/webhooks/integrations/int-discord-99"]',
      ),
    ).toBeVisible();
    await expect(page.getByText("Registered")).toBeVisible();
    await expect(page.getByText("Ready", { exact: true })).toBeVisible();

    // Verify Bot prefix was stripped and public_key forwarded
    expect(capturedPayload).toEqual({
      bot_token: SAMPLE_BOT_TOKEN,
      guild_id: SAMPLE_GUILD_ID,
      public_key: SAMPLE_PUBLIC_KEY,
    });

    await page.getByTestId("discord-connect-done").click();
    await expect(
      page.getByText(`Discord (${SAMPLE_GUILD_ID})`),
    ).toBeVisible();
  });

  test("Project Settings Discord tab: switches channels, sends test alert, toggles alerts, and searches mappings", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    const project = makeMockProject({
      id: PROJECT_ID,
      name: "Core Payment Gateway",
      slug: "core-payment-gateway",
    });

    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulProjectsApi(page, [project]);
    const discordApi = await setupStatefulDiscordMappingsApi(page, PROJECT_ID, {
      connected: true,
      guildId: SAMPLE_GUILD_ID,
      initialChannelId: "100000000000000003",
      initialMappings: INITIAL_MAPPINGS,
    });

    await page.goto("/projects/core-payment-gateway/settings");
    await page.getByTestId("project-tab-slack-alerts").click();
    await page.getByTestId("chat-alerts-provider-discord").click();
    await expect(page).toHaveURL(/tab=discord-alerts/);

    await expect(page.getByTestId("discord-alerts-configured")).toBeVisible();
    await expect(page.getByTestId("discord-channel-status-badge")).toContainText(
      `Connected · Guild ${SAMPLE_GUILD_ID}`,
    );
    await expect(page.getByTestId("discord-channel-picker-trigger")).toContainText(
      "alerts-payments",
    );
    await expect(page.getByTestId("discord-delivery-target-bar")).toContainText(
      "100000000000000003",
    );
    await expect(page.getByTestId("discord-mappings-count-badge")).toHaveText(
      "2 mapped",
    );

    // Search filters visible rows cleanly
    await page.getByTestId("discord-mappings-search-input").fill("dmytro");
    await expect(page.getByTestId("discord-mapping-row-d-moroz")).toBeVisible();
    await expect(page.getByTestId("discord-mapping-row-o-kovalenko")).toHaveCount(
      0,
    );
    await page.getByTestId("discord-mappings-search-input").fill("");

    // Switch channel via searchable picker
    await page.getByTestId("discord-channel-picker-trigger").click();
    await expect(
      page.getByTestId("discord-channel-picker-popover"),
    ).toBeVisible();
    await page.getByTestId("discord-channel-search-input").fill("sec");
    await page.getByTestId("discord-channel-option-100000000000000004").click();

    await expect(
      page.getByTestId("discord-channel-picker-popover"),
    ).toHaveCount(0);
    await expect(page.getByTestId("discord-delivery-target-bar")).toContainText(
      "100000000000000004",
    );
    expect(discordApi.getChannelId()).toBe("100000000000000004");

    // Send Test Alert
    await page.getByTestId("discord-send-test-alert-button").click();
    await expect(page.getByTestId("discord-alerts-toast")).toContainText(
      "Test alert sent to #sec-incidents",
    );
    await expect(page.getByTestId("discord-alerts-toast")).toContainText(
      "185ms",
    );

    // Toggle switch OFF -> pauses alerts (sets null) -> toggle ON restores channel
    const enableSwitch = page.getByTestId("discord-alerts-enable-switch");
    await expect(enableSwitch).toBeChecked();
    await enableSwitch.click();
    await expect(enableSwitch).not.toBeChecked();
    await expect(page.getByTestId("discord-channel-status-badge")).toContainText(
      "Channel Not Set",
    );
    expect(discordApi.getChannelId()).toBeNull();

    await enableSwitch.click();
    await expect(enableSwitch).toBeChecked();
    await expect(page.getByTestId("discord-channel-status-badge")).toContainText(
      `Connected · Guild ${SAMPLE_GUILD_ID}`,
    );
    expect(discordApi.getChannelId()).toBe("100000000000000004");
  });

  test("Project Settings Discord tab: empty state, add mapping, duplicate conflict guard, edit & remove", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    const project = makeMockProject({
      id: PROJECT_ID,
      name: "Core Payment Gateway",
      slug: "core-payment-gateway",
    });

    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulProjectsApi(page, [project]);
    const discordApi = await setupStatefulDiscordMappingsApi(page, PROJECT_ID, {
      connected: true,
      initialChannelId: null,
      initialMappings: [],
    });

    await page.goto(
      "/projects/core-payment-gateway/settings?tab=discord-alerts",
    );

    await expect(page.getByTestId("discord-channel-status-badge")).toContainText(
      "Channel Not Set",
    );
    await expect(page.getByTestId("discord-mappings-empty-state")).toBeVisible();
    await expect(
      page.getByTestId("discord-send-test-alert-button"),
    ).toBeDisabled();

    // Add first mapping
    await page.getByTestId("discord-add-first-mapping-button").click();
    await expect(page.getByTestId("discord-mapping-modal-form")).toBeVisible();
    await page
      .getByTestId("discord-mapping-github-login-input")
      .fill("@O-Kovalenko");
    await page
      .getByTestId("discord-member-option-200000000000000001")
      .click();
    await page.getByTestId("save-discord-mapping-button").click();

    await expect(
      page.getByTestId("discord-mapping-row-o-kovalenko"),
    ).toBeVisible();
    expect(discordApi.getMappings()).toHaveLength(1);

    // Add second mapping for Max Lysenko
    await page.getByTestId("discord-add-mapping-button").click();
    await page
      .getByTestId("discord-mapping-github-login-input")
      .fill("m-lysenko");
    await page
      .getByTestId("discord-member-option-200000000000000003")
      .click();
    await page.getByTestId("save-discord-mapping-button").click();
    await expect(
      page.getByTestId("discord-mapping-row-m-lysenko"),
    ).toBeVisible();

    // Edit m-lysenko -> trigger duplicate Discord user conflict with o-kovalenko
    await page.getByTestId("edit-discord-mapping-m-lysenko").click();
    await page
      .getByTestId("discord-member-option-200000000000000001")
      .click();
    await expect(
      page.getByText(/already mapped to/i),
    ).toBeVisible();
    await expect(page.getByTestId("save-discord-mapping-button")).toBeDisabled();

    // Pick Pavlo Zhuk instead -> Save
    await page
      .getByTestId("discord-member-option-200000000000000004")
      .click();
    await page.getByTestId("save-discord-mapping-button").click();
    await expect(page.getByTestId("discord-mapping-row-m-lysenko")).toContainText(
      "200000000000000004",
    );

    // Remove mapping via confirmation modal
    await page.getByTestId("remove-discord-mapping-m-lysenko").click();
    await expect(
      page.getByTestId("confirm-remove-discord-mapping-button"),
    ).toBeVisible();
    await page.getByTestId("confirm-remove-discord-mapping-button").click();

    await expect(page.getByTestId("discord-mapping-row-m-lysenko")).toHaveCount(
      0,
    );
    expect(discordApi.getMappings()).toHaveLength(1);
  });

  test("Developer role sees read-only Discord access notice and triggers zero /api/v1/discord/* calls", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    const project = makeMockProject({
      id: PROJECT_ID,
      name: "Core Payment Gateway",
      slug: "core-payment-gateway",
    });

    await mockAuthenticatedSession(page, { roles: ["DEVELOPER"] });
    await setupStatefulProjectsApi(page, [project]);
    const discordApi = await setupStatefulDiscordMappingsApi(page, PROJECT_ID, {
      isAdmin: false,
      connected: true,
    });

    await page.goto(
      "/projects/core-payment-gateway/settings?tab=discord-alerts",
    );

    await expect(page.getByTestId("discord-alerts-readonly")).toBeVisible();
    await expect(page.getByTestId("discord-alerts-readonly")).toContainText(
      "Only Tenant Administrators can change Discord alert channels",
    );
    expect(discordApi.getDiscordApiRequestCount()).toBe(0);
  });
});
