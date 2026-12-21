import { test, expect } from "@playwright/test";
import type { ScipRepositoryStatusItem } from "../src/types/scip-index";
import {
  mockAuthenticatedSession,
  setupStatefulScipIndexApi,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_PAYMENTS_ID = "11111111-1111-1111-1111-111111111101";
const PROJECT_ORDERS_ID = "11111111-1111-1111-1111-111111111102";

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

const SAMPLE_SCIP_REPOS: ScipRepositoryStatusItem[] = [
  {
    repository_id: "33333333-3333-3333-3333-000000000001",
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
    repository_id: "33333333-3333-3333-3333-000000000002",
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
    repository_id: "33333333-3333-3333-3333-000000000003",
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

test.describe("Refactoring & Verification — SCIP Index Status (TASK-320-2 / SCRUM-583)", () => {
  test("1. Renders SCIP repository matrix, KPI summary, filters, and enforces zero horizontal overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_SCIP_REPOS,
    });

    await page.goto("/refactoring-verification");

    await expect(
      page.getByRole("heading", { level: 1, name: "Refactoring & Verification" }),
    ).toBeVisible();
    await expect(page.getByText(/Coming soon/i)).not.toBeVisible();
    await expect(page.getByTestId("scip-ram-status-pill")).toContainText(
      "2 / 3 RAM graphs loaded",
    );

    await expect(page.getByTestId("scip-kpi-total-repos")).toHaveText("3");
    await expect(page.getByTestId("scip-kpi-fresh-count")).toHaveText("1 / 3");
    await expect(page.getByTestId("scip-kpi-symbols-count")).toHaveText("40,600");
    await expect(page.getByTestId("scip-kpi-ram-count")).toHaveText("2 Loaded");

    // Table renders FRESH, STALE, and MISSING rows
    await expect(page.getByTestId("scip-repositories-table")).toBeVisible();
    await expect(
      page.getByTestId(`scip-freshness-badge-${SAMPLE_SCIP_REPOS[0].repository_id}`),
    ).toHaveText("FRESH");
    await expect(
      page.getByTestId(`scip-freshness-badge-${SAMPLE_SCIP_REPOS[1].repository_id}`),
    ).toHaveText("STALE");
    await expect(
      page.getByTestId(`scip-freshness-badge-${SAMPLE_SCIP_REPOS[2].repository_id}`),
    ).toHaveText("MISSING");

    // Filter by freshness chip
    await page.getByTestId("scip-freshness-chip-STALE").click();
    await expect(
      page.getByTestId(`scip-repo-row-${SAMPLE_SCIP_REPOS[1].repository_id}`),
    ).toBeVisible();
    await expect(
      page.getByTestId(`scip-repo-row-${SAMPLE_SCIP_REPOS[0].repository_id}`),
    ).not.toBeVisible();

    await page.getByTestId("scip-freshness-chip-ALL").click();
    await page.getByTestId("scip-filter-input").fill("ledger");
    await expect(
      page.getByTestId(`scip-repo-row-${SAMPLE_SCIP_REPOS[2].repository_id}`),
    ).toBeVisible();
    await expect(
      page.getByTestId(`scip-repo-row-${SAMPLE_SCIP_REPOS[1].repository_id}`),
    ).not.toBeVisible();

    await page.getByTestId("scip-filter-input").fill("");

    const hasOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(hasOverflow).toBe(false);
  });

  test("2. Inspects repository in SCIP detail drawer, validates SHA, enqueues high-priority SCIP re-index, and polls to FRESH", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    const api = await setupStatefulScipIndexApi(page, {
      repositories: SAMPLE_SCIP_REPOS,
      completeAfterPolls: 2,
    });

    await page.goto("/refactoring-verification");

    const staleRepo = SAMPLE_SCIP_REPOS[1];
    await page.getByTestId(`scip-repo-inspect-${staleRepo.repository_id}`).click();

    const drawer = page.getByTestId("scip-detail-drawer");
    await expect(drawer).toBeVisible();
    await expect(page.getByTestId("scip-drawer-title")).toHaveText(
      staleRepo.full_name,
    );
    await expect(page.getByTestId("scip-drawer-parity-banner")).toContainText(
      "Commit SHA Mismatch Detected",
    );
    await expect(page.getByTestId("scip-drawer-storage-uri")).toContainText(
      "s3://manta-scip/tenants/acme/4a19e72.scip",
    );

    // Close via top-right X button and re-open, then close via Escape key
    await page.getByTestId("scip-drawer-close-icon").click();
    await expect(drawer).not.toBeVisible();

    await page.getByTestId(`scip-repo-inspect-${staleRepo.repository_id}`).click();
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeVisible();

    // Re-open and transition from full-height drawer to trigger modal
    await page.getByTestId(`scip-repo-inspect-${staleRepo.repository_id}`).click();
    await expect(drawer).toBeVisible();
    await page.getByTestId("scip-drawer-trigger-button").click();
    const modal = page.getByTestId("scip-trigger-modal");
    await expect(modal).toBeVisible();

    // Validate malformed commit SHA before submission
    const shaInput = page.getByTestId("scip-trigger-sha-input");
    await shaInput.fill("invalid-sha!");
    await page.getByTestId("scip-trigger-submit-button").click();
    await expect(page.getByTestId("scip-trigger-sha-error")).toBeVisible();
    expect(api.getTriggeredPayloads().length).toBe(0);

    // Fix SHA, confirm high priority is selected, submit HTTP 202
    await shaInput.fill("c92d01a8f40b91042c2233445566778899001122");
    await page.getByTestId("scip-priority-card-high").click();
    await page.getByTestId("scip-trigger-submit-button").click();

    await expect(modal).not.toBeVisible();
    await expect(page.getByTestId("scip-queued-job-banner")).toBeVisible();
    await expect(
      page.getByTestId(`scip-queued-badge-${staleRepo.repository_id}`),
    ).toContainText("Queued · high");

    expect(api.getTriggeredPayloads()[0]).toEqual({
      repositoryId: staleRepo.repository_id,
      payload: {
        priority: "high",
        commit_sha: "c92d01a8f40b91042c2233445566778899001122",
      },
    });

    // Polling clears queued state once worker completes indexing and freshness reaches FRESH
    await expect(
      page.getByTestId(`scip-freshness-badge-${staleRepo.repository_id}`),
    ).toHaveText("FRESH", { timeout: 9000 });
    await expect(
      page.getByTestId(`scip-queued-badge-${staleRepo.repository_id}`),
    ).not.toBeVisible();
  });

  test("3. Renders empty linked repositories state and enforces RBAC guard for unauthorized roles", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: [],
    });

    await page.goto("/refactoring-verification");
    await expect(page.getByTestId("scip-empty-repos")).toBeVisible();
    await expect(page.getByTestId("scip-empty-projects-link")).toHaveAttribute(
      "href",
      "/projects",
    );

    // Role without VIEW_TECH_DEBT_AND_SCIP_GRAPH (PROJECT_MANAGER) gets RBAC restricted screen
    await mockAuthenticatedSession(page, {
      roles: ["PROJECT_MANAGER"],
      projects: SAMPLE_PROJECTS,
    });
    await page.goto("/refactoring-verification");
    await expect(page.getByTestId("scip-rbac-restricted")).toBeVisible();
    await expect(page.getByTestId("scip-ram-status-pill")).toContainText(
      "HTTP 403",
    );
  });
});
