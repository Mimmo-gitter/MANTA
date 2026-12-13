import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiHttpError } from "@/lib/api-client";
import {
  buildAuditLogCsv,
  buildAuditLogCsvFilename,
  buildAuditLogQueryString,
  buildUtcCalendarGrid,
  computeAuditPayloadDiff,
  computeAuditWindowSummary,
  escapeAuditCsvCell,
  formatAuditRelativeTime,
  formatAuditUtcTimestamp,
  getTodayUtcDateString,
  isAuditForbiddenError,
  isDateRangeInverted,
  parseIsoDateParts,
  toUtcDateBoundary,
} from "@/lib/audit-log-api";
import type { AuditLogEntry } from "@/types/audit-log";

function makeEntry(overrides: Partial<AuditLogEntry> = {}): AuditLogEntry {
  return {
    id: "01a24121-c4c7-75e2-b05e-e6d36bffb3ad",
    tenant_id: "11111111-1111-1111-1111-111111111111",
    actor_id: "a1111111-1111-1111-1111-111111111111",
    actor_email: "admin@alpha.manta.local",
    actor_name: "Alpha Admin",
    actor: "admin@alpha.manta.local",
    operation: "tenant.settings.updated",
    action: "tenant.settings.updated",
    entity_type: "tenant",
    entity_id: "11111111-1111-1111-1111-111111111111",
    target: "tenant:11111111-1111-1111-1111-111111111111",
    outcome: "ALLOWED",
    severity: "INFO",
    component: "api",
    trace_id: "req-trace-001",
    ip_address: "10.0.0.14",
    user_agent: "Mozilla/5.0",
    payload_before: { retention_days: 90 },
    payload_after: { retention_days: 180 },
    occurred_at: "2026-12-08T10:15:30Z",
    ...overrides,
  };
}

