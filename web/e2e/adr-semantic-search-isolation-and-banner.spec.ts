import { test, expect } from "@playwright/test";
import type { ADRSearchResultItem } from "../src/types/adr-search";
import {
  mockAuthenticatedSession,
  setupStatefulAdrSearchApi,
} from "./helpers/mock-auth";

const TENANT_A_ID = "11111111-1111-1111-1111-111111111111";
const TENANT_B_ID = "99999999-9999-9999-9999-999999999999";
const PROJECT_A_ID = "11111111-1111-1111-1111-111111111101";

const SAMPLE_PROJECTS = [
  {
    id: PROJECT_A_ID,
    name: "Core Payments Platform",
    slug: "core-payments-platform",
    tenant_id: TENANT_A_ID,
  },
];

const MIXED_ADRS: ADRSearchResultItem[] = [
  {
    id: "014a9b10-aaaa-4444-8888-000000000014",
    tenant_id: TENANT_A_ID,
    project_id: PROJECT_A_ID,
    title: "Transactional Outbox Pattern for Event Delivery",
    decision_summary:
      "Persist domain events in PostgreSQL outbox_events before relaying to [REDACTED_COMPANY_NAME] at [REDACTED_IP_ADDRESS]:9092.",
    architecture_pattern: "Event-Driven",
    visibility: "TENANT_PRIVATE",
    status: "approved",
    sanitization_verified: true,
    similarity: 0.95,
    redaction_count: 2,
    source_commit_sha: "8f31c0d4e2a90011223344556677889900aabbcc",
    approved_by: "22222222-2222-2222-2222-222222222201",
    approved_at: "2026-11-28T14:22:00Z",
    created_at: "2026-11-27T09:00:00Z",
    updated_at: "2026-11-28T14:22:00Z",
  },
  {
    id: "777a7a70-dddd-4444-8888-000000000777",
    tenant_id: TENANT_A_ID,
    project_id: PROJECT_A_ID,
    title: "Quarantined Scanner Failure ADR Must Never Render",
    decision_summary: "Quarantined record.",
    architecture_pattern: "Event-Driven",
    visibility: "TENANT_PRIVATE",
    status: "quarantined",
    sanitization_verified: false,
    similarity: 0.99,
    redaction_count: 0,
    source_commit_sha: null,
    approved_by: null,
    approved_at: null,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
  },
  {
    id: "888b8b80-eeee-4444-8888-000000000888",
    tenant_id: TENANT_B_ID,
    project_id: "99999999-9999-9999-9999-999999999901",
    title: "Cross-Tenant Beta ADR Must Never Appear",
    decision_summary: "Cross-tenant global ADR.",
    architecture_pattern: "Event-Driven",
    visibility: "GLOBAL",
    status: "approved",
    sanitization_verified: true,
    similarity: 0.99,
    redaction_count: 0,
    source_commit_sha: null,
    approved_by: null,
    approved_at: "2026-12-01T10:00:00Z",
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
  },
];

test.describe("Semantic Search & ADR Knowledge Base Isolation + Index-Rebuilding Banner (TASK-319-3 / SCRUM-581)", () => {
  test("1. /semantic-search shows only Tenant A approved ADRs, inspects detail drawer, and displays index-rebuilding banner", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      tenantId: TENANT_A_ID,
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulAdrSearchApi(page, {
      tenantId: TENANT_A_ID,
      items: MIXED_ADRS,
      aiProcessingMode: "local_only",
      activeEmbeddingDimensions: 384,
      activeEmbeddingModel: "bge-small-en-v1.5",
      reindexProgression: [
        {
          rebuilding: true,
          reindex_status: "running",
          reindexed_count: 12,
          reindex_total_count: 24,
        },
        {
          rebuilding: false,
          reindex_status: "completed",
          reindexed_count: 24,
          reindex_total_count: 24,
        },
      ],
    });

    await page.goto("/semantic-search?q=outbox");

    // Index-rebuilding banner is visible with live progress, then clears on completion
    const banner = page.getByTestId("adr-index-rebuilding-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(/index is being rebuilt/i);
    await expect(page.getByTestId("adr-rebuild-progress-text")).toContainText(
      "12 / 24 approved ADRs re-embedded (50%)",
    );
    await expect(banner).not.toBeVisible({ timeout: 6000 });

    // Only Tenant A's approved ADR renders; quarantined & cross-tenant ADRs never appear
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "1 semantic match",
    );
    await expect(
      page.getByTestId(`adr-result-card-${MIXED_ADRS[0].id}`),
    ).toBeVisible();
    await expect(
      page.getByText("Quarantined Scanner Failure ADR Must Never Render"),
    ).not.toBeVisible();
    await expect(
      page.getByText("Cross-Tenant Beta ADR Must Never Appear"),
    ).not.toBeVisible();

    // Detail drawer inspection
    await page.getByTestId(`adr-result-card-${MIXED_ADRS[0].id}`).click();
    const drawer = page.getByTestId("adr-detail-drawer");
    await expect(drawer).toBeVisible();
    await expect(page.getByTestId("adr-drawer-title")).toContainText(
      "Transactional Outbox Pattern for Event Delivery",
    );
    await expect(page.getByTestId("adr-drawer-summary")).toContainText(
      "[REDACTED_COMPANY_NAME]",
    );
    await expect(page.getByTestId("adr-drawer-redaction-strip")).toContainText(
      "[REDACTED_COMPANY_NAME], [REDACTED_IP_ADDRESS]",
    );
    await page.getByTestId("adr-drawer-close-button").click();
    await expect(drawer).not.toBeVisible();
  });

  test("2. /adr-knowledge-base enforces approved-only tenant catalog, shows index-rebuilding banner, and opens detail drawer", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      tenantId: TENANT_A_ID,
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulAdrSearchApi(page, {
      tenantId: TENANT_A_ID,
      items: MIXED_ADRS,
      aiProcessingMode: "cloud_zdr",
      activeEmbeddingDimensions: 1536,
      activeEmbeddingModel: "text-embedding-3-small",
      reindexProgression: [
        {
          rebuilding: true,
          reindex_status: "running",
          reindexed_count: 6,
          reindex_total_count: 24,
        },
        {
          rebuilding: false,
          reindex_status: "completed",
          reindexed_count: 24,
          reindex_total_count: 24,
        },
      ],
    });

    await page.goto("/adr-knowledge-base");

    const banner = page.getByTestId("adr-index-rebuilding-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(/index is being rebuilt/i);
    await expect(banner).not.toBeVisible({ timeout: 6000 });

    await expect(page.getByTestId("adr-catalog-grid")).toBeVisible();
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "1 catalog match",
    );
    await expect(
      page.getByText("Quarantined Scanner Failure ADR Must Never Render"),
    ).not.toBeVisible();
    await expect(
      page.getByText("Cross-Tenant Beta ADR Must Never Appear"),
    ).not.toBeVisible();

    await page.getByTestId(`adr-result-card-${MIXED_ADRS[0].id}`).click();
    await expect(page.getByTestId("adr-detail-drawer")).toBeVisible();
    await expect(page.getByTestId("adr-drawer-summary")).toContainText(
      "[REDACTED_IP_ADDRESS]",
    );
  });
});
