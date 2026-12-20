import { expect, test, type Page } from "@playwright/test";

import {
  fulfillCorsJson,
  mockAuthenticatedSession,
} from "./helpers/mock-auth";
import type { AuditLogEntry, AuditLogListResponse } from "../src/types/audit-log";
import type {
  AnonymizeContributorResponse,
  ContributorSummaryResponse,
} from "../src/types/contributors";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

// 64-char lowercase hex pseudonyms matching HMAC-SHA256 output
const PSEUDONYM_ALICE = "a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff01";
const PSEUDONYM_BOB = "b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff0202";
const PSEUDONYM_ERASED = "c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff030303";

function makeInitialContributors(): ContributorSummaryResponse[] {
  return [
    {
      pseudonym_id: PSEUDONYM_ALICE,
      tenant_id: TENANT_ID,
      provider: "github",
      external_actor_id: "884422",
      raw_name: "Alice Vance",
      raw_email: "alice.vance@acme.io",
      raw_handle: "alicedev",
      is_erased: false,
      erased_at: null,
    },
    {
      pseudonym_id: PSEUDONYM_BOB,
      tenant_id: TENANT_ID,
      provider: "jira",
      external_actor_id: "551099",
      raw_name: "Bob Kovalenko",
      raw_email: "bob.kovalenko@acme.io",
      raw_handle: "bobjira",
      is_erased: false,
      erased_at: null,
    },
    {
      pseudonym_id: PSEUDONYM_ERASED,
      tenant_id: TENANT_ID,
      provider: "github",
      external_actor_id: "112233",
      raw_name: "[DELETED]",
      raw_email: "[DELETED]",
      raw_handle: "[DELETED]",
      is_erased: true,
      erased_at: "2026-12-10T09:30:00Z",
    },
  ];
}

interface PrivacyErasureMockOptions {
  roles?: string[];
  contributors?: ContributorSummaryResponse[];
  auditEntries?: AuditLogEntry[];
  kmsUnavailable?: boolean;
  forceServerForbiddenOnErase?: boolean;
  previewCountByPseudonym?: Record<string, number>;
}