describe("audit-log-api helpers", () => {
  it("builds trimmed query strings and clamps limit/offset bounds", () => {
    assert.equal(buildAuditLogQueryString(), "");
    assert.equal(
      buildAuditLogQueryString({
        actor: "  admin@alpha.manta.local ",
        operation: " rbac.denied ",
        outcome: "DENIED",
        from_date: "2026-12-01T00:00:00.000Z",
        to_date: "2026-12-09T23:59:59.999Z",
        limit: 500,
        offset: -20,
      }),
      "?actor=admin%40alpha.manta.local&operation=rbac.denied&outcome=DENIED&from_date=2026-12-01T00%3A00%3A00.000Z&to_date=2026-12-09T23%3A59%3A59.999Z&limit=200&offset=0",
    );
    assert.equal(buildAuditLogQueryString({ outcome: "" }), "");
  });

  it("converts valid calendar dates to UTC bounds and detects inverted ranges", () => {
    assert.equal(
      toUtcDateBoundary("2026-12-09", "start"),
      "2026-12-09T00:00:00.000Z",
    );
    assert.equal(
      toUtcDateBoundary("2026-12-09", "end"),
      "2026-12-09T23:59:59.999Z",
    );
    assert.equal(toUtcDateBoundary("2026-02-31", "start"), undefined);
    assert.equal(toUtcDateBoundary("invalid", "end"), undefined);

    assert.equal(isDateRangeInverted("2026-12-10", "2026-12-09"), true);
    assert.equal(isDateRangeInverted("2026-12-09", "2026-12-09"), false);
    assert.equal(isDateRangeInverted("2026-12-08", "2026-12-09"), false);
  });

  it("computes deterministic dot-path payload diffs with key-order invariance", () => {
    const diff = computeAuditPayloadDiff(
      {
        name: "Tenant Alpha",
        retention_days: 90,
        legacy_flag: true,
        adr_deny_list: {
          terms: ["test"],
          version: 1,
          auto_include_tenant_identity: true,
        },
        nested: { b: 2, a: 1 },
      },
      {
        name: "Tenant Alpha",
        retention_days: 365,
        adr_deny_list: {
          terms: ["test", "secret-proj"],
          version: 1,
          auto_include_tenant_identity: true,
        },
        nested: { a: 1, b: 2 },
        new_policy: "strict",
      },
    );

    assert.equal(diff.hasAnyPayload, true);
    assert.equal(diff.addedCount, 1);
    assert.equal(diff.removedCount, 1);
    assert.equal(diff.changedCount, 2);
    assert.equal(diff.unchangedCount, 5);

    const byPath = new Map(diff.rows.map((r) => [r.path, r]));
    assert.equal(byPath.get("retention_days")?.status, "changed");
    assert.equal(byPath.get("adr_deny_list.terms")?.status, "changed");
    assert.equal(byPath.get("new_policy")?.status, "added");
    assert.equal(byPath.get("legacy_flag")?.status, "removed");
    assert.equal(byPath.get("nested.a")?.status, "unchanged");
  });

  it("handles null before/after payloads cleanly", () => {
    const deniedDiff = computeAuditPayloadDiff(null, {
      required_permissions: ["VIEW_AUDIT_LOG"],
      caller_roles: ["DEVELOPER"],
    });
    assert.equal(deniedDiff.hasAnyPayload, true);
    assert.equal(deniedDiff.addedCount, 2);
    assert.equal(deniedDiff.changedCount, 0);

    const emptyDiff = computeAuditPayloadDiff(null, null);
    assert.equal(emptyDiff.hasAnyPayload, false);
    assert.equal(emptyDiff.rows.length, 0);
  });

  it("escapes CSV cells against formula injection and RFC 4180 delimiters", () => {
    assert.equal(escapeAuditCsvCell("=CMD()"), "'=CMD()");
    assert.equal(escapeAuditCsvCell("+SUM(A1)"), "'+SUM(A1)");
    assert.equal(escapeAuditCsvCell("-1+1"), "'-1+1");
    assert.equal(escapeAuditCsvCell("@import"), "'@import");
    assert.equal(escapeAuditCsvCell('hello, "world"'), '"hello, ""world"""');

    const csv = buildAuditLogCsv([
      makeEntry({
        actor_name: "=EvilAdmin",
        payload_before: { mode: "local_only" },
        payload_after: { mode: "cloud_zdr" },
      }),
    ]);
    const lines = csv.split("\r\n");
    assert.equal(lines.length, 2);
    assert.ok(lines[0].startsWith("id,occurred_at,outcome,"));
    assert.ok(lines[1].includes("'=EvilAdmin"));
    assert.ok(lines[1].includes('"{""mode"":""cloud_zdr""}"'));

    assert.equal(
      buildAuditLogCsvFilename(new Date("2026-12-09T14:00:00Z")),
      "manta-audit-log-2026-12-09.csv",
    );
  });

  it("computes window KPI summary and timestamps", () => {
    const entries = [
      makeEntry({ id: "1", actor: "admin@alpha.io", outcome: "ALLOWED" }),
      makeEntry({ id: "2", actor: "ADMIN@alpha.io", outcome: "ALLOWED" }),
      makeEntry({ id: "3", actor: "dev@alpha.io", outcome: "DENIED" }),
    ];
    const summary = computeAuditWindowSummary(entries, 42);
    assert.deepEqual(summary, {
      totalMatching: 42,
      shownCount: 3,
      allowedInView: 2,
      deniedInView: 1,
      uniqueActorsInView: 2,
    });

    assert.equal(
      formatAuditUtcTimestamp("2026-12-09T09:05:04Z"),
      "2026-12-09 09:05:04 UTC",
    );
    assert.equal(formatAuditUtcTimestamp(null), "—");
    assert.equal(
      formatAuditRelativeTime(
        "2026-12-09T09:00:00Z",
        Date.parse("2026-12-09T09:05:00Z"),
      ),
      "5m ago",
    );
  });

  it("identifies HTTP 403 forbidden errors accurately", () => {
    assert.equal(isAuditForbiddenError(new ApiHttpError(403, "Forbidden")), true);
    assert.equal(isAuditForbiddenError(new ApiHttpError(500, "Server")), false);
    assert.equal(isAuditForbiddenError(new Error("Forbidden")), false);
  });

  it("parses ISO date parts and builds 42-cell Monday-first UTC calendar grids", () => {
    assert.deepEqual(parseIsoDateParts("2026-12-09"), {
      year: 2026,
      month: 12,
      day: 9,
    });
    assert.equal(parseIsoDateParts("2026-02-29"), null);
    assert.deepEqual(parseIsoDateParts("2024-02-29"), {
      year: 2024,
      month: 2,
      day: 29,
    });
    assert.equal(
      getTodayUtcDateString(new Date("2026-12-09T23:45:00Z")),
      "2026-12-09",
    );

    // December 2026: Dec 1 is Tuesday -> Monday-first grid starts Nov 30, 2026
    const dec2026 = buildUtcCalendarGrid(2026, 11);
    assert.equal(dec2026.length, 42);
    assert.deepEqual(dec2026[0], {
      iso: "2026-11-30",
      day: 30,
      inCurrentMonth: false,
    });
    assert.deepEqual(dec2026[1], {
      iso: "2026-12-01",
      day: 1,
      inCurrentMonth: true,
    });

    // Leap year Feb 2024 includes Feb 29 vs non-leap Feb 2026 ends Feb 28
    const feb2024 = buildUtcCalendarGrid(2024, 1);
    const feb2026 = buildUtcCalendarGrid(2026, 1);
    assert.ok(feb2024.some((c) => c.iso === "2024-02-29" && c.inCurrentMonth));
    assert.ok(!feb2026.some((c) => c.iso === "2026-02-29"));
  });
});
