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

const ADR_READY_GLOBAL_ID = "aaaa1111-0000-4000-8000-000000000011";
const ADR_PENDING_ID = "bbbb2222-0000-4000-8000-000000000022";

function buildGlobalPublishTestAdrs(): ADRQueueItem[] {
  const now = "2026-12-10T10:00:00Z";
  return [
    {
      id: ADR_READY_GLOBAL_ID,
      tenant_id: TENANT_ID,
      project_id: PROJECT_ID,
      source_repository_id: REPO_ID,
      repository_name: "acme-core/backend-services",
      file_path: "docs/adr/101-outbox.md",
      source_commit_sha: "a".repeat(40),
      title: "Zero-Trust Transactional Outbox",
      decision_summary:
        "Use a transactional outbox table with idempotent relay for [TENANT_CORE].",
      architecture_pattern: "Transactional Outbox",
      visibility: "tenant_private",
      status: "approved",
      sanitization_verified: true,
      is_indexed: true,
      redaction_count: 2,
      redaction_categories: { ORGANIZATION: 1, IP_ADDRESS: 1 },
      approved_by: ARCHITECT_ID,
      approved_at: now,
      created_at: now,
      updated_at: now,
    },
    {
      id: ADR_PENDING_ID,
      tenant_id: TENANT_ID,
      project_id: PROJECT_ID,
      source_repository_id: REPO_ID,
      repository_name: "acme-core/backend-services",
      file_path: "docs/adr/102-draft-cache.md",
      source_commit_sha: "b".repeat(40),
      title: "Unverified Draft Cache Strategy",
      decision_summary: "Pending sanitization verification.",
      architecture_pattern: "Caching",
      visibility: "tenant_private",
      status: "approved",
      sanitization_verified: false,
      is_indexed: false,
      redaction_count: 0,
      redaction_categories: {},
      approved_by: null,
      approved_at: null,
      created_at: now,
      updated_at: now,
    },
  ];
}

function buildDiffPayload(item: ADRQueueItem): ADRDiffResponse {
  return {
    ...item,
    raw_markdown: `# ${item.title}\nSanitized pattern summary.`,
    sanitized_text: `# ${item.title}\n${item.decision_summary}`,
    diff_payload: { redactions: [] },
    diff_lines: [
      {
        line_type: "equal",
        raw_line: `# ${item.title}`,
        sanitized_line: `# ${item.title}`,
      },
    ],
    sanitization_logs: [
      {
        id: "log-global-1",
        adr_id: item.id,
        raw_input_snippet: "[REDACTED]",
        presidio_entities_scrubbed: item.redaction_categories,
        llm_abstraction_prompt_tokens: 310,
        solution_architect_diff_payload: null,
        created_at: "2026-12-10T10:00:00Z",
      },
    ],
  };
}

function computeCounts(items: ADRQueueItem[]): ADRStatusCounts {
  return {
    total: items.length,
    pending_review: items.filter((i) => i.status === "pending_review").length,
    approved: items.filter((i) => i.status === "approved").length,
    rejected: items.filter((i) => i.status === "rejected").length,
    quarantined: items.filter((i) => i.status === "quarantined").length,
    draft: items.filter((i) => i.status === "draft").length,
  };
}

