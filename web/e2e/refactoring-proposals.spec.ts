import { expect, test } from "@playwright/test";
import type {
  RefactoringAnalysisResponse,
  RefactoringSuggestionItem,
} from "../src/types/refactoring-proposals";
import type { ScipRepositoryStatusItem } from "../src/types/scip-index";
import {
  fulfillCorsJson,
  mockAuthenticatedSession,
  setupStatefulScipIndexApi,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "11111111-1111-1111-1111-111111111101";
const REPO_ID = "33333333-3333-3333-3333-000000000001";
const INDEXED_SHA = "8f31c0d4e2a911223344556677889900aabbccdd";
const HEAD_SHA = "c92d01a8f40b91042c2233445566778899001122";

const SAMPLE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: "Core Payments",
    slug: "core-payments",
    tenant_id: TENANT_ID,
  },
];

const FRESH_REPO: ScipRepositoryStatusItem = {
  repository_id: REPO_ID,
  project_id: PROJECT_ID,
  full_name: "acme/core-payments-api",
  default_branch: "main",
  commit_sha: INDEXED_SHA,
  latest_commit_sha: INDEXED_SHA,
  freshness: "FRESH",
  symbols_count: 1420,
  indexer_version: "scip-python 0.4.2",
  indexed_at: new Date().toISOString(),
  graph_loaded_in_ram: true,
  scip_protobuf_storage_uri: "s3://manta-scip/tenants/acme/8f31c0d.scip",
};

function buildProposal(id: string): RefactoringSuggestionItem {
  return {
    id,
    project_id: PROJECT_ID,
    repository_id: REPO_ID,
    target_file: "billing/tax.py",
    target_symbol: "calculate_tax",
    rationale:
      "Simplify rate cap while preserving SCIP caller InvoiceService.finalize_total.",
    proposed_diff:
      "--- a/billing/tax.py\n" +
      "+++ b/billing/tax.py\n" +
      "@@ -4,4 +4,3 @@ def calculate_tax(amount: float, rate: float) -> float:\n" +
      "-    if rate > 0.5:\n" +
      "-        return round(amount * 0.5, 2)\n" +
      "+    return round(amount * min(rate, 0.5), 2)\n",
    generated_unit_tests:
      "def test_calculate_tax_caps_rate() -> None:\n    assert min(0.8, 0.5) == 0.5\n",
    status: "UNVERIFIED",
    commit_sha: INDEXED_SHA,
    created_at: new Date().toISOString(),
  };
}

