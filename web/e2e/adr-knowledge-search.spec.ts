import fs from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import type { ADRSearchResultItem } from "../src/types/adr-search";
import {
  mockAuthenticatedSession,
  setupStatefulAdrSearchApi,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_PAYMENTS_ID = "11111111-1111-1111-1111-111111111101";
const PROJECT_ORDERS_ID = "11111111-1111-1111-1111-111111111102";

const SAMPLE_PROJECTS = [
  {
    id: PROJECT_PAYMENTS_ID,
    name: "Core Payments Platform",
    slug: "core-payments-platform",
    tenant_id: TENANT_ID,
  },
  {
    id: PROJECT_ORDERS_ID,
    name: "Order Orchestrator",
    slug: "order-orchestrator",
    tenant_id: TENANT_ID,
  },
];

const SAMPLE_ADRS: ADRSearchResultItem[] = [
  {
    id: "014a9b10-aaaa-4444-8888-000000000014",
    tenant_id: TENANT_ID,
    project_id: PROJECT_PAYMENTS_ID,
    title: "Transactional Outbox Pattern for At-Least-Once Kafka Event Delivery",
    decision_summary:
      "Persist domain events in a PostgreSQL outbox_events table within the same ACID transaction before Debezium relays messages to [REDACTED_COMPANY_NAME] clusters at [REDACTED_IP_ADDRESS]:9092.\n\nGuarantees at-least-once event delivery without distributed 2PC locks.",
    architecture_pattern: "Event-Driven",
    visibility: "TENANT_PRIVATE",
    status: "approved",
    sanitization_verified: true,
    similarity: 0.94,
    redaction_count: 2,
    source_commit_sha: "8f31c0d4e2a90011223344556677889900aabbcc",
    approved_by: "22222222-2222-2222-2222-222222222201",
    approved_at: "2026-11-28T14:22:00Z",
    created_at: "2026-11-27T09:00:00Z",
    updated_at: "2026-11-28T14:22:00Z",
  },
  {
    id: "009b2c20-bbbb-4444-8888-000000000009",
    tenant_id: TENANT_ID,
    project_id: PROJECT_ORDERS_ID,
    title: "Idempotent Consumer Deduplication Store Using Redis & Postgres",
    decision_summary:
      "Enforce consumer-side idempotency keys with 72h Redis TTL backed by unique constraints on processed_event_id to eliminate duplicate delivery charges.",
    architecture_pattern: "Distributed Systems",
    visibility: "GLOBAL",
    status: "approved",
    sanitization_verified: true,
    similarity: 0.87,
    redaction_count: 1,
    source_commit_sha: "4a19e721b3c40011223344556677889900ddeeff",
    approved_by: "22222222-2222-2222-2222-222222222202",
    approved_at: "2026-11-19T11:15:00Z",
    created_at: "2026-11-18T08:00:00Z",
    updated_at: "2026-11-19T11:15:00Z",
  },
  {
    id: "003c3d30-cccc-4444-8888-000000000003",
    tenant_id: TENANT_ID,
    project_id: PROJECT_PAYMENTS_ID,
    title: "Dead-Letter Queue Replay Policy & Exponential Backoff Boundaries",
    decision_summary:
      "Route poison delivery messages after 5 exponential retries into per-tenant DLQ streams with operator replay SLA monitoring.",
    architecture_pattern: "Messaging & Async",
    visibility: "TENANT_PRIVATE",
    status: "approved",
    sanitization_verified: true,
    similarity: 0.72,
    redaction_count: 0,
    source_commit_sha: "d120b9c8e7f60011223344556677889900112233",
    approved_by: "22222222-2222-2222-2222-222222222201",
    approved_at: "2026-10-30T16:40:00Z",
    created_at: "2026-10-29T10:00:00Z",
    updated_at: "2026-10-30T16:40:00Z",
  },
  {
    id: "999d9e90-dddd-4444-8888-000000000999",
    tenant_id: TENANT_ID,
    project_id: PROJECT_PAYMENTS_ID,
    title: "Unapproved Draft ADR Should Never Render",
    decision_summary: "Unverified draft event delivery record.",
    architecture_pattern: "Event-Driven",
    visibility: "TENANT_PRIVATE",
    status: "pending_review",
    sanitization_verified: false,
    similarity: 0.99,
    redaction_count: 0,
    source_commit_sha: null,
    approved_by: null,
    approved_at: null,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
  },
];

async function captureVerificationPng(page: Page, filename: string) {
  const dir = process.env.VERIFY_SCREENSHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename) });
}

