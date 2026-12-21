import { expect, test } from "@playwright/test";
import type {
  ADRDecisionResponse,
  ADRDiffResponse,
  ADRListResponse,
  ADRQueueItem,
  ADRStatusCounts,
} from "../src/types/adr-governance";
import { fulfillCorsJson, mockAuthenticatedSession } from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "11111111-1111-1111-1111-111111111101";
const REPO_ID = "22222222-2222-2222-2222-222222222201";
const ARCHITECT_ID = "33333333-3333-3333-3333-333333333301";

const ADR_APPROVE_ID = "aaaa1111-0000-4000-8000-000000000001";
const ADR_REJECT_ID = "bbbb2222-0000-4000-8000-000000000002";
const ADR_QUARANTINED_ID = "cccc3333-0000-4000-8000-000000000003";

function buildInitialAdrs(): ADRQueueItem[] {
  const now = "2026-12-01T12:00:00Z";
  return [
    {
      id: ADR_APPROVE_ID,
      tenant_id: TENANT_ID,
      project_id: PROJECT_ID,
      source_repository_id: REPO_ID,
      repository_name: "acme-core/backend-services",
      file_path: "docs/adr/089-pgbouncer.md",
      source_commit_sha: "a".repeat(40),
      title: "Database Connection Pooling Strategy",
      decision_summary:
        "Route service traffic via [INTERNAL_GATEWAY] for [TENANT_CORE].",
      architecture_pattern: "Connection Pooling",
      visibility: "tenant_private",
      status: "pending_review",
      sanitization_verified: false,
      is_indexed: false,
      redaction_count: 3,
      redaction_categories: {
        IP_ADDRESS: 1,
        ORGANIZATION: 1,
        EMAIL_ADDRESS: 1,
      },
      approved_by: null,
      approved_at: null,
      created_at: now,
      updated_at: now,
    },
    {
      id: ADR_REJECT_ID,
      tenant_id: TENANT_ID,
      project_id: PROJECT_ID,
      source_repository_id: REPO_ID,
      repository_name: "acme-core/backend-services",
      file_path: "docs/adr/090-legacy-s3.md",
      source_commit_sha: "b".repeat(40),
      title: "Legacy Token Storage ADR",
      decision_summary: "Still mentions internal-prod-secrets-bucket.",
      architecture_pattern: "Object Storage",
      visibility: "tenant_private",
      status: "pending_review",
      sanitization_verified: false,
      is_indexed: false,
      redaction_count: 1,
      redaction_categories: {
        ORGANIZATION: 1,
      },
      approved_by: null,
      approved_at: null,
      created_at: now,
      updated_at: now,
    },
    {
      id: ADR_QUARANTINED_ID,
      tenant_id: TENANT_ID,
      project_id: PROJECT_ID,
      source_repository_id: REPO_ID,
      repository_name: "acme-core/payments-api",
      file_path: "docs/adr/091-api-keys.md",
      source_commit_sha: "c".repeat(40),
      title: "Quarantined Secret Exposure",
      decision_summary: "Halted by Presidio NER check.",
      architecture_pattern: "Credential Rotation",
      visibility: "tenant_private",
      status: "quarantined",
      sanitization_verified: false,
      is_indexed: false,
      redaction_count: 2,
      redaction_categories: {
        API_KEY: 2,
      },
      approved_by: null,
      approved_at: null,
      created_at: now,
      updated_at: now,
    },
  ];
}