async function setupStatefulPrivacyErasureApi(
  page: Page,
  options: PrivacyErasureMockOptions = {},
) {
  const roles = (options.roles ?? ["TENANT_ADMIN"]).map((r) =>
    r.trim().toUpperCase(),
  );
  const isTenantAdmin = roles.includes("TENANT_ADMIN");
  const contributors = (options.contributors ?? makeInitialContributors()).map(
    (c) => ({ ...c }),
  );
  const auditEntries: AuditLogEntry[] = [...(options.auditEntries ?? [])];
  const eraseRequests: Array<{ pseudonym_id: string }> = [];
  const previewRequests: string[] = [];

  await page.route(
    (url) => url.pathname === "/api/v1/contributors",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!isTenantAdmin) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission MANAGE_TENANT_USERS_AND_ROLES",
        });
        return;
      }
      if (method === "GET") {
        await fulfillCorsJson(route, 200, contributors);
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => /^\/api\/v1\/contributors\/[^/]+$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!isTenantAdmin) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission MANAGE_TENANT_USERS_AND_ROLES",
        });
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/contributors\/([^/]+)$/,
      );
      const pid = match ? decodeURIComponent(match[1]) : "";
      const found = contributors.find((c) => c.pseudonym_id === pid);
      if (!found) {
        await fulfillCorsJson(route, 404, { detail: "Contributor not found" });
        return;
      }
      await fulfillCorsJson(route, 200, found);
    },
  );

  await page.route(
    (url) =>
      /^\/api\/v1\/compliance\/erasure-preview\/[^/]+$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!isTenantAdmin) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission ANONYMIZE_CONTRIBUTOR",
        });
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/compliance\/erasure-preview\/([^/]+)$/,
      );
      const pid = match ? decodeURIComponent(match[1]) : "";
      previewRequests.push(pid);
      const target = contributors.find((c) => c.pseudonym_id === pid);
      if (!target) {
        await fulfillCorsJson(route, 404, { detail: "Contributor not found." });
        return;
      }
      if (target.is_erased) {
        await fulfillCorsJson(route, 200, {
          pseudonym_id: pid,
          estimated_records: 0,
          breakdown: {
            contributor: 0,
            salts: 0,
            discord_mappings: 0,
            slack_mappings: 0,
            metric_snapshots: 0,
            anonymized_adrs: 0,
            adr_sources: 0,
          },
        });
        return;
      }
      const estimated = options.previewCountByPseudonym?.[pid] ?? 8;
      await fulfillCorsJson(route, 200, {
        pseudonym_id: pid,
        estimated_records: estimated,
        breakdown: {
          contributor: 1,
          salts: 1,
          discord_mappings: 1,
          slack_mappings: 1,
          metric_snapshots: 2,
          anonymized_adrs: 1,
          adr_sources: 1,
        },
      });
    },
  );

  await page.route(
    (url) => url.pathname === "/api/v1/compliance/anonymize-contributor",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!isTenantAdmin || options.forceServerForbiddenOnErase) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission ANONYMIZE_CONTRIBUTOR",
        });
        return;
      }
      if (method !== "POST") {
        await route.fallback();
        return;
      }

      const body = (route.request().postDataJSON() ?? {}) as {
        pseudonym_id?: string;
      };
      const pid = body.pseudonym_id ?? "";
      eraseRequests.push({ pseudonym_id: pid });

      const target = contributors.find((c) => c.pseudonym_id === pid);
      if (!target) {
        await fulfillCorsJson(route, 404, { detail: "Contributor not found." });
        return;
      }

      if (target.is_erased) {
        const repeatResp: AnonymizeContributorResponse = {
          pseudonym_id: target.pseudonym_id,
          tenant_id: TENANT_ID,
          status: "ALREADY_ERASED",
          erased_at: target.erased_at ?? new Date().toISOString(),
          salt_destroyed: true,
          salt_destruction_queued: false,
          postgres_pii_overwritten: true,
          discord_mappings_scrubbed: 0,
          slack_mappings_scrubbed: 0,
          metric_snapshots_unlinked: 0,
          vectors_purged: 0,
          redis_entries_trimmed: 0,
          reembed_jobs_queued: 0,
          audit_log_id: null,
          detail: "Contributor PII was already erased.",
        };
        await fulfillCorsJson(route, 200, repeatResp);
        return;
      }

      const erasedAt = "2026-12-16T11:45:00Z";
      const auditId = "99999999-aaaa-4bbb-8ccc-111122223333";
      target.is_erased = true;
      target.erased_at = erasedAt;
      target.raw_name = "[DELETED]";
      target.raw_email = "[DELETED]";
      target.raw_handle = "[DELETED]";

      const kmsQueued = Boolean(options.kmsUnavailable);
      const response: AnonymizeContributorResponse = {
        pseudonym_id: target.pseudonym_id,
        tenant_id: TENANT_ID,
        status: "ERASED",
        erased_at: erasedAt,
        salt_destroyed: !kmsQueued,
        salt_destruction_queued: kmsQueued,
        postgres_pii_overwritten: true,
        discord_mappings_scrubbed: 1,
        slack_mappings_scrubbed: 1,
        metric_snapshots_unlinked: 2,
        vectors_purged: 1,
        redis_entries_trimmed: 3,
        reembed_jobs_queued: 1,
        audit_log_id: auditId,
        detail: kmsQueued
          ? "Contributor PII overwritten; KMS salt destruction queued on high-priority worker."
          : "Contributor PII cryptographically erased and downstream artifacts purged.",
      };

      auditEntries.unshift({
        id: auditId,
        tenant_id: TENANT_ID,
        actor_id: "11111111-aaaa-4444-8888-000000000001",
        actor: "p.zhuk@company.com",
        actor_email: "p.zhuk@company.com",
        actor_name: "Pavlo Zhuk",
        action: "compliance.contributor.anonymized",
        operation: "compliance.contributor.anonymized",
        entity_type: "contributor",
        entity_id: target.pseudonym_id,
        target: `contributor:${target.pseudonym_id}`,
        outcome: "ALLOWED",
        component: "compliance",
        severity: "CRITICAL",
        ip_address: "127.0.0.1",
        user_agent: "Playwright",
        trace_id: "trace-417-3",
        payload_before: { is_erased: false, pseudonym_id: target.pseudonym_id },
        payload_after: {
          is_erased: true,
          salt_destroyed: !kmsQueued,
          salt_destruction_queued: kmsQueued,
          postgres_pii_overwritten: true,
          discord_mappings_scrubbed: 1,
          slack_mappings_scrubbed: 1,
          metric_snapshots_unlinked: 2,
          vectors_purged: 1,
        },
        occurred_at: erasedAt,
      });

      await fulfillCorsJson(route, 200, response);
    },
  );

  await page.route(
    (url) => url.pathname === "/api/v1/audit-log",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!isTenantAdmin) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission VIEW_AUDIT_LOG",
        });
        return;
      }
      const url = new URL(route.request().url());
      const operation = url.searchParams.get("operation")?.trim().toLowerCase() ?? "";
      const actor = url.searchParams.get("actor")?.trim().toLowerCase() ?? "";
      const outcome = url.searchParams.get("outcome")?.trim().toUpperCase() ?? "";

      const filtered = auditEntries.filter((entry) => {
        if (operation && !entry.operation.toLowerCase().includes(operation)) {
          return false;
        }
        if (
          actor &&
          !`${entry.actor} ${entry.actor_email ?? ""} ${entry.actor_name ?? ""}`
            .toLowerCase()
            .includes(actor)
        ) {
          return false;
        }
        if (outcome && entry.outcome !== outcome) {
          return false;
        }
        return true;
      });

      const body: AuditLogListResponse = {
        items: filtered,
        total: filtered.length,
        limit: 50,
        offset: 0,
      };
      await fulfillCorsJson(route, 200, body);
    },
  );

  return {
    contributors,
    auditEntries,
    eraseRequests,
    previewRequests,
  };
}