test.describe("ADR Knowledge Base & Semantic Search (TASK-319-2 / SCRUM-580)", () => {
  test("1. Searches 'guaranteed event delivery' -> renders ranked approved ADR cards & opens full anonymized detail drawer", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    const api = await setupStatefulAdrSearchApi(page, {
      items: SAMPLE_ADRS,
      aiProcessingMode: "local_only",
      activeEmbeddingDimensions: 384,
      activeEmbeddingModel: "bge-small-en-v1.5",
    });

    await page.goto("/semantic-search");

    await expect(
      page.getByRole("heading", { level: 1, name: "Semantic Search" }),
    ).toBeVisible();
    await expect(page.getByTestId("semantic-search-view")).toBeVisible();
    await expect(page.getByText(/Coming soon/i)).not.toBeVisible();
    await expect(page.getByTestId("adr-search-mode-pill")).toContainText(
      "local_only · 384d · bge-small-en-v1.5",
    );

    const searchInput = page.getByTestId("adr-search-input");
    await searchInput.fill("guaranteed event delivery");
    await page.getByTestId("adr-search-submit").click();

    await expect(page).toHaveURL(/q=guaranteed\+event\+delivery/);
    await expect(page.getByTestId("adr-results-list")).toBeVisible();
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "3 semantic matches",
    );

    // Unapproved/unverified records must never render
    await expect(
      page.getByText("Unapproved Draft ADR Should Never Render"),
    ).not.toBeVisible();

    const firstCard = page.getByTestId(`adr-result-card-${SAMPLE_ADRS[0].id}`);
    await expect(firstCard).toBeVisible();
    await expect(
      page.getByTestId(`adr-similarity-badge-${SAMPLE_ADRS[0].id}`),
    ).toContainText("94% match");
    await captureVerificationPng(page, "verify_319_semantic_search_ranked.png");

    // Open full anonymized detail drawer
    await firstCard.click();
    const drawer = page.getByTestId("adr-detail-drawer");
    await expect(drawer).toBeVisible();
    await expect(page.getByTestId("adr-drawer-title")).toContainText(
      "Transactional Outbox Pattern",
    );
    await expect(page.getByTestId("adr-drawer-summary")).toContainText(
      "[REDACTED_COMPANY_NAME]",
    );
    await expect(page.getByTestId("adr-drawer-redaction-strip")).toContainText(
      "[REDACTED_COMPANY_NAME], [REDACTED_IP_ADDRESS]",
    );
    // SOLUTION_ARCHITECT sees Governance Diff link
    await expect(page.getByTestId("adr-drawer-governance-link")).toBeVisible();
    await captureVerificationPng(page, "verify_319_adr_detail_drawer.png");

    // Dismiss drawer via button
    await page.getByTestId("adr-drawer-close-button").click();
    await expect(drawer).not.toBeVisible();

    // Reopen & dismiss via Escape key
    await firstCard.click();
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeVisible();

    const lastReq = api.getRequests().at(-1);
    expect(lastReq?.q).toBe("guaranteed event delivery");

    // Desktop zero horizontal overflow
    const hasOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(hasOverflow).toBe(false);
  });

  test("2. Renders live 'Index is being rebuilt' banner during mode migration and polls through completion", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulAdrSearchApi(page, {
      items: SAMPLE_ADRS,
      aiProcessingMode: "local_only",
      activeEmbeddingDimensions: 384,
      activeEmbeddingModel: "bge-small-en-v1.5",
      reindexProgression: [
        {
          rebuilding: true,
          reindex_status: "running",
          reindexed_count: 18,
          reindex_total_count: 32,
        },
        {
          rebuilding: false,
          reindex_status: "completed",
          reindexed_count: 32,
          reindex_total_count: 32,
        },
      ],
    });

    await page.goto("/semantic-search?q=guaranteed+event+delivery");

    const banner = page.getByTestId("adr-index-rebuilding-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute("data-reindex-status", "running");
    await expect(page.getByTestId("adr-rebuild-progress-text")).toContainText(
      "18 / 32 approved ADRs re-embedded (56%)",
    );
    await expect(page.getByTestId("adr-search-mode-pill")).toContainText(
      "reindexing · 18/32 ADRs · 384d",
    );
    await captureVerificationPng(page, "verify_319_index_rebuilding.png");

    // Auto-polling clears rebuilding banner once completed
    await expect(banner).not.toBeVisible({ timeout: 6000 });
    await expect(page.getByTestId("adr-search-mode-pill")).toContainText(
      "local_only · 384d · bge-small-en-v1.5",
    );
  });

  test("3. Filters by pattern, visibility & min_similarity, recovers from empty results, and recovers from HTTP 503", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    const api = await setupStatefulAdrSearchApi(page, {
      items: SAMPLE_ADRS,
    });

    await page.goto("/semantic-search?q=guaranteed+event+delivery");
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "3 semantic matches",
    );

    // Filter via similarity dropdown -> exclude 72% card
    await page.getByTestId("adr-filter-similarity-select").selectOption("0.8");
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "2 semantic matches",
    );

    // Query with 0 semantic hits at high threshold -> shows Empty State recovery
    await page.getByTestId("adr-search-input").fill("quantum blockchain consensus");
    await page.getByTestId("adr-search-submit").click();
    await expect(page.getByTestId("adr-search-empty-state")).toBeVisible();
    await captureVerificationPng(page, "verify_319_empty_state.png");

    // Clicking "Lower threshold to 0%" recovers ranked results immediately
    await page.getByTestId("adr-empty-lower-threshold").click();
    await expect(page.getByTestId("adr-results-list")).toBeVisible();
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "3 semantic matches",
    );

    // Raise threshold back to 80% -> Empty State returns -> recover via suggested concept chip
    await page.getByTestId("adr-filter-similarity-select").selectOption("0.8");
    await expect(page.getByTestId("adr-search-empty-state")).toBeVisible();
    await page.getByTestId("adr-suggested-query-0").click();
    await expect(page.getByTestId("adr-results-list")).toBeVisible();
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "2 semantic matches",
    );
    await page.getByTestId("adr-filter-similarity-select").selectOption("0");
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "3 semantic matches",
    );

    // Simulate HTTP 503 embedding failure -> alert renders and never masks with stale items
    api.setFail503(true);
    await page.getByTestId("adr-search-submit").click();
    // Since query text didn't change, refetch manually via filter change to trigger fresh 503 fetch
    await page.getByTestId("adr-filter-visibility-select").selectOption("GLOBAL");

    const err503 = page.getByTestId("adr-search-error-503");
    await expect(err503).toBeVisible();
    await expect(page.getByTestId("adr-search-mode-pill")).toContainText(
      "embedder unreachable · HTTP 503",
    );
    await expect(page.getByTestId("adr-results-list")).not.toBeVisible();
    // DEVELOPER should NOT see Check AI Mode Settings link
    await expect(page.getByTestId("adr-503-settings-link")).not.toBeVisible();
    await captureVerificationPng(page, "verify_319_embedder_503.png");

    // Recover via Retry Query
    api.setFail503(false);
    await page.getByTestId("adr-503-retry-button").click();
    await expect(page.getByTestId("adr-results-list")).toBeVisible();
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "1 semantic match",
    );
  });

  test("4. Renders /adr-knowledge-base catalog grid, KPI strip, pattern chips, and RBAC drawer behavior", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulAdrSearchApi(page, {
      items: SAMPLE_ADRS,
      aiProcessingMode: "cloud_zdr",
      activeEmbeddingDimensions: 1536,
      activeEmbeddingModel: "text-embedding-3-small",
    });

    await page.goto("/adr-knowledge-base");

    await expect(
      page.getByRole("heading", { level: 1, name: "ADR Knowledge Base" }),
    ).toBeVisible();
    await expect(page.getByTestId("adr-knowledge-base-view")).toBeVisible();
    await expect(page.getByTestId("adr-catalog-kpi-strip")).toBeVisible();
    await expect(page.getByTestId("adr-catalog-kpi-strip")).toContainText(
      "text-embedding-3-small",
    );
    await expect(page.getByTestId("adr-catalog-grid")).toBeVisible();
    await captureVerificationPng(page, "verify_319_adr_catalog.png");

    // Pattern chip filtering
    await page.getByTestId("adr-pattern-chip-Event-Driven").click();
    await expect(page.getByTestId("adr-search-count")).toContainText(
      "1 catalog match",
    );

    // Open drawer as DEVELOPER -> Governance Diff link must stay hidden
    await page.getByTestId(`adr-result-card-${SAMPLE_ADRS[0].id}`).click();
    await expect(page.getByTestId("adr-detail-drawer")).toBeVisible();
    await expect(
      page.getByTestId("adr-drawer-governance-link"),
    ).not.toBeVisible();
  });
});
