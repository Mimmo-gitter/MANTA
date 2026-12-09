import { expect, test } from "@playwright/test";
import fs from "node:fs";
import type { AuditLogEntry } from "../src/types/audit-log";
import {
  mockAuthenticatedSession,
  setupStatefulAuditLogApi,
} from "./helpers/mock-auth";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

const ENTRY_SETTINGS: AuditLogEntry = {
  id: "01a24121-c4c7-75e2-b05e-e6d36bffb3ad",
  tenant_id: TENANT_ID,
  actor_id: "a1111111-1111-1111-1111-111111111111",
  actor_email: "admin@alpha.manta.local",
  actor_name: "Alpha Admin",
  actor: "admin@alpha.manta.local",
  operation: "tenant.settings.updated",
  action: "tenant.settings.updated",
  entity_type: "tenant",
  entity_id: TENANT_ID,
  target: `tenant:${TENANT_ID}`,
  outcome: "ALLOWED",
  severity: "INFO",
  component: "api",
  trace_id: "trace-settings-001",
  ip_address: "10.0.0.14",
  user_agent: "Mozilla/5.0",
  payload_before: {
    name: "Tenant Alpha",
    retention_days: 90,
    ai_processing_mode: "local_only",
    adr_deny_list: {
      terms: ["test"],
      version: 1,
    },
  },
  payload_after: {
    name: "Tenant Alpha",
    retention_days: 365,
    ai_processing_mode: "cloud_zdr",
    adr_deny_list: {
      terms: ["test", "secret-project"],
      version: 1,
    },
  },
  occurred_at: "2026-12-09T10:15:00Z",
};

const ENTRY_DENIED: AuditLogEntry = {
  id: "01a24121-89cd-7751-bf57-d417e6d9d374",
  tenant_id: TENANT_ID,
  actor_id: "d2222222-2222-2222-2222-222222222222",
  actor_email: "dev@alpha.manta.local",
  actor_name: "Dev User",
  actor: "dev@alpha.manta.local",
  operation: "rbac.denied",
  action: "rbac.denied",
  entity_type: "endpoint",
  entity_id: "GET /api/v1/audit-log",
  target: "endpoint:GET /api/v1/audit-log",
  outcome: "DENIED",
  severity: "WARNING",
  component: "rbac",
  trace_id: "trace-rbac-002",
  ip_address: "10.0.0.29",
  user_agent: "curl/8.5.0",
  payload_before: null,
  payload_after: {
    required_permissions: ["VIEW_AUDIT_LOG"],
    caller_roles: ["DEVELOPER"],
    method: "GET",
    path: "/api/v1/audit-log",
  },
  occurred_at: "2026-12-09T09:42:00Z",
};

const ENTRY_ROLE_CHANGE: AuditLogEntry = {
  id: "01a24121-20e2-7087-afa3-87d65b63826b",
  tenant_id: TENANT_ID,
  actor_id: "a1111111-1111-1111-1111-111111111111",
  actor_email: "admin@alpha.manta.local",
  actor_name: "Alpha Admin",
  actor: "admin@alpha.manta.local",
  operation: "user.role.updated",
  action: "user.role.updated",
  entity_type: "user",
  entity_id: "u-333",
  target: "user:u-333",
  outcome: "ALLOWED",
  severity: "INFO",
  component: "api",
  trace_id: "trace-role-003",
  ip_address: "10.0.0.14",
  user_agent: "Mozilla/5.0",
  payload_before: { role: "DEVELOPER" },
  payload_after: { role: "SOLUTION_ARCHITECT" },
  occurred_at: "2026-12-08T16:10:00Z",
};