test.describe("TASK-407-3: AI Refactoring Proposals E2E (SCRUM-620 / US-54)", () => {
  test("1. Triggers AI refactoring analysis, renders UNVERIFIED proposal, unified diff, and generated unit tests", async ({
    page,
  }) => {
    test.slow();
    const persistedSuggestions: RefactoringSuggestionItem[] = [];

    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: [FRESH_REPO],
    });

    await page.route(
      `**/api/v1/refactoring/projects/${PROJECT_ID}/suggestions**`,
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          await fulfillCorsJson(route, 204);
          return;
        }
        await fulfillCorsJson(route, 200, {
          project_id: PROJECT_ID,
          suggestions: persistedSuggestions,
          total: persistedSuggestions.length,
        });
      },
    );

    await page.route(
      `**/api/v1/refactoring/projects/${PROJECT_ID}/analyze`,
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          await fulfillCorsJson(route, 204);
          return;
        }
        const suggestion = buildProposal("sug-unverified-001");
        persistedSuggestions.push(suggestion);
        const response: RefactoringAnalysisResponse = {
          analysis_id: "ana-001",
          project_id: PROJECT_ID,
          repository_id: REPO_ID,
          commit_sha: INDEXED_SHA,
          status: "completed",
          tech_debt_score: 42.5,
          ai_processing_mode: "local_only",
          chunks_processed: 1,
          rejected_files: [],
          suggestions: [suggestion],
        };
        await fulfillCorsJson(route, 200, response);
      },
    );

    await page.goto("/refactoring-verification", {
      waitUntil: "domcontentloaded",
    });

    await page.getByRole("tab", { name: "AI Refactoring" }).click();
    await expect(page.getByTestId("refactoring-proposals-panel")).toBeVisible();
    await page
      .getByTestId("refactoring-target-symbol-input")
      .fill("calculate_tax");
    await page.getByTestId("refactoring-analyze-button").click();

    await expect(
      page.getByTestId("refactoring-analyze-success-banner"),
    ).toBeVisible();

    const card = page.getByTestId("refactoring-proposal-card-sug-unverified-001");
    await expect(card).toBeVisible();
    await expect(card).toContainText("UNVERIFIED");
    await expect(card).toContainText("billing/tax.py");

    await expect(page.getByTestId("proposal-diff-viewer")).toBeVisible();
    await expect(page.getByTestId("proposal-diff-viewer")).toContainText(
      "calculate_tax",
    );

    await page.getByTestId("proposal-tab-tests").click();
    await expect(page.getByTestId("proposal-tests-viewer")).toBeVisible();
    await expect(page.getByTestId("proposal-tests-viewer")).toContainText(
      "test_calculate_tax_caps_rate",
    );
  });

  test("2. Handles HTTP 409 SHA mismatch by showing high-priority re-index banner and succeeds on retry", async ({
    page,
  }) => {
    let analyzeAttempt = 0;
    const persistedSuggestions: RefactoringSuggestionItem[] = [];

    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, {
      repositories: [FRESH_REPO],
    });

    await page.route(
      `**/api/v1/refactoring/projects/${PROJECT_ID}/suggestions**`,
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          await fulfillCorsJson(route, 204);
          return;
        }
        await fulfillCorsJson(route, 200, {
          project_id: PROJECT_ID,
          suggestions: persistedSuggestions,
          total: persistedSuggestions.length,
        });
      },
    );

    await page.route(
      `**/api/v1/refactoring/projects/${PROJECT_ID}/analyze`,
      async (route) => {
        if (route.request().method() === "OPTIONS") {
          await fulfillCorsJson(route, 204);
          return;
        }
        analyzeAttempt += 1;
        if (analyzeAttempt === 1) {
          await fulfillCorsJson(route, 409, {
            detail: {
              code: "SCIP_INDEX_STALE",
              message:
                "SCIP index is stale for HEAD commit; high-priority re-index enqueued.",
              project_id: PROJECT_ID,
              repository_id: REPO_ID,
              repository_head_sha: HEAD_SHA,
              scip_index_metadata_sha: INDEXED_SHA,
              queue: "arq:queue:high",
              reindex_job_id: "scip-high-job-901",
              reindex_jobs: [
                {
                  job_id: "scip-high-job-901",
                  repository_id: REPO_ID,
                  commit_sha: HEAD_SHA,
                  priority: "high",
                  queue: "arq:queue:high",
                },
              ],
              stale_repositories: [
                {
                  repository_id: REPO_ID,
                  full_name: "acme/core-payments-api",
                  repository_head_sha: HEAD_SHA,
                  scip_index_metadata_sha: INDEXED_SHA,
                  freshness: "STALE",
                  reindex_job_id: "scip-high-job-901",
                  queue: "arq:queue:high",
                },
              ],
            },
          });
          return;
        }
        const suggestion = buildProposal("sug-retry-002");
        persistedSuggestions.push(suggestion);
        await fulfillCorsJson(route, 200, {
          analysis_id: "ana-002",
          project_id: PROJECT_ID,
          repository_id: REPO_ID,
          commit_sha: HEAD_SHA,
          status: "completed",
          tech_debt_score: 38.0,
          ai_processing_mode: "local_only",
          chunks_processed: 1,
          rejected_files: [],
          suggestions: [suggestion],
        });
      },
    );

    await page.goto("/refactoring-verification", {
      waitUntil: "domcontentloaded",
    });

    await page.getByRole("tab", { name: "AI Refactoring" }).click();
    await expect(page.getByTestId("refactoring-proposals-panel")).toBeVisible();
    await page
      .getByTestId("refactoring-target-symbol-input")
      .fill("calculate_tax");
    await page.getByTestId("refactoring-analyze-button").click();

    const banner = page.getByTestId("refactoring-sha-mismatch-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("scip-high-job-901");

    await page.getByTestId("refactoring-sha-retry-btn").click();
    await expect(
      page.getByTestId("refactoring-analyze-success-banner"),
    ).toBeVisible();
    await expect(
      page.getByTestId("refactoring-proposal-card-sug-retry-002"),
    ).toContainText("UNVERIFIED");
  });
});