function buildDiffPayload(item: ADRQueueItem): ADRDiffResponse {
  if (item.id === ADR_APPROVE_ID) {
    return {
      ...item,
      raw_markdown:
        "# Database Connection Pooling Strategy\nConnect pgBouncer at 10.240.12.4:6432 for AlphaBank.\nContact alex.m@alphabank.internal",
      sanitized_text:
        "# Database Connection Pooling Strategy\nRoute service traffic via [INTERNAL_GATEWAY] for [TENANT_CORE].\nContact [REDACTED_EMAIL]",
      diff_payload: { redactions: [{ entity: "IP_ADDRESS" }] },
      diff_lines: [
        {
          line_type: "equal",
          raw_line: "# Database Connection Pooling Strategy",
          sanitized_line: "# Database Connection Pooling Strategy",
        },
        {
          line_type: "removed",
          raw_line: "Connect pgBouncer at 10.240.12.4:6432 for AlphaBank.",
          sanitized_line: null,
        },
        {
          line_type: "added",
          raw_line: null,
          sanitized_line:
            "Route service traffic via [INTERNAL_GATEWAY] for [TENANT_CORE].",
        },
        {
          line_type: "removed",
          raw_line: "Contact alex.m@alphabank.internal",
          sanitized_line: null,
        },
        {
          line_type: "added",
          raw_line: null,
          sanitized_line: "Contact [REDACTED_EMAIL]",
        },
      ],
      sanitization_logs: [
        {
          id: "log-1",
          adr_id: item.id,
          raw_input_snippet: "10.240.12.4:6432 AlphaBank",
          presidio_entities_scrubbed: {
            IP_ADDRESS: 1,
            ORGANIZATION: 1,
            EMAIL_ADDRESS: 1,
          },
          llm_abstraction_prompt_tokens: 420,
          solution_architect_diff_payload: null,
          created_at: "2026-12-01T12:00:00Z",
        },
      ],
    };
  }

  return {
    ...item,
    raw_markdown:
      "# Legacy Token Storage ADR\nStore tokens in s3://internal-prod-secrets-bucket.",
    sanitized_text:
      "# Legacy Token Storage ADR\nStill mentions internal-prod-secrets-bucket.",
    diff_payload: null,
    diff_lines: [
      {
        line_type: "equal",
        raw_line: "# Legacy Token Storage ADR",
        sanitized_line: "# Legacy Token Storage ADR",
      },
      {
        line_type: "removed",
        raw_line: "Store tokens in s3://internal-prod-secrets-bucket.",
        sanitized_line: null,
      },
      {
        line_type: "added",
        raw_line: null,
        sanitized_line: "Still mentions internal-prod-secrets-bucket.",
      },
    ],
    sanitization_logs: [],
  };
}

function computeCounts(items: ADRQueueItem[]): ADRStatusCounts {
  return {
    pending_review: items.filter((i) => i.status === "pending_review").length,
    approved: items.filter((i) => i.status === "approved").length,
    rejected: items.filter((i) => i.status === "rejected").length,
    quarantined: items.filter((i) => i.status === "quarantined").length,
    draft: items.filter((i) => i.status === "draft").length,
  };
}

