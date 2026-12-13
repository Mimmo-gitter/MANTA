import { expect, test } from "@playwright/test";
import type { VerificationRunDetailResponse } from "../src/types/verification";
import {
  mockAuthenticatedSession,
  setupStatefulVerificationApi,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_PAYMENTS_ID = "11111111-1111-1111-1111-111111111101";
const REPO_ID = "33333333-3333-3333-3333-000000000001";

const SAMPLE_PROJECTS = [
  {
    id: PROJECT_PAYMENTS_ID,
    name: "Core Payments",
    slug: "core-payments",
    tenant_id: TENANT_ID,
  },
];

const RUN_VERIFIED: VerificationRunDetailResponse = {
  id: "run-verified-1111",
  tenant_id: TENANT_ID,
  repository_id: REPO_ID,
  project_id: PROJECT_PAYMENTS_ID,
  suggestion_id: "sugg-1",
  kind: "full_pipeline",
  run_index: 2,
  status: "VERIFIED_AGAINST_DEFINED_CHECKS",
  verdict: "VERIFIED_AGAINST_DEFINED_CHECKS",
  commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
  duration_ms: 9_420,
  sandbox_runtime: "runsc",
  sandbox_image_digest:
    "ghcr.io/mimmo-gitter/manta-sandbox-python@sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  exit_code: 0,
  failure_code: null,
  completed_at: "2026-12-12T15:30:00Z",
  created_at: "2026-12-12T15:29:50Z",
  failure_details: null,
  evidence_report: {
    schema_version: "1.0",
    run_id: "run-verified-1111",
    tenant_id: TENANT_ID,
    repository_id: REPO_ID,
    project_id: PROJECT_PAYMENTS_ID,
    pull_request_id: null,
    suggestion_id: "sugg-1",
    commit_sha: "8f31c0d4e2a911223344556677889900aabbccdd",
    verdict: "VERIFIED_AGAINST_DEFINED_CHECKS",
    failed_stage: null,
    failure_code: null,
    summary:
      "All Stage-0 static gates, Tiers 1-3 tests, and mutation checks passed.",
    stage0: {
      status: "PASSED",
      passed: true,
      duration_ms: 820,
      failure_code: null,
      gates: {
        ruff_sast: "PASSED",
        mypy_types: "PASSED",
        offline_cve: "PASSED",
      },
      finding_counts: {
        ruff_sast: 0,
        mypy_types: 0,
        offline_cve: 0,
      },
    },
    tiers: {
      tier_1: {
        tier: "tier_1",
        status: "PASSED",
        selected_tests: ["tests/unit/test_payment.py::test_idempotency"],
        executed: 14,
        passed: 14,
        failed: 0,
        skipped: 0,
        flaky_quarantined: [],
        duration_ms: 1_120,
      },
      tier_2: {
        tier: "tier_2",
        status: "PASSED",
        selected_tests: ["tests/integration/test_gateway_flow.py"],
        executed: 8,
        passed: 8,
        failed: 0,
        skipped: 0,
        flaky_quarantined: [],
        duration_ms: 2_310,
      },
      tier_3: {
        tier: "tier_3",
        status: "PASSED",
        selected_tests: ["tests/regression/test_checkout_contract.py"],
        executed: 12,
        passed: 11,
        failed: 0,
        skipped: 1,
        flaky_quarantined: ["tests/regression/test_legacy_webhook_retry.py"],
        duration_ms: 2_690,
      },
    },
    tier_4_mutation: {
      status: "PASSED",
      passed: true,
      mutation_score: 0.917,
      baseline_mutation_score: 0.85,
      total_mutants: 24,
      killed_mutants: 22,
      survived_mutants: 2,
      timed_out_mutants: 0,
      duration_ms: 2_480,
      surviving_mutants: [
        {
          mutant_id: "mut-payment-7",
          file_path: "src/services/payment.py",
          line: 84,
          operator: "const_num",
          original_code: "timeout=30",
          mutated_code: "timeout=31",
          covering_tests: ["tests/unit/test_payment.py::test_idempotency"],
          uncovered: false,
        },
      ],
    },
    total_duration_ms: 9_420,
    generated_at: "2026-12-12T15:30:00Z",
  },
  results: [
    {
      id: "res-v-1",
      test_name: "__stage0_ruff_sast__",
      status: "PASSED",
      duration_ms: 290,
      failure_message: null,
      created_at: "2026-12-12T15:30:00Z",
    },
    {
      id: "res-v-2",
      test_name: "__tier_4_mutation__",
      status: "PASSED",
      duration_ms: 2480,
      failure_message: null,
      created_at: "2026-12-12T15:30:00Z",
    },
  ],
};

const RUN_FAILED: VerificationRunDetailResponse = {
  id: "run-failed-2222",
  tenant_id: TENANT_ID,
  repository_id: REPO_ID,
  project_id: PROJECT_PAYMENTS_ID,
  suggestion_id: "sugg-2",
  kind: "full_pipeline",
  run_index: 1,
  status: "VERIFICATION_FAILED",
  verdict: "VERIFICATION_FAILED",
  commit_sha: "4a19e721b3c411223344556677889900ddeeff11",
  duration_ms: 121_400,
  sandbox_runtime: "runsc",
  sandbox_image_digest:
    "ghcr.io/mimmo-gitter/manta-sandbox-python@sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  exit_code: 124,
  failure_code: "SANDBOX_TIMEOUT",
  completed_at: "2026-12-12T14:15:00Z",
  created_at: "2026-12-12T14:13:00Z",
  failure_details: {
    stderr_tail: "TimeoutError: Tier 2 integration test exceeded 120.0s confinement limit",
    surviving_mutants: [
      {
        mutant_id: "mut-timeout-3",
        file_path: "src/workers/relay.py",
        line: 53,
        operator: "comp_op",
        original_code: "retries < 3",
        mutated_code: "retries <= 3",
        covering_tests: [],
        uncovered: true,
      },
    ],
  },
  evidence_report: {
    schema_version: "1.0",
    run_id: "run-failed-2222",
    tenant_id: TENANT_ID,
    repository_id: REPO_ID,
    project_id: PROJECT_PAYMENTS_ID,
    pull_request_id: null,
    suggestion_id: "sugg-2",
    commit_sha: "4a19e721b3c411223344556677889900ddeeff11",
    verdict: "VERIFICATION_FAILED",
    failed_stage: "tier_2",
    failure_code: "SANDBOX_TIMEOUT",
    summary: "Tiered sandbox test suite failed at tier_2 (SANDBOX_TIMEOUT).",
    stage0: {
      status: "PASSED",
      passed: true,
      duration_ms: 910,
      failure_code: null,
      gates: {
        ruff_sast: "PASSED",
        mypy_types: "PASSED",
        offline_cve: "PASSED",
      },
      finding_counts: {
        ruff_sast: 0,
        mypy_types: 0,
        offline_cve: 0,
      },
    },
    tiers: {
      tier_1: {
        tier: "tier_1",
        status: "PASSED",
        selected_tests: ["tests/unit/test_relay.py"],
        executed: 5,
        passed: 5,
        failed: 0,
        skipped: 0,
        flaky_quarantined: [],
        duration_ms: 490,
      },
      tier_2: {
        tier: "tier_2",
        status: "FAILED",
        selected_tests: ["tests/integration/test_deadlock.py"],
        executed: 2,
        passed: 1,
        failed: 1,
        skipped: 0,
        flaky_quarantined: [],
        duration_ms: 120_000,
      },
      tier_3: {
        tier: "tier_3",
        status: "SKIPPED",
        selected_tests: [],
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        flaky_quarantined: [],
        duration_ms: 0,
      },
    },
    tier_4_mutation: {
      status: "SKIPPED",
      passed: false,
      mutation_score: 0.0,
      baseline_mutation_score: 0.85,
      total_mutants: 0,
      killed_mutants: 0,
      survived_mutants: 0,
      timed_out_mutants: 0,
      duration_ms: 0,
    },
    total_duration_ms: 121_400,
    generated_at: "2026-12-12T14:15:00Z",
  },
  results: [
    {
      id: "res-f-1",
      test_name: "__tier_2__",
      status: "FAILED",
      duration_ms: 120_000,
      failure_message: "SANDBOX_TIMEOUT after 120s in test_deadlock.py",
      created_at: "2026-12-12T14:15:00Z",
    },
  ],
};

test.describe("Verification Evidence Matrix (/verification & /verification/[runId])", () => {
  test("1. QA Engineer browses /verification runs, filters by verdict, and inspects passing Evidence Matrix with mutation gauge & surviving mutants", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["QA_ENGINEER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulVerificationApi(page, {
      canView: true,
      runs: [RUN_VERIFIED, RUN_FAILED],
    });

    await page.goto("/verification");

    await expect(page.getByTestId("verification-runs-workspace")).toBeVisible();
    await expect(page.getByTestId("verification-kpi-total")).toHaveText("2");
    await expect(page.getByTestId("verification-kpi-verified")).toHaveText("1");
    await expect(page.getByTestId("verification-kpi-failed")).toHaveText("1");

    await expect(
      page.getByTestId(`verification-row-verdict-${RUN_VERIFIED.id}`),
    ).toHaveText("VERIFIED_AGAINST_DEFINED_CHECKS");
    await expect(
      page.getByTestId(`verification-row-verdict-${RUN_FAILED.id}`),
    ).toHaveText("VERIFICATION_FAILED");

    // Filter by VERIFIED verdict
    await page.getByTestId("verification-verdict-verified").click();
    await expect(
      page.getByTestId(`verification-run-row-${RUN_VERIFIED.id}`),
    ).toBeVisible();
    await expect(
      page.getByTestId(`verification-run-row-${RUN_FAILED.id}`),
    ).toHaveCount(0);

    // Zero horizontal overflow at 1280x800
    const overflowList = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflowList).toBeLessThanOrEqual(0);

    // Open Evidence Matrix for passing run
    await page.getByTestId(`verification-open-matrix-${RUN_VERIFIED.id}`).click();
    await expect(page).toHaveURL(`/verification/${RUN_VERIFIED.id}`);

    await expect(page.getByTestId("matrix-header-verdict")).toHaveText(
      "VERIFIED_AGAINST_DEFINED_CHECKS",
    );
    await expect(page.getByTestId("matrix-kpi-commit")).toContainText("8f31c0d4");
    await expect(page.getByTestId("stage0-status-ruff_sast")).toHaveText("PASSED");
    await expect(page.getByTestId("stage0-status-mypy_types")).toHaveText("PASSED");
    await expect(page.getByTestId("stage0-status-offline_cve")).toHaveText("PASSED");
    await expect(page.getByTestId("tier-status-tier_1")).toHaveText("PASSED");
    await expect(page.getByTestId("tier-quarantined-tier_3")).toContainText(
      "test_legacy_webhook_retry.py",
    );

    // Tier-4 Mutation Gauge vs baseline & Surviving Mutants table
    await expect(page.getByTestId("mutation-score-gauge")).toContainText("91.7%");
    await expect(page.getByTestId("mutation-delta-pill")).toContainText(
      "+6.7% vs baseline",
    );
    await expect(
      page.getByTestId("surviving-mutant-row-mut-payment-7"),
    ).toContainText("src/services/payment.py:84");
  });

  test("2. Displays failing stage diagnostics, stderr tail, and skipped tiers on VERIFICATION_FAILED run", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["SOLUTION_ARCHITECT"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulVerificationApi(page, {
      canView: true,
      runs: [RUN_FAILED],
    });

    await page.goto(`/verification/${RUN_FAILED.id}`);

    await expect(page.getByTestId("matrix-header-verdict")).toHaveText(
      "VERIFICATION_FAILED",
    );
    const diagnostics = page.getByTestId("verification-failure-diagnostics");
    await expect(diagnostics).toBeVisible();
    await expect(page.getByTestId("diagnostics-failed-stage")).toContainText(
      "tier_2",
    );
    await expect(page.getByTestId("diagnostics-failure-code")).toContainText(
      "SANDBOX_TIMEOUT",
    );
    await expect(diagnostics).toContainText("exceeded 120.0s confinement limit");
    await expect(page.getByTestId("tier-status-tier_2")).toHaveText("FAILED");
    await expect(page.getByTestId("tier-status-tier_3")).toHaveText("SKIPPED");
    await expect(
      page.getByTestId("surviving-mutant-row-mut-timeout-3"),
    ).toContainText("UNCOVERED");
  });

  test("3. Enforces RBAC guard for unauthorized role at portal guard and backend 403 defense-in-depth", async ({
    page,
  }) => {
    await mockAuthenticatedSession(page, {
      roles: ["DELIVERY_DIRECTOR"],
      projects: SAMPLE_PROJECTS,
    });
    const api = await setupStatefulVerificationApi(page, {
      canView: false,
      runs: [RUN_VERIFIED],
    });

    await page.goto("/verification");
    await expect(page).toHaveURL("/");
    await expect(page.getByTestId("nav-link-verification")).not.toBeVisible();
    expect(api.getRequests()).toHaveLength(0);

    // Backend 403 defense-in-depth for permitted role without project membership
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      projects: SAMPLE_PROJECTS,
    });
    await page.goto(`/verification/${RUN_VERIFIED.id}`);
    await expect(page.getByTestId("verification-rbac-restricted")).toBeVisible();
    await expect(page.getByTestId("verification-rbac-restricted")).toContainText(
      "VIEW_VERIFICATION_EVIDENCE",
    );
  });

  test("4. QA_ENGINEER has read access to /verification while denied MANAGE_AI_MODE (/workspace-settings)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mockAuthenticatedSession(page, {
      roles: ["QA_ENGINEER"],
      projects: SAMPLE_PROJECTS,
    });
    await setupStatefulVerificationApi(page, {
      canView: true,
      runs: [RUN_VERIFIED],
    });

    const settingsRequests: string[] = [];
    await page.route("**/api/v1/tenants/settings*", async (route) => {
      settingsRequests.push(route.request().url());
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ detail: "Forbidden: insufficient permissions" }),
      });
    });

    await page.goto("/verification");
    await expect(page.getByTestId("verification-runs-workspace")).toBeVisible();
    await expect(page.getByTestId("nav-link-verification")).toBeVisible();
    await expect(
      page.getByTestId("nav-link-workspace-settings"),
    ).not.toBeVisible();

    await page.goto("/workspace-settings");
    await expect(page).toHaveURL("/");
    expect(settingsRequests).toHaveLength(0);
  });
});