test.describe("TASK-405-3: Global ADR Publishing E2E (SCRUM-613 / US-52)", () => {
  test("RBAC gating: DEVELOPER cannot access /adr-governance or publish global ADRs", async ({
    page,
  }) => {
    await mockAuthenticatedSession(page, {
      sub: "dev-user-1",
      roles: ["DEVELOPER"],
      name: "Dev User",
      email: "dev@acme.com",
    });

    await page.route("**/api/v1/adrs**", async (route) => {
      await fulfillCorsJson(route, 403, {
        detail: "Missing required permission: PUBLISH_GLOBAL_ADR",
      });
    });

    await page.goto("/adr-governance", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL("/");
    await expect(page.getByTestId("user-role-badge")).toHaveText("Developer");
    await expect(page.getByTestId("nav-link-adr-governance")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Publish as GLOBAL" }),
    ).toHaveCount(0);
  });

  test("SOLUTION_ARCHITECT publishes approved+sanitized ADR globally via confirmation modal, while unapproved ADR hides Publish as GLOBAL", async ({
    page,
  }) => {
    const items = buildGlobalPublishTestAdrs();
    const publishedIds: string[] = [];

    await mockAuthenticatedSession(page, {
      sub: ARCHITECT_ID,
      roles: ["SOLUTION_ARCHITECT"],
      name: "Architect User",
      email: "architect@acme.com",
    });

    await page.route("**/api/v1/projects**", async (route) => {
      await fulfillCorsJson(route, 200, []);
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

      const publishMatch = pathname.match(
        /^\/api\/v1\/adrs\/([^/]+)\/publish-global$/,
      );
      if (publishMatch && req.method() === "POST") {
        const adrId = publishMatch[1];
        publishedIds.push(adrId);
        const target = items.find((i) => i.id === adrId);
        if (target) {
          target.visibility = "GLOBAL";
        }
        const resp: ADRDecisionResponse = {
          id: adrId,
          tenant_id: TENANT_ID,
          status: "approved",
          sanitization_verified: true,
          visibility: "GLOBAL",
          approved_by: ARCHITECT_ID,
          approved_at: "2026-12-10T10:00:00Z",
          embedding_queued: false,
          embedding_job_id: null,
          target_embedding_dimensions: 384,
          rationale: null,
          updated_at: "2026-12-10T10:05:00Z",
        };
        await fulfillCorsJson(route, 200, resp);
        return;
      }

      await fulfillCorsJson(route, 404, { detail: "Unhandled ADR route" });
    });

    // 1. Approved but sanitization_verified=false ADR must NOT offer "Publish as GLOBAL"
    await page.goto("/adr-governance/approved", {
      waitUntil: "domcontentloaded",
    });
    const unverifiedCard = page
      .locator("article")
      .filter({ hasText: "Unverified Draft Cache Strategy" });
    await expect(unverifiedCard).toBeVisible();
    await unverifiedCard.getByRole("button", { name: "View Details" }).click();
    await expect(
      page.getByRole("button", { name: "Publish as GLOBAL" }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Close" }).first().click();

    // 2. Approved + sanitization_verified=true ADR offers "Publish as GLOBAL"
    const readyCard = page
      .locator("article")
      .filter({ hasText: "Zero-Trust Transactional Outbox" });
    await expect(readyCard).toBeVisible();
    await readyCard.getByRole("button", { name: "View Details" }).click();

    const publishTrigger = page.getByRole("button", {
      name: "Publish as GLOBAL",
    });
    await expect(publishTrigger).toBeVisible();
    await publishTrigger.click();

    // 3. Confirmation modal enforces checklist + human confirmation checkbox
    const modal = page.getByRole("dialog", {
      name: "Publish ADR to Global Knowledge Base",
    });
    await expect(modal).toBeVisible();
    await expect(
      modal.getByText("PII scan completed (Presidio)"),
    ).toBeVisible();
    await expect(
      modal.locator("span", { hasText: "Sanitization verified" }),
    ).toBeVisible();

    const confirmBtn = page.getByRole("button", { name: "Publish Globally" });
    await expect(confirmBtn).toBeDisabled();

    await page.getByRole("checkbox").check();
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    // 4. Verify POST /publish-global called and success state shown
    await expect
      .poll(() => publishedIds)
      .toEqual([ADR_READY_GLOBAL_ID]);
    await expect(
      page.getByText("Global Knowledge Base publication completed."),
    ).toBeVisible();
  });

  test("Handles HTTP 422 precondition error cleanly inside Global Publish modal", async ({
    page,
  }) => {
    const items = buildGlobalPublishTestAdrs();

    await mockAuthenticatedSession(page, {
      sub: ARCHITECT_ID,
      roles: ["SOLUTION_ARCHITECT"],
      name: "Architect User",
      email: "architect@acme.com",
    });

    await page.route("**/api/v1/projects**", async (route) => {
      await fulfillCorsJson(route, 200, []);
    });

    await page.route("**/api/v1/adrs**", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const pathname = url.pathname;

      if (req.method() === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (pathname === `/api/v1/adrs/${ADR_READY_GLOBAL_ID}/diff`) {
        await fulfillCorsJson(route, 200, buildDiffPayload(items[0]));
        return;
      }
      if (pathname === `/api/v1/adrs/${ADR_READY_GLOBAL_ID}/publish-global`) {
        await fulfillCorsJson(route, 422, {
          detail:
            "Only approved ADRs with sanitization_verified=true may be published globally.",
        });
        return;
      }
      await fulfillCorsJson(route, 200, {
        items,
        total: items.length,
        counts: computeCounts(items),
      });
    });

    await page.goto("/adr-governance/approved", {
      waitUntil: "domcontentloaded",
    });
    const readyCard = page
      .locator("article")
      .filter({ hasText: "Zero-Trust Transactional Outbox" });
    await expect(readyCard).toBeVisible();
    await readyCard.getByRole("button", { name: "View Details" }).click();
    await page.getByRole("button", { name: "Publish as GLOBAL" }).click();
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Publish Globally" }).click();

    await expect(
      page.getByText(
        "Only approved ADRs with sanitization_verified=true may be published globally.",
      ),
    ).toBeVisible();
  });
});
