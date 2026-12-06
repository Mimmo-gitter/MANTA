import { test, expect } from "@playwright/test";
import type { ScipRepositoryStatusItem } from "../src/types/scip-index";
import {
  mockAuthenticatedSession,
  setupStatefulScipIndexApi,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "11111111-1111-1111-1111-111111111101";

const SMOKE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: "Core Payments",
    slug: "core-payments",
    tenant_id: TENANT_ID,
  },
];

const SMOKE_REPOS: ScipRepositoryStatusItem[] = [
  {
    repository_id: "33333333-3333-3333-3333-000000000001",
    project_id: PROJECT_ID,
    full_name: "acme/core-payments-api",
    default_branch: "main",
    commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
    latest_commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
    freshness: "FRESH",
    symbols_count: 50000,
    indexer_version: "scip-python 0.4.2",
    indexed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
    graph_loaded_in_ram: true,
    scip_protobuf_storage_uri: "s3://manta-scip/tenants/acme/8f31c0d.scip",
  },
  {
    repository_id: "33333333-3333-3333-3333-000000000002",
    project_id: PROJECT_ID,
    full_name: "acme/ledger-worker",
    default_branch: "main",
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

test.describe("/refactoring-verification UI Smoke Test (TASK-320-3 / SCRUM-584)", () => {
  test("renders /refactoring-verification page, SCIP KPI strip, RAM graph status pill, and repo rows with zero horizontal overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SMOKE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: SMOKE_REPOS,
    });

    await page.goto("/refactoring-verification");

    await expect(
      page.getByRole("heading", { level: 1, name: "Refactoring & Verification" }),
    ).toBeVisible();
    await expect(page.getByText(/Coming soon/i)).not.toBeVisible();
    await expect(page.getByTestId("scip-ram-status-pill")).toContainText(
      "1 / 2 RAM graphs loaded",
    );
    await expect(page.getByTestId("scip-kpi-total-repos")).toHaveText("2");
    await expect(page.getByTestId("scip-kpi-fresh-count")).toHaveText("1 / 2");
    await expect(page.getByTestId("scip-kpi-symbols-count")).toHaveText("50,000");
    await expect(page.getByTestId("scip-kpi-ram-count")).toHaveText("1 Loaded");

    await expect(page.getByText("acme/core-payments-api")).toBeVisible();
    await expect(page.getByText("acme/ledger-worker")).toBeVisible();

    const hasOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(hasOverflow).toBe(false);
  });
});