test.describe("Tenant Admin Audit Log (/audit-log)", () => {
  test("Tenant Admin inspects KPIs, filters by actor/operation/outcome, and views JSON diff drawer", async ({
    page,
  }) => {
    await mockAuthenticatedSession(page, {
      roles: ["TENANT_ADMIN"],
    });
    const api = await setupStatefulAuditLogApi(page, {
      canView: true,
      entries: [ENTRY_SETTINGS, ENTRY_DENIED, ENTRY_ROLE_CHANGE],
    });

    await page.goto("/audit-log");

    await expect(page.getByTestId("audit-log-workspace")).toBeVisible();
    await expect(page.getByTestId("audit-kpi-total")).toHaveText("3");
    await expect(page.getByTestId("audit-kpi-allowed")).toHaveText("2");
    await expect(page.getByTestId("audit-kpi-denied")).toHaveText("1");
    await expect(page.getByTestId("audit-kpi-actors")).toHaveText("2");

    await expect(page.getByTestId(`audit-row-${ENTRY_SETTINGS.id}`)).toBeVisible();
    await expect(
      page.getByTestId(`audit-outcome-badge-${ENTRY_SETTINGS.id}`),
    ).toHaveText("ALLOWED");
    await expect(
      page.getByTestId(`audit-outcome-badge-${ENTRY_DENIED.id}`),
    ).toHaveText("DENIED");

    // 1. Filter by outcome = DENIED
    await page.getByTestId("audit-outcome-denied").click();
    await expect(page.getByTestId(`audit-row-${ENTRY_DENIED.id}`)).toBeVisible();
    await expect(
      page.getByTestId(`audit-row-${ENTRY_SETTINGS.id}`),
    ).toHaveCount(0);
    await expect(page).toHaveURL(/outcome=DENIED/);

    // Inspect DENIED entry -> null payload_before & RBAC callout
    await page.getByTestId(`audit-inspect-${ENTRY_DENIED.id}`).click();
    const drawer = page.getByTestId("audit-detail-drawer");
    await expect(drawer).toBeVisible();
    const drawerBox = await drawer.boundingBox();
    expect(drawerBox).not.toBeNull();
    expect(drawerBox!.y).toBeLessThanOrEqual(1);
    const closeFooterBtn = page.getByTestId("audit-drawer-close");
    const closeBox = await closeFooterBtn.boundingBox();
    const viewport = page.viewportSize();
    expect(closeBox).not.toBeNull();
    expect(viewport).not.toBeNull();
    expect(closeBox!.y + closeBox!.height).toBeLessThanOrEqual(viewport!.height);
    await expect(page.getByTestId("audit-drawer-title")).toHaveText(
      "rbac.denied",
    );
    await expect(page.getByTestId("audit-drawer-denied-callout")).toBeVisible();
    await page.getByTestId("audit-drawer-tab-raw").click();
    await expect(page.getByTestId("audit-drawer-json-before")).toContainText(
      "No payload_before snapshot recorded",
    );
    await expect(page.getByTestId("audit-drawer-json-after")).toContainText(
      "VIEW_AUDIT_LOG",
    );
    await page.getByTestId("audit-drawer-close").click();
    await expect(drawer).toBeHidden();

    // 2. Clear filters -> restores all 3 rows
    await page.getByTestId("audit-clear-filters").click();
    await expect(page.getByTestId("audit-kpi-total")).toHaveText("3");

    // 3. Filter by actor + operation
    await page.getByTestId("audit-filter-actor").fill("admin@alpha");
    await page.getByTestId("audit-filter-operation").fill("tenant.settings");
    await expect(page.getByTestId("audit-kpi-total")).toHaveText("1");
    await expect(page.getByTestId(`audit-row-${ENTRY_SETTINGS.id}`)).toBeVisible();
    await expect(
      page.getByTestId(`audit-row-${ENTRY_ROLE_CHANGE.id}`),
    ).toHaveCount(0);

    const lastReq = api.getRequests().at(-1);
    expect(lastReq).toMatchObject({
      actor: "admin@alpha",
      operation: "tenant.settings",
    });

    // Open diff drawer for tenant.settings.updated
    await page.getByTestId(`audit-inspect-${ENTRY_SETTINGS.id}`).click();
    await expect(drawer).toBeVisible();
    await expect(
      page.getByTestId("audit-diff-row-retention_days"),
    ).toContainText("CHANGED");
    await expect(
      page.getByTestId("audit-diff-row-adr_deny_list.terms"),
    ).toContainText("secret-project");
    // Unchanged field hidden by default, shown when toggled
    await expect(page.getByTestId("audit-diff-row-name")).toHaveCount(0);
    await page.getByTestId("audit-drawer-toggle-unchanged").click();
    await expect(page.getByTestId("audit-diff-row-name")).toBeVisible();

    // Dismiss via Escape key (native <dialog showModal()>)
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  });

  test("exports currently filtered audit entries to CSV", async ({ page }) => {
    await mockAuthenticatedSession(page, {
      roles: ["TENANT_ADMIN"],
    });
    await setupStatefulAuditLogApi(page, {
      canView: true,
      entries: [ENTRY_SETTINGS, ENTRY_DENIED, ENTRY_ROLE_CHANGE],
    });

    await page.goto("/audit-log");
    await page.getByTestId("audit-outcome-denied").click();
    await expect(page.getByTestId("audit-kpi-total")).toHaveText("1");

    const downloadPromise = page.waitForEvent("download");
    await page.getByTestId("audit-export-csv").click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toMatch(
      /^manta-audit-log-\d{4}-\d{2}-\d{2}\.csv$/,
    );

    const filePath = await download.path();
    expect(filePath).toBeTruthy();
    const csvContent = fs.readFileSync(filePath as string, "utf-8");
    expect(csvContent).toContain("id,occurred_at,outcome,severity,component");
    expect(csvContent).toContain(ENTRY_DENIED.id);
    expect(csvContent).toContain("rbac.denied");
    expect(csvContent).not.toContain(ENTRY_SETTINGS.id);
    await expect(page.getByTestId("audit-export-status")).toContainText(
      "Exported 1 matching audit event to CSV.",
    );
  });

  test("paginates across pages when total exceeds page size", async ({
    page,
  }) => {
    const manyEntries: AuditLogEntry[] = Array.from({ length: 30 }, (_, idx) => ({
      ...ENTRY_SETTINGS,
      id: `01a24121-0000-7000-8000-${String(idx).padStart(12, "0")}`,
      entity_id: `entity-${idx}`,
      target: `tenant:entity-${idx}`,
    }));

    await mockAuthenticatedSession(page, {
      roles: ["TENANT_ADMIN"],
    });
    await setupStatefulAuditLogApi(page, {
      canView: true,
      entries: manyEntries,
    });

    await page.goto("/audit-log");
    await expect(page.getByTestId("audit-pagination")).toContainText(
      "Showing 1–25 of 30 entries",
    );
    await expect(page.getByTestId(`audit-row-${manyEntries[0].id}`)).toBeVisible();
    await expect(page.getByTestId(`audit-row-${manyEntries[25].id}`)).toHaveCount(
      0,
    );

    await page.getByTestId("audit-page-next").click();
    await expect(page.getByTestId("audit-pagination")).toContainText(
      "Showing 26–30 of 30 entries",
    );
    await expect(
      page.getByTestId(`audit-row-${manyEntries[25].id}`),
    ).toBeVisible();
    await expect(page).toHaveURL(/page=1/);

    await page.getByTestId("audit-page-size").selectOption("5");
    await expect(page.getByTestId("audit-pagination")).toContainText(
      "Showing 1–5 of 30 entries",
    );
    await expect(page).toHaveURL(/limit=5/);

    await page.getByTestId("audit-page-size").selectOption("10");
    await expect(page.getByTestId("audit-pagination")).toContainText(
      "Showing 1–10 of 30 entries",
    );
    await expect(page).toHaveURL(/limit=10/);
  });

  test("blocks Developer role at portal guard and handles backend 403 defense-in-depth", async ({
    page,
  }) => {
    await mockAuthenticatedSession(page, {
      roles: ["DEVELOPER"],
      email: "dev@alpha.manta.local",
      name: "Dev User",
    });
    const api = await setupStatefulAuditLogApi(page, {
      canView: false,
      entries: [ENTRY_SETTINGS],
    });

    await page.goto("/audit-log");

    // PortalAuthGuard redirects unauthorized Developer role back to Overview without calling /api/v1/audit-log
    await expect(page).toHaveURL("/");
    await expect(page.getByTestId("nav-link-audit-log")).not.toBeVisible();
    await expect(page.getByTestId("audit-log-table")).toHaveCount(0);
    expect(api.getRequests()).toHaveLength(0);
  });

  test("renders permission restricted alert when backend returns HTTP 403", async ({
    page,
  }) => {
    await mockAuthenticatedSession(page, {
      roles: ["TENANT_ADMIN"],
    });
    await setupStatefulAuditLogApi(page, {
      canView: false,
      entries: [ENTRY_SETTINGS],
    });

    await page.goto("/audit-log");

    await expect(page.getByTestId("audit-rbac-restricted")).toBeVisible();
    await expect(page.getByTestId("audit-rbac-restricted")).toContainText(
      "VIEW_AUDIT_LOG",
    );
    await expect(page.getByTestId("audit-log-table")).toHaveCount(0);
    await expect(page.getByTestId("audit-export-csv")).toHaveCount(0);
  });

  test("filters by custom English UTC date pickers and validates inverted date ranges", async ({
    page,
  }) => {
    await mockAuthenticatedSession(page, {
      roles: ["TENANT_ADMIN"],
    });
    const api = await setupStatefulAuditLogApi(page, {
      canView: true,
      entries: [ENTRY_SETTINGS, ENTRY_DENIED, ENTRY_ROLE_CHANGE],
    });

    await page.goto("/audit-log");

    const fromTrigger = page.getByTestId("audit-filter-from-date");
    const toTrigger = page.getByTestId("audit-filter-to-date");
    await expect(fromTrigger).toHaveText("YYYY-MM-DD");
    await expect(toTrigger).toHaveText("YYYY-MM-DD");

    // Open From picker -> verify English UI labels (month, weekdays, Clear, Today)
    await fromTrigger.click();
    const fromPopover = page.getByTestId("audit-filter-from-date-popover");
    await expect(fromPopover).toBeVisible();
    await expect(
      page.getByTestId("audit-filter-from-date-month"),
    ).toContainText("December");
    await expect(fromPopover).toContainText("Mo");
    await expect(fromPopover).toContainText("Su");
    await expect(page.getByTestId("audit-filter-from-date-clear")).toHaveText(
      "Clear",
    );
    await expect(page.getByTestId("audit-filter-from-date-today")).toHaveText(
      "Today",
    );

    // Select 2026-12-09 (excludes ENTRY_ROLE_CHANGE from 2026-12-08)
    await page.getByTestId("audit-filter-from-date-month").selectOption("11");
    await page.getByTestId("audit-filter-from-date-year").selectOption("2026");
    await fromPopover.locator('[data-date="2026-12-09"]').click();
    await expect(fromPopover).toBeHidden();
    await expect(fromTrigger).toHaveText("2026-12-09");
    await expect(page.getByTestId("audit-kpi-total")).toHaveText("2");
    await expect(
      page.getByTestId(`audit-row-${ENTRY_ROLE_CHANGE.id}`),
    ).toHaveCount(0);

    // Select inverted To date (2026-12-08 < 2026-12-09) -> displays validation alert
    await toTrigger.click();
    const toPopover = page.getByTestId("audit-filter-to-date-popover");
    await page.getByTestId("audit-filter-to-date-month").selectOption("11");
    await page.getByTestId("audit-filter-to-date-year").selectOption("2026");
    await toPopover.locator('[data-date="2026-12-08"]').click();
    await expect(page.getByTestId("audit-date-range-error")).toBeVisible();

    // Fix To date to 2026-12-09 and verify UTC boundaries sent to API
    await toTrigger.click();
    await toPopover.locator('[data-date="2026-12-09"]').click();
    await expect(page.getByTestId("audit-date-range-error")).toHaveCount(0);

    const lastReq = api.getRequests().at(-1);
    expect(lastReq).toMatchObject({
      from_date: "2026-12-09T00:00:00.000Z",
      to_date: "2026-12-09T23:59:59.999Z",
    });

    // Clear From date via picker footer Clear button -> restores 2026-12-08 row
    await fromTrigger.click();
    await page.getByTestId("audit-filter-from-date-clear").click();
    await expect(fromTrigger).toHaveText("YYYY-MM-DD");
    await expect(page.getByTestId("audit-kpi-total")).toHaveText("3");
  });
});