test.describe("TASK-318-3: ADR Governance Approval Gate E2E (US-43 / SCRUM-578)", () => {
  test.beforeEach(async () => {
    test.setTimeout(60000);
  });

  test("Role gating: DEVELOPER cannot see ADR Governance nav and receives HTTP 403 on /adr-governance", async ({
    page,
  }) => {
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      name: "Dev User",
      email: "dev@acme.com",
    });

    await page.route("**/api/v1/adrs**", async (route) => {
      await fulfillCorsJson(route, 403, {
        detail: "Missing required permission: APPROVE_ADR_TENANT_PRIVATE",
      });
    });

    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("user-role-badge")).toHaveText("Developer");
    await expect(page.getByTestId("nav-link-adr-governance")).not.toBeVisible();

    // Direct URL access is gated by portal RBAC and redirects back to /
    await page.goto("/adr-governance", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL("/");
    await expect(
      page.getByRole("button", { name: "Approve ADR" }),
    ).not.toBeVisible();
    await expect(
      page.getByRole("button", { name: "Reject ADR" }),
    ).not.toBeVisible();
  });

  test("Side-by-side diff rendering & approval vectorization flow for SOLUTION_ARCHITECT", async ({
    page,
  }) => {
    const items = buildInitialAdrs();
    const approveRequests: Array<{
      adrId: string;
      rationale: string | null;
      sanitization_confirmed: boolean;
    }> = [];

    await mockAuthenticatedSession(page, {
      sub: ARCHITECT_ID,
      roles: ["SOLUTION_ARCHITECT"],
      name: "Architect User",
      email: "architect@acme.com",
    });

    await page.route("**/api/v1/adrs**", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const pathname = url.pathname;

      if (req.method() === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }

      if (pathname === "/api/v1/adrs" && req.method() === "GET") {
        const statusFilter = url.searchParams.get("status");
        const filtered = statusFilter
          ? items.filter((i) => i.status === statusFilter)
          : items;
        const body: ADRListResponse = {
          items: filtered,
          total: filtered.length,
          counts: computeCounts(items),
        };
        await fulfillCorsJson(route, 200, body);
        return;
      }

      const diffMatch = pathname.match(/^\/api\/v1\/adrs\/([^/]+)\/diff$/);
      if (diffMatch && req.method() === "GET") {
        const found = items.find((i) => i.id === diffMatch[1]);
        if (!found) {
          await fulfillCorsJson(route, 404, { detail: "ADR not found" });
          return;
        }
        await fulfillCorsJson(route, 200, buildDiffPayload(found));
        return;
      }

      const approveMatch = pathname.match(
        /^\/api\/v1\/adrs\/([^/]+)\/approve$/,
      );
      if (approveMatch && req.method() === "POST") {
        const adrId = approveMatch[1];
        const body = req.postDataJSON() as {
          rationale: string | null;
          sanitization_confirmed: boolean;
        };
        approveRequests.push({ adrId, ...body });

        const target = items.find((i) => i.id === adrId);
        if (target) {
          target.status = "approved";
          target.sanitization_verified = true;
          target.is_indexed = true;
          target.approved_by = ARCHITECT_ID;
          target.approved_at = "2026-12-02T12:00:00Z";
        }

        const resp: ADRDecisionResponse = {
          id: adrId,
          tenant_id: TENANT_ID,
          status: "approved",
          sanitization_verified: true,
          visibility: "tenant_private",
          approved_by: ARCHITECT_ID,
          approved_at: "2026-12-02T12:00:00Z",
          embedding_queued: true,
          embedding_job_id: "job-vec-001",
          target_embedding_dimensions: 1536,
          rationale: body.rationale,
          updated_at: "2026-12-02T12:00:00Z",
        };
        await fulfillCorsJson(route, 200, resp);
        return;
      }

      await fulfillCorsJson(route, 404, { detail: "Unhandled ADR route" });
    });

    await page.goto("/adr-governance", { waitUntil: "domcontentloaded" });

    // Queue & KPI overview rendered
    await expect(
      page.getByRole("heading", { level: 1, name: "ADR Governance" }),
    ).toBeVisible();
    await expect(
      page.getByText("Database Connection Pooling Strategy"),
    ).toBeVisible();

    // Open review drawer for the first pending ADR
    const reviewButtons = page.getByRole("button", { name: "Review" });
    await reviewButtons.first().click();

    await expect(page.getByText("Vector Indexing:")).toBeVisible();
    await expect(page.getByText("Not Indexed")).toBeVisible();

    // Navigate to Side-by-Side Diff Viewer
    await page
      .getByRole("button", { name: "Open Side-by-Side Diff Viewer" })
      .click();
    await expect(page).toHaveURL(`/adr-governance/${ADR_APPROVE_ID}/diff`);

    // Verify side-by-side columns & raw vs sanitized content
    await expect(
      page.getByText("DIFF VIEWER", { exact: false }).first(),
    ).toBeVisible();
    await expect(page.getByText("Original ADR", { exact: true })).toBeVisible();
    await expect(
      page.getByText("Sanitized ADR", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: /1\. Database Connection Pooling Strategy/ })
      .click();
    const sectionHeaderTops = await page
      .locator("#diff-section-0 > article")
      .evaluateAll((headers) =>
        headers.map((header) => header.getBoundingClientRect().top),
      );
    expect(sectionHeaderTops).toHaveLength(2);
    expect(Math.abs(sectionHeaderTops[0] - sectionHeaderTops[1])).toBeLessThan(
      1,
    );
    await expect(
      page.getByText("Connect pgBouncer at 10.240.12.4:6432 for AlphaBank."),
    ).toBeVisible();
    await expect(
      page.getByText(
        "Route service traffic via [INTERNAL_GATEWAY] for [TENANT_CORE].",
      ),
    ).toBeVisible();
    await expect(page.getByText("MASKING SUMMARY:")).toBeVisible();

    // Filter diff tokens using the current Diff Viewer controls
    const diffFilter = page.getByPlaceholder("Filter diff tokens...");

    await diffFilter.fill("INTERNAL_GATEWAY");

    await expect(
      page.getByText(
        "Route service traffic via [INTERNAL_GATEWAY] for [TENANT_CORE].",
      ),
    ).toBeVisible();

    await expect(
      page.getByText("Connect pgBouncer at 10.240.12.4:6432 for AlphaBank."),
    ).not.toBeVisible();

    await diffFilter.fill("");

    // Approve ADR modal validation & vectorization trigger
    await page.getByRole("button", { name: "Approve ADR" }).click();
    await expect(
      page.getByRole("heading", { name: "Approve ADR" }),
    ).toBeVisible();

    const confirmApprovalBtn = page.getByRole("button", {
      name: "Confirm Approval",
    });
    await expect(confirmApprovalBtn).toBeDisabled();

    await page
      .getByPlaceholder(
        "Explain why this ADR is safe and suitable for approval...",
      )
      .fill("Verified Presidio scrubbed IP, org, and internal email.");
    await expect(confirmApprovalBtn).toBeDisabled();

    await page.getByRole("checkbox").check();
    await expect(confirmApprovalBtn).toBeEnabled();

    await confirmApprovalBtn.click();

    // Verify approval success modal & API payload
    await expect(
      page.getByRole("heading", { name: "ADR Approved" }),
    ).toBeVisible();
    expect(approveRequests).toEqual([
      {
        adrId: ADR_APPROVE_ID,
        rationale: "Verified Presidio scrubbed IP, org, and internal email.",
        sanitization_confirmed: true,
      },
    ]);

    // Return to ADR Governance queue & verify updated state
    await page.getByRole("button", { name: "Return to ADR Review" }).click();
    await expect(page).toHaveURL("/adr-governance");
    await expect(
      page.getByText("Database Connection Pooling Strategy"),
    ).not.toBeVisible();
    await expect(page.getByText("Legacy Token Storage ADR")).toBeVisible();
  });

  test("Rejection & Quarantine flow: blocks vector embedding on reject and inspects quarantined ADRs", async ({
    page,
  }) => {
    const items = buildInitialAdrs();
    const rejectRequests: Array<{ adrId: string; rationale: string | null }> =
      [];
    let approveCalled = false;

    await mockAuthenticatedSession(page, {
      sub: ARCHITECT_ID,
      roles: ["SOLUTION_ARCHITECT"],
      name: "Architect User",
      email: "architect@acme.com",
    });

    await page.route("**/api/v1/adrs**", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const pathname = url.pathname;

      if (req.method() === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }

      if (pathname === "/api/v1/adrs" && req.method() === "GET") {
        const statusFilter = url.searchParams.get("status");
        const filtered = statusFilter
          ? items.filter((i) => i.status === statusFilter)
          : items;
        await fulfillCorsJson(route, 200, {
          items: filtered,
          total: filtered.length,
          counts: computeCounts(items),
        });
        return;
      }

      const diffMatch = pathname.match(/^\/api\/v1\/adrs\/([^/]+)\/diff$/);
      if (diffMatch && req.method() === "GET") {
        const found = items.find((i) => i.id === diffMatch[1]);
        if (!found) {
          await fulfillCorsJson(route, 404, { detail: "ADR not found" });
          return;
        }
        await fulfillCorsJson(route, 200, buildDiffPayload(found));
        return;
      }

      if (pathname.endsWith("/approve")) {
        approveCalled = true;
        await fulfillCorsJson(route, 500, { detail: "Should not be called" });
        return;
      }

      const rejectMatch = pathname.match(/^\/api\/v1\/adrs\/([^/]+)\/reject$/);
      if (rejectMatch && req.method() === "POST") {
        const adrId = rejectMatch[1];
        const body = req.postDataJSON() as { rationale: string | null };
        rejectRequests.push({ adrId, rationale: body.rationale });

        const target = items.find((i) => i.id === adrId);
        if (target) {
          target.status = "rejected";
          target.sanitization_verified = false;
          target.is_indexed = false;
        }

        const resp: ADRDecisionResponse = {
          id: adrId,
          tenant_id: TENANT_ID,
          status: "rejected",
          sanitization_verified: false,
          visibility: "tenant_private",
          approved_by: null,
          approved_at: null,
          embedding_queued: false,
          embedding_job_id: null,
          target_embedding_dimensions: null,
          rationale: body.rationale,
          updated_at: "2026-12-02T12:05:00Z",
        };
        await fulfillCorsJson(route, 200, resp);
        return;
      }

      await fulfillCorsJson(route, 404, { detail: "Unhandled ADR route" });
    });

    await page.goto(`/adr-governance/${ADR_REJECT_ID}/diff`, {
      waitUntil: "domcontentloaded",
    });

    await expect(
      page.getByRole("heading", { level: 1, name: "Legacy Token Storage ADR" }),
    ).toBeVisible();
    await expect(
      page.getByText("Store tokens in s3://internal-prod-secrets-bucket."),
    ).toBeVisible();

    // Open Reject ADR modal
    await page.getByRole("button", { name: "Reject ADR" }).click();
    await expect(
      page.getByRole("heading", { name: "Reject ADR" }),
    ).toBeVisible();
    await expect(page.getByText("This action cannot be undone")).toBeVisible();

    const confirmRejectBtn = page.getByRole("button", {
      name: "Confirm Rejection",
    });
    await expect(confirmRejectBtn).toBeDisabled();

    await page
      .getByPlaceholder(/Explain why this ADR cannot be approved/i)
      .fill("Internal S3 bucket identifier remained unmasked.");
    await expect(confirmRejectBtn).toBeEnabled();
    await confirmRejectBtn.click();

    await expect(
      page.getByRole("heading", { name: "ADR Rejected" }),
    ).toBeVisible();
    expect(approveCalled).toBe(false);
    expect(rejectRequests).toEqual([
      {
        adrId: ADR_REJECT_ID,
        rationale: "Internal S3 bucket identifier remained unmasked.",
      },
    ]);

    // Return to /adr-governance and verify rejected ADR is excluded from pending queue
    await page
      .getByRole("button", { name: "Close & Return to ADR Review" })
      .click();
    await expect(page).toHaveURL("/adr-governance");
    await expect(page.getByText("Legacy Token Storage ADR")).not.toBeVisible();

    // Inspect Quarantined ADRs via the QUARANTINED KPI card Details button
    await page.getByRole("button", { name: "Details" }).click();
    await expect(page).toHaveURL("/adr-governance/quarantined");
    await expect(
      page.getByRole("heading", { name: "Quarantined ADRs" }),
    ).toBeVisible();
    await expect(page.getByText("Quarantined Secret Exposure")).toBeVisible();
  });
});