test.describe("GDPR Privacy & Erasure Workspace (/privacy-erasure)", () => {
  test("displays directory KPIs, filters contributors, and inspects scope drawer", async ({
    page,
  }) => {
    test.slow();
    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulPrivacyErasureApi(page);

    await page.goto("/privacy-erasure", { timeout: 60_000 });

    await expect(
      page.getByRole("heading", { name: "Privacy & Erasure" }),
    ).toBeVisible();
    await expect(page.getByTestId("privacy-kpi-total-value")).toHaveText("3");
    await expect(page.getByTestId("privacy-kpi-active-value")).toHaveText("2");
    await expect(page.getByTestId("privacy-kpi-erased-value")).toHaveText("1");
    await expect(page.getByTestId("contributor-row")).toHaveCount(3);

    // Filter by search text
    await page.getByTestId("contributors-search").fill("alice.vance");
    await expect(page.getByTestId("contributor-row")).toHaveCount(1);
    await expect(page.getByText("Alice Vance")).toBeVisible();

    await page.getByTestId("contributors-clear-filters").click();
    await expect(page.getByTestId("contributor-row")).toHaveCount(3);

    // Filter by status=ACTIVE via hidden select for FilterDropdown
    await page.getByTestId("contributors-status-filter").selectOption("ACTIVE");
    await expect(page.getByTestId("contributor-row")).toHaveCount(2);

    // Filter by provider=jira
    await page.getByTestId("contributors-provider-filter").selectOption("jira");
    await expect(page.getByTestId("contributor-row")).toHaveCount(1);
    await expect(page.getByText("Bob Kovalenko")).toBeVisible();

    await page.getByTestId("contributors-clear-filters").click();
    await expect(page.getByTestId("contributor-row")).toHaveCount(3);

    // Inspect Alice Vance's scope drawer
    const aliceRow = page.getByTestId("contributor-row").filter({
      hasText: "Alice Vance",
    });
    await aliceRow.getByTestId("contributor-inspect").click();

    const drawer = page.getByTestId("contributor-details-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText("alice.vance@acme.io")).toBeVisible();
    await expect(drawer.getByTestId("planned-erasure-operations")).toBeVisible();
    await expect(
      drawer.getByText("Scrub Discord & Slack identity mappings"),
    ).toBeVisible();
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(drawer).toBeHidden();
  });

  test("executes 2-step GDPR erasure flow, verifies receipt & directory + audit updates", async ({
    page,
  }) => {
    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    const api = await setupStatefulPrivacyErasureApi(page);

    await page.goto("/privacy-erasure");

    // Step 1: Initiate Erasure modal
    await page.getByTestId("initiate-erasure-button").click();
    const initiateModal = page.getByTestId("initiate-erasure-modal");
    await expect(initiateModal).toBeVisible();

    await initiateModal
      .getByTestId("initiate-contributor-select")
      .selectOption(PSEUDONYM_ALICE);

    await expect(
      initiateModal.getByTestId("erasure-estimated-scope"),
    ).toHaveText("8 records");
    const breakdown = initiateModal.getByTestId("erasure-scope-breakdown");
    await expect(breakdown).toBeVisible();
    await expect(breakdown).toContainText("Discord");
    await expect(breakdown).toContainText("Slack");
    await expect(breakdown).toContainText("Metrics");
    await expect(breakdown).toContainText("ADRs");
    expect(api.previewRequests).toContain(PSEUDONYM_ALICE);

    await initiateModal.getByTestId("initiate-continue").click();

    // Step 2: Typed case-sensitive confirmation guardrails
    const confirmModal = page.getByTestId("erasure-confirmation-modal");
    await expect(confirmModal).toBeVisible();

    const submitBtn = confirmModal.getByTestId("erasure-confirm-submit");
    const ackCheckbox = confirmModal.getByTestId("erasure-ack-checkbox");
    const confirmInput = confirmModal.getByTestId("erasure-confirm-input");
    const shortRef = PSEUDONYM_ALICE.slice(0, 12);

    await expect(submitBtn).toBeDisabled();

    // Checking acknowledgment alone keeps submit disabled
    await ackCheckbox.check();
    await expect(submitBtn).toBeDisabled();

    // Wrong case keeps submit disabled and reveals mismatch hint
    await confirmInput.fill(shortRef.toUpperCase());
    await expect(submitBtn).toBeDisabled();
    await expect(
      confirmModal.getByText(/Does not match\. The reference is case-sensitive/i),
    ).toBeVisible();

    // Exact 12-char pseudonym reference unlocks Confirm Erasure
    await confirmInput.fill(shortRef);
    await expect(submitBtn).toBeEnabled();
    await submitBtn.click();

    // Verify receipt rendered inside drawer
    expect(api.eraseRequests).toEqual([{ pseudonym_id: PSEUDONYM_ALICE }]);

    const receipt = page.getByTestId("erasure-receipt");
    await expect(receipt).toBeVisible();
    await expect(receipt).toHaveAttribute("data-tone", "completed");
    await expect(receipt.getByText("Erasure Completed")).toBeVisible();
    await expect(
      receipt.getByText("99999999-aaaa-4bbb-8ccc-111122223333"),
    ).toBeVisible();

    await expect(receipt.getByTestId("receipt-step-salt")).toHaveAttribute(
      "data-state",
      "completed",
    );
    await expect(receipt.getByTestId("receipt-step-postgres")).toHaveAttribute(
      "data-state",
      "completed",
    );
    await expect(receipt.getByTestId("receipt-step-discord")).toContainText(
      "1 mapping",
    );
    await expect(receipt.getByTestId("receipt-step-slack")).toContainText(
      "1 mapping",
    );
    await expect(receipt.getByTestId("receipt-step-metrics")).toContainText(
      "2 snapshots",
    );
    await expect(receipt.getByTestId("receipt-step-vectors")).toContainText(
      "1 ADR",
    );
    await expect(receipt.getByTestId("receipt-step-reembed")).toHaveAttribute(
      "data-state",
      "queued",
    );
    await expect(receipt.getByTestId("receipt-step-redis")).toContainText(
      "3 entries",
    );
    await expect(receipt.getByTestId("receipt-step-audit")).toHaveAttribute(
      "data-state",
      "completed",
    );

    // Transition to Compliance Audit via drawer button and verify KPIs + audit entry
    await page.getByTestId("drawer-view-audit").click();

    await expect(page.getByTestId("privacy-kpi-active-value")).toHaveText("1");
    await expect(page.getByTestId("privacy-kpi-erased-value")).toHaveText("2");

    const auditPanel = page.getByTestId("compliance-audit-panel");
    await expect(auditPanel).toBeVisible();
    const auditRow = auditPanel.getByTestId("compliance-audit-row").first();
    await expect(auditRow).toBeVisible();
    await expect(auditRow).toContainText(`#${shortRef}`);
    await expect(auditRow).toContainText("ALLOWED");
    await expect(auditRow).not.toContainText("alice.vance@acme.io");

    // Switch back to Contributors tab and confirm row shows [DELETED] (including External ID) + ERASED
    await page.getByTestId("privacy-tab-contributors").click();
    const erasedAliceRow = page
      .getByTestId("contributor-row")
      .filter({ hasText: `#${shortRef}` });
    await expect(erasedAliceRow).toContainText("[DELETED]");
    await expect(erasedAliceRow).not.toContainText("884422");
    await expect(
      erasedAliceRow.getByTestId("contributor-status-badge"),
    ).toHaveAttribute("data-status", "ERASED");

    // Pre-erased row also masks External ID
    const preErasedRow = page
      .getByTestId("contributor-row")
      .filter({ hasText: `#${PSEUDONYM_ERASED.slice(0, 12)}` });
    await expect(preErasedRow).not.toContainText("112233");
  });

  test("renders KMS temporarily unavailable queued warning instead of false completion", async ({
    page,
  }) => {
    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulPrivacyErasureApi(page, { kmsUnavailable: true });

    await page.goto("/privacy-erasure");

    const aliceRow = page.getByTestId("contributor-row").filter({
      hasText: "Alice Vance",
    });
    await aliceRow.getByTestId("contributor-inspect").click();
    await page.getByTestId("drawer-execute-erasure").click();

    const confirmModal = page.getByTestId("erasure-confirmation-modal");
    await confirmModal.getByTestId("erasure-ack-checkbox").check();
    await confirmModal
      .getByTestId("erasure-confirm-input")
      .fill(PSEUDONYM_ALICE.slice(0, 12));
    await confirmModal.getByTestId("erasure-confirm-submit").click();

    const receipt = page.getByTestId("erasure-receipt");
    await expect(receipt).toBeVisible();
    await expect(receipt).toHaveAttribute("data-tone", "attention_queued");
    await expect(receipt.getByText("KMS Temporarily Unavailable")).toBeVisible();
    await expect(
      receipt.getByText(/Salt destruction has NOT yet completed/i),
    ).toBeVisible();

    const saltStep = receipt.getByTestId("receipt-step-salt");
    await expect(saltStep).toHaveAttribute("data-state", "queued");
    await expect(saltStep).toContainText("Retry queued");
    await expect(page.getByTestId("privacy-kpi-attention-value")).toHaveText(
      "1",
    );
  });

  test("redirects DEVELOPER away from /privacy-erasure and hides admin navigation", async ({
    page,
  }) => {
    test.slow();
    await mockAuthenticatedSession(page, { roles: ["DEVELOPER"] });
    await setupStatefulPrivacyErasureApi(page, { roles: ["DEVELOPER"] });

    await page.goto("/privacy-erasure", { timeout: 60_000 });

    // Portal guard redirects DEVELOPER to / and hides Administration nav
    await expect(page).toHaveURL("/");
    await expect(page.getByTestId("user-role-badge")).toHaveText("Developer");
    await expect(page.getByTestId("nav-link-privacy-erasure")).toHaveCount(0);
    await expect(page.getByTestId("initiate-erasure-button")).toHaveCount(0);
    await expect(page.getByTestId("contributors-directory")).toHaveCount(0);
  });

  test("handles backend HTTP 403 denial on directory and erasure mutation cleanly", async ({
    page,
  }) => {
    test.slow();
    // Case 1: Client has TENANT_ADMIN JWT, but server returns HTTP 403 on GET /api/v1/contributors
    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulPrivacyErasureApi(page, { roles: ["DEVELOPER"] });

    await page.goto("/privacy-erasure", { timeout: 60_000 });

    const restricted = page.getByTestId("privacy-access-restricted");
    await expect(restricted).toBeVisible();
    await expect(restricted.getByText("Access Restricted")).toBeVisible();
    await expect(
      restricted.getByText("MANAGE_TENANT_USERS_AND_ROLES"),
    ).toBeVisible();
    await expect(page.getByTestId("initiate-erasure-button")).toHaveCount(0);

    // Case 2: Directory loads, but backend returns HTTP 403 on POST /anonymize-contributor
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulPrivacyErasureApi(page, {
      roles: ["TENANT_ADMIN"],
      forceServerForbiddenOnErase: true,
    });

    await page.goto("/privacy-erasure", { timeout: 60_000 });

    const aliceRow = page.getByTestId("contributor-row").filter({
      hasText: "Alice Vance",
    });
    await aliceRow.getByTestId("contributor-inspect").click();
    await page.getByTestId("drawer-execute-erasure").click();

    const confirmModal = page.getByTestId("erasure-confirmation-modal");
    await confirmModal.getByTestId("erasure-ack-checkbox").check();
    await confirmModal
      .getByTestId("erasure-confirm-input")
      .fill(PSEUDONYM_ALICE.slice(0, 12));
    await confirmModal.getByTestId("erasure-confirm-submit").click();

    const errPanel = page.getByTestId("erasure-error");
    await expect(errPanel).toBeVisible();
    await expect(errPanel).toContainText("HTTP 403");
    await expect(errPanel).toContainText(
      "The contributor was not marked as erased by this client.",
    );

    // Contributor remains ACTIVE in directory
    await expect(
      aliceRow.getByTestId("contributor-status-badge"),
    ).toHaveAttribute("data-status", "ACTIVE");
  });

  test("keeps contributors card cleanly below header when scrolled to bottom on mobile and desktop", async ({
    page,
  }) => {
    const manyContributors: ContributorSummaryResponse[] = Array.from(
      { length: 22 },
      (_, idx) => {
        const suffix = idx.toString(16).padStart(4, "0");
        return {
          pseudonym_id: `0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab${suffix}`,
          tenant_id: TENANT_ID,
          provider: idx % 2 === 0 ? "github" : "jira",
          external_actor_id: String(100000 + idx),
          raw_name: `Contributor ${idx + 1}`,
          raw_email: `contributor.${idx + 1}@acme.io`,
          raw_handle: `contrib_${idx + 1}`,
          is_erased: false,
          erased_at: null,
        };
      },
    );

    await mockAuthenticatedSession(page, { roles: ["TENANT_ADMIN"] });
    await setupStatefulPrivacyErasureApi(page, {
      roles: ["TENANT_ADMIN"],
      contributors: manyContributors,
    });

    const verifyViewport = async (width: number, height: number) => {
      await page.setViewportSize({ width, height });
      await page.goto("/privacy-erasure", { timeout: 60_000 });
      await expect(page.getByTestId("contributors-directory")).toBeVisible();
      await expect(page.getByText("Showing 10 of 22 contributors")).toBeVisible();

      await page.evaluate(() => {
        const main = document.getElementById("main-content");
        if (main) {
          main.scrollTop = main.scrollHeight;
        }
      });
      await page.waitForTimeout(150);

      const headerBox = await page.getByTestId("portal-header").boundingBox();
      const cardBox = await page
        .getByTestId("contributors-directory")
        .boundingBox();
      const searchBox = await page
        .getByTestId("contributors-search")
        .boundingBox();
      const paginationBox = await page
        .getByText("Showing 10 of 22 contributors")
        .boundingBox();

      expect(headerBox).not.toBeNull();
      expect(cardBox).not.toBeNull();
      expect(searchBox).not.toBeNull();
      expect(paginationBox).not.toBeNull();

      expect(cardBox!.y).toBeGreaterThanOrEqual(
        headerBox!.y + headerBox!.height + 8,
      );
      expect(searchBox!.y).toBeGreaterThanOrEqual(
        headerBox!.y + headerBox!.height,
      );
      expect(paginationBox!.y + paginationBox!.height).toBeLessThanOrEqual(
        height,
      );

      const hasOverflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      );
      expect(hasOverflow).toBe(false);
    };

    await verifyViewport(375, 812);
    await verifyViewport(1280, 800);
  });
});
