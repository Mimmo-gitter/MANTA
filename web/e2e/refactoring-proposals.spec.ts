import { expect, test } from "@playwright/test";
import type {
  RefactoringAnalysisResponse,
  RefactoringSuggestionItem,
} from "../src/types/refactoring-proposals";
import type { ScipRepositoryStatusItem } from "../src/types/scip-index";
import {
  mockAuthenticatedSession,
  setupStatefulRefactoringProposalsApi,
  setupStatefulScipIndexApi,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_PAYMENTS_ID = "11111111-1111-1111-1111-111111111101";
const PROJECT_ORDERS_ID = "11111111-1111-1111-1111-111111111102";

const REPO_FRESH_ID = "33333333-3333-3333-3333-000000000001";
const REPO_STALE_ID = "33333333-3333-3333-3333-000000000002";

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

const SAMPLE_REPOS: ScipRepositoryStatusItem[] = [
  {
    repository_id: REPO_FRESH_ID,
    project_id: PROJECT_PAYMENTS_ID,
    full_name: "acme/core-payments-api",
    default_branch: "main",
    commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
    latest_commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
    freshness: "FRESH",
    symbols_count: 24180,
    indexer_version: "scip-python 0.4.2",
    indexed_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    graph_loaded_in_ram: true,
    scip_protobuf_storage_uri: "s3://manta-scip/tenants/acme/8f31c0d.scip",
  },
  {
    repository_id: REPO_STALE_ID,
    project_id: PROJECT_ORDERS_ID,
    full_name: "acme/order-orchestrator",
    default_branch: "main",
    commit_sha: "4a19e721b3c411223344556677889900ddeeff11",
    latest_commit_sha: "c92d01a8f40b91042c2233445566778899001122",
    freshness: "STALE",
    symbols_count: 16420,
    indexer_version: "scip-ts 0.3.14",
    indexed_at: new Date(Date.now() - 36 * 3600_000).toISOString(),
    graph_loaded_in_ram: true,
    scip_protobuf_storage_uri: "s3://manta-scip/tenants/acme/4a19e72.scip",
  },
];

const DIFF_RETRY_LOCK = [
  "diff --git a/src/services/payment.py b/src/services/payment.py",
  "--- a/src/services/payment.py",
  "+++ b/src/services/payment.py",
  "@@ -18,4 +18,5 @@ async def charge_invoice(invoice_id: str) -> dict:",
  "     ledger_entry = await fetch_invoice(invoice_id)",
  "-    return await gateway.charge(ledger_entry)",
  "+    async with acquire_idempotency_lock(invoice_id):",
  "+        return await gateway.charge(ledger_entry)",
  " ",
].join("\n");

const EXISTING_UNVERIFIED: RefactoringSuggestionItem = {
  id: "sugg-unverified-1",
  tenant_id: TENANT_ID,
  analysis_id: "analysis-1",
  project_id: PROJECT_PAYMENTS_ID,
  repository_id: REPO_FRESH_ID,
  pull_request_id: null,
  reviewed_by: null,
  status: "UNVERIFIED",
  proposed_diff: DIFF_RETRY_LOCK,
  generated_unit_tests:
    "async def test_charge_invoice_acquires_lock():\n    res = await charge_invoice('inv-1')\n    assert res['ok'] is True\n",
  tech_debt_score: 64.2,
  commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
  created_at: "2026-12-10T20:00:00Z",
};

const EXISTING_FAILED: RefactoringSuggestionItem = {
  id: "sugg-failed-2",
  tenant_id: TENANT_ID,
  analysis_id: "analysis-0",
  project_id: PROJECT_PAYMENTS_ID,
  repository_id: REPO_FRESH_ID,
  pull_request_id: null,
  reviewed_by: null,
  status: "VERIFICATION_FAILED",
  proposed_diff:
    "diff --git a/src/routes/webhook.py b/src/routes/webhook.py\n--- a/src/routes/webhook.py\n+++ b/src/routes/webhook.py\n@@ -4,2 +4,2 @@\n-verify_sig(raw)\n+verify_hmac_sha256(raw)\n",
  generated_unit_tests: "def test_verify_hmac():\n    assert verify_hmac_sha256(b'ok')\n",
  tech_debt_score: 51.0,
  commit_sha: "7a11b22c",
  created_at: "2026-12-10T18:00:00Z",
};

const NEW_ANALYZED_SUGGESTION: RefactoringSuggestionItem = {
  id: "sugg-analyzed-3",
  tenant_id: TENANT_ID,
  analysis_id: "analysis-fresh-new",
  project_id: PROJECT_PAYMENTS_ID,
  repository_id: REPO_FRESH_ID,
  pull_request_id: null,
  reviewed_by: null,
  status: "UNVERIFIED",
  proposed_diff:
    "diff --git a/src/lib/retry.py b/src/lib/retry.py\n--- a/src/lib/retry.py\n+++ b/src/lib/retry.py\n@@ -1,3 +1,4 @@\n def backoff(attempt: int) -> float:\n-    return attempt * 1.0\n+    # Bounded exponential backoff with cap\n+    return min(30.0, 2.0 ** attempt)\n",
  generated_unit_tests:
    "def test_backoff_is_bounded():\n    assert backoff(10) == 30.0\n",
  tech_debt_score: 38.4,
  commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
  created_at: "2026-12-10T21:30:00Z",
};

test.describe("AI Refactoring & Verification Proposals (TASK-407-2 / SCRUM-619)", () => {
  test("1. Lists proposals with UNVERIFIED & verdict badges, filters by verdict, inspects unified diff & unit tests with zero horizontal overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, { repositories: SAMPLE_REPOS });
    await setupStatefulRefactoringProposalsApi(page, {
      suggestions: [EXISTING_UNVERIFIED, EXISTING_FAILED],
    });

    await page.goto("/refactoring-verification");
    await page.getByTestId("scip-tab-proposals").click();
    await expect(page).toHaveURL(/view=proposals/);

    await expect(page.getByTestId("refactoring-proposals-panel")).toBeVisible();
    await expect(
      page.getByTestId(`proposal-card-verdict-${EXISTING_UNVERIFIED.id}`),
    ).toHaveText("UNVERIFIED");
    await expect(
      page.getByTestId(`proposal-card-verdict-${EXISTING_FAILED.id}`),
    ).toHaveText("VERIFICATION_FAILED");

    // Inspect default unified diff viewer
    await expect(page.getByTestId("proposal-diff-viewer")).toBeVisible();
    await expect(page.getByTestId("proposal-diff-file-0")).toContainText(
      "src/services/payment.py",
    );
    await expect(page.getByTestId("proposal-diff-file-0")).toContainText(
      "acquire_idempotency_lock",
    );

    // Switch to Generated Unit Tests viewer
    await page.getByTestId("proposal-tab-tests").click();
    await expect(page.getByTestId("proposal-tests-viewer")).toBeVisible();
    await expect(page.getByTestId("proposal-tests-viewer")).toContainText(
      "test_charge_invoice_acquires_lock",
    );

    // Filter by VERIFICATION_FAILED verdict chip
    await page
      .getByTestId("proposals-status-chip-VERIFICATION_FAILED")
      .click();
    await expect(
      page.getByTestId(`refactoring-proposal-card-${EXISTING_FAILED.id}`),
    ).toBeVisible();
    await expect(
      page.getByTestId(`refactoring-proposal-card-${EXISTING_UNVERIFIED.id}`),
    ).toHaveCount(0);

    // Zero horizontal overflow at 1280x800
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test("2. Triggers Analyze Refactoring on FRESH repo and selects new UNVERIFIED proposal", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, { repositories: SAMPLE_REPOS });

    const analysisResponse: RefactoringAnalysisResponse = {
      analysis_id: "analysis-fresh-new",
      project_id: PROJECT_PAYMENTS_ID,
      repository_id: REPO_FRESH_ID,
      commit_sha: SAMPLE_REPOS[0].commit_sha!,
      repository_head_sha: SAMPLE_REPOS[0].latest_commit_sha!,
      scip_index_metadata_sha: SAMPLE_REPOS[0].commit_sha!,
      scip_index_id: "scip-fresh-1",
      parity_verified: true,
      status: "completed",
      symbols_count: 24180,
      edges_count: 42100,
      graph_loaded_in_ram: true,
      tech_debt_score: 38.4,
      target_symbol: "backoff",
      callers_count: 4,
      callees_count: 0,
      ai_processing_mode: "cloud_zdr",
      chunks_processed: 1,
      rejected_files: [],
      suggestions: [NEW_ANALYZED_SUGGESTION],
      analyses: [],
      created_at: "2026-12-10T21:30:00Z",
    };

    const proposalsApi = await setupStatefulRefactoringProposalsApi(page, {
      suggestions: [EXISTING_UNVERIFIED],
      analysisByProject: {
        [PROJECT_PAYMENTS_ID]: analysisResponse,
      },
    });

    await page.goto(
      `/refactoring-verification?view=proposals&repo=${REPO_FRESH_ID}`,
    );

    await page.getByTestId("refactoring-target-symbol-input").fill("backoff");
    await page.getByTestId("refactoring-analyze-button").click();

    await expect(
      page.getByTestId("refactoring-analyze-success-banner"),
    ).toBeVisible();
    await expect(
      page.getByTestId("refactoring-analyze-success-banner"),
    ).toContainText("generated 1 proposal");

    await expect(
      page.getByTestId(`refactoring-proposal-card-${NEW_ANALYZED_SUGGESTION.id}`),
    ).toBeVisible();
    await expect(page.getByTestId("proposal-diff-viewer")).toContainText(
      "src/lib/retry.py",
    );
    await expect(page.getByTestId("proposal-inspector-verdict")).toHaveText(
      "UNVERIFIED",
    );

    expect(proposalsApi.getAnalyzeRequests()).toHaveLength(1);
    expect(proposalsApi.getAnalyzeRequests()[0]).toMatchObject({
      projectId: PROJECT_PAYMENTS_ID,
      body: {
        repository_id: REPO_FRESH_ID,
        target_symbol: "backoff",
      },
    });
  });

  test("3. Displays SHA-mismatch 409 SCIP_INDEX_STALE re-index feedback when analyzing a STALE repository", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, { repositories: SAMPLE_REPOS });
    await setupStatefulRefactoringProposalsApi(page, {
      suggestions: [],
      analysisByProject: {
        [PROJECT_ORDERS_ID]: () => ({
          status: 409,
          body: {
            detail: {
              code: "SCIP_INDEX_STALE",
              message:
                "SCIP index commit SHA does not match repository HEAD SHA; analysis aborted and high-priority re-indexing enqueued on arq:queue:high.",
              project_id: PROJECT_ORDERS_ID,
              repository_id: REPO_STALE_ID,
              repository_head_sha: "c92d01a8f40b91042c2233445566778899001122",
              scip_index_metadata_sha:
                "4a19e721b3c411223344556677889900ddeeff11",
              queue: "arq:queue:high",
              reindex_job_id: "scip-409-high-991",
              reindex_jobs: [
                {
                  job_id: "scip-409-high-991",
                  repository_id: REPO_STALE_ID,
                  commit_sha: "c92d01a8f40b91042c2233445566778899001122",
                  priority: "high",
                  queue: "arq:queue:high",
                },
              ],
              stale_repositories: [
                {
                  repository_id: REPO_STALE_ID,
                  full_name: "acme/order-orchestrator",
                  repository_head_sha:
                    "c92d01a8f40b91042c2233445566778899001122",
                  scip_index_metadata_sha:
                    "4a19e721b3c411223344556677889900ddeeff11",
                  freshness: "STALE",
                  reindex_job_id: "scip-409-high-991",
                  queue: "arq:queue:high",
                },
              ],
            },
          },
        }),
      },
    });

    await page.goto(
      `/refactoring-verification?view=proposals&repo=${REPO_STALE_ID}`,
    );

    await page.getByTestId("refactoring-analyze-button").click();

    const banner = page.getByTestId("refactoring-sha-mismatch-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("HTTP 409");
    await expect(banner).toContainText("scip-409-high-991");
    await expect(banner).toContainText("arq:queue:high");
    await expect(banner).toContainText("4a19e72");
    await expect(banner).toContainText("c92d01a");
    await expect(page.getByTestId("refactoring-sha-retry-btn")).toBeVisible();
    await expect(page.getByTestId("scip-queued-job-banner")).toBeVisible();
  });

  test("4. Triggers verification endpoint and updates canonical verdict badge, and handles 404 pending endpoint gracefully", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulScipIndexApi(page, { repositories: SAMPLE_REPOS });

    let mode: "pending" | "pass" = "pending";
    const api = await setupStatefulRefactoringProposalsApi(page, {
      suggestions: [EXISTING_UNVERIFIED],
      verifyHandler: (suggestionId) => {
        if (mode === "pending") {
          return { status: 404, body: { detail: "Not Found" } };
        }
        return {
          status: 200,
          body: {
            run_id: "run-7712",
            suggestion_id: suggestionId,
            verdict: "VERIFIED_AGAINST_DEFINED_CHECKS",
          },
        };
      },
    });

    await page.goto(
      `/refactoring-verification?view=proposals&repo=${REPO_FRESH_ID}`,
    );

    await expect(page.getByTestId("proposal-inspector-verdict")).toHaveText(
      "UNVERIFIED",
    );

    // 4A. When verification endpoint returns 404 (pre-SCRUM-637 rollout), show clean informational feedback
    await page.getByTestId("refactoring-trigger-verify-btn").click();
    await expect(page.getByTestId("refactoring-verify-feedback")).toContainText(
      "SCRUM-637",
    );

    // 4B. When verification endpoint succeeds, update canonical verdict badge
    mode = "pass";
    await page.getByTestId("refactoring-trigger-verify-btn").click();
    await expect(page.getByTestId("proposal-inspector-verdict")).toHaveText(
      "VERIFIED_AGAINST_DEFINED_CHECKS",
    );
    await expect(page.getByTestId("refactoring-verify-feedback")).toContainText(
      "run-7712",
    );
    expect(api.getVerifyRequests()).toEqual([
      EXISTING_UNVERIFIED.id,
      EXISTING_UNVERIFIED.id,
    ]);
  });
});
