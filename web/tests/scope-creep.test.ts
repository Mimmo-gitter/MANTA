import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ApiHttpError } from "@/lib/api-client";
import {
  describeStage2,
  formatTableTimestamp,
  formatUtcTime,
  formatUtcTimestamp,
  hasTableFilters,
  highlightReason,
  isScopeCreepEvent,
  kpiBadges,
  llmLabel,
  pageLabel,
  reconcileAlertSprintStates,
  shortHash,
  sprintTriggerText,
  verdictHeadline,
} from "@/lib/scope-creep";
import {
  DEFAULT_SCOPE_FILTERS,
  buildScopeAlertsQuery,
  describeReviewError,
  describeScopeError,
} from "@/lib/scope-creep-api";
import type { ScopeAlertSummary, Stage2Status } from "@/types/scope-creep";

const SUMMARY: ScopeAlertSummary = {
  total_changes: 14,
  potential_scope_changes: 5,
  critical_changes: 2,
  awaiting_review: 4,
  stage2_counts: {},
};

describe("scope creep API helpers", () => {
  it("builds the default query (active sprint, last 7 days, page 1)", () => {
    assert.equal(
      buildScopeAlertsQuery(DEFAULT_SCOPE_FILTERS),
      "sprint=active&period=7d&page=1&page_size=10",
    );
  });

  it("includes every active filter and trims/clamps the search", () => {
    const query = new URLSearchParams(
      buildScopeAlertsQuery({
        projectId: "p-1",
        sprint: "all",
        period: "30d",
        severity: "CRITICAL",
        reviewStatus: "PENDING_REVIEW",
        stage2Status: "TIMED_OUT",
        search: `  ${"x".repeat(200)}  `,
        page: 0,
      }),
    );
    assert.equal(query.get("project_id"), "p-1");
    assert.equal(query.get("sprint"), "all");
    assert.equal(query.get("severity"), "CRITICAL");
    assert.equal(query.get("review_status"), "PENDING_REVIEW");
    assert.equal(query.get("stage2_status"), "TIMED_OUT");
    assert.equal(query.get("q")?.length, 120);
    assert.equal(query.get("page"), "1");
  });

  it("formats HTTP errors like the design's error box", () => {
    const error = new ApiHttpError(
      503,
      "x",
      "ScopeDiffService timed out after 5000ms",
      "req_9f4e2a1c",
    );
    assert.deepEqual(describeScopeError(error), {
      statusLabel: "HTTP 503",
      code: "ERR_UPSTREAM_503: ScopeDiffService timed out after 5000ms (request_id: req_9f4e2a1c)",
      forbidden: false,
    });
    assert.equal(
      describeScopeError(new ApiHttpError(403, "Forbidden", "Forbidden"))
        .forbidden,
      true,
    );
    assert.equal(
      describeScopeError(new TypeError("Failed to fetch")).code,
      "ERR_NETWORK: Failed to fetch",
    );
  });

  it("explains review failures", () => {
    assert.match(describeReviewError(new ApiHttpError(403, "x")), /permission/);
    assert.match(
      describeReviewError(new ApiHttpError(404, "x")),
      /no longer exists/,
    );

    assert.equal(
      describeReviewError(
        new ApiHttpError(409, "x", "Scope alert is already resolved."),
      ),
      "This alert has already been resolved.",
    );
  });
});

describe("scope creep presentation", () => {
  it("formats timestamps in UTC", () => {
    assert.equal(formatTableTimestamp("2026-12-09T11:42:00Z"), "12-09 11:42");
    assert.equal(
      formatUtcTimestamp("2026-12-09T11:42:00+02:00"),
      "2026-12-09 09:42 UTC",
    );
    assert.equal(formatUtcTime("2026-12-09T14:28:59Z"), "14:28");
    assert.equal(formatTableTimestamp(null), "—");
    assert.equal(formatUtcTimestamp("not a date"), "—");
  });

  it("shortens content hashes", () => {
    assert.equal(shortHash("9f4e2a1c" + "0".repeat(56)), "sha256:9f4e2a1c");
    assert.equal(shortHash(null), "—");
  });

  it("describes every Stage 2 status without claiming safety for unverified ones", () => {
    const statuses: Stage2Status[] = [
      "COMPLETED",
      "NOT_TRIGGERED",
      "TIMED_OUT",
      "FAILED",
      "MALFORMED_AC",
      "EMPTY",
      "PENDING",
      "IN_PROGRESS",
    ];
    for (const status of statuses) {
      const presentation = describeStage2(status, null);
      assert.ok(presentation.badge.length > 0, status);
      if (status !== "COMPLETED")
        assert.ok(presentation.title && presentation.body, status);
    }
    assert.equal(
      describeStage2("TIMED_OUT", "PROVIDER_TIMEOUT").badge,
      "TIMED OUT",
    );
    assert.match(
      describeStage2("FAILED", "ZDR_POLICY_BLOCKED").body ?? "",
      /Zero Data Retention/,
    );
    assert.match(
      describeStage2("NOT_TRIGGERED", "OUTSIDE_ACTIVE_SPRINT").body ?? "",
      /active sprint/,
    );
  });

  it("derives KPI badges from counts", () => {
    assert.deepEqual(kpiBadges(SUMMARY, true), {
      total: { label: "LIVE", tone: "cyan" },
      potential: { label: "POSSIBLE", tone: "yellow" },
      critical: { label: "P1 RISK", tone: "red" },
      awaiting: { label: "PENDING", tone: "yellow" },
    });
    const empty = kpiBadges(
      {
        ...SUMMARY,
        potential_scope_changes: 0,
        critical_changes: 0,
        awaiting_review: 0,
      },
      false,
    );
    assert.deepEqual(empty.total, { label: "LOADED", tone: "neutral" });
    assert.deepEqual(empty.potential, { label: "NONE", tone: "neutral" });
    assert.deepEqual(empty.awaiting, { label: "CLEAR", tone: "green" });
  });

  it("labels sprints like the filter chip", () => {
    const sprints = [
      {
        id: "s1",
        name: "Sprint 42",
        state: "active",
        project_id: "p",
        start_date: null,
      },
    ];
    assert.equal(sprintTriggerText("active", sprints), "Sprint 42 (Active)");
    assert.equal(sprintTriggerText("active", []), "Active sprints");
    assert.equal(sprintTriggerText("all", sprints), "All sprints");
    assert.equal(sprintTriggerText("s1", sprints), "Sprint 42 (Active)");
  });

  it("uses the latest sprint state when filtering alert rows", () => {
    const alert = {
      id: "change-1",
      issue_id: "issue-1",
      issue_key: "SAM1-7",
      issue_title: "Create Wallet Integration",
      project_id: "project-1",
      project_name: "Billing System Dev",
      sprint_id: "sprint-2",
      sprint_name: "SAM1 Sprint 2",
      sprint_state: "future",
      changed_at: "2026-12-13T20:07:17Z",
      detected_at: "2026-12-13T20:07:17Z",
      change_types: ["numeric"],
      primary_change_type: "numeric",
      change_type_label: "Numerical boundary changed",
      verdict: "NO_SCOPE_CHANGE" as const,
      severity: "NONE" as const,
      severity_source: "LEXICAL" as const,
      semantic_severity: "NONE" as const,
      stage2_status: "FAILED" as const,
      stage2_reason_code: null,
      review_status: "NOT_REQUIRED" as const,
      reviewed_at: null,
      reviewer_name: null,
      reviewer_handle: null,
      from_version: 1,
      to_version: 2,
    };

    const [reconciled] = reconcileAlertSprintStates(
      [alert],
      [
        {
          id: "sprint-2",
          name: "SAM1 Sprint 2",
          state: "active",
          project_id: "project-1",
          start_date: null,
        },
      ],
    );
    assert.equal(alert.sprint_state, "future");
    assert.equal(reconciled.sprint_state, "active");
  });

  it("highlights removed/added AC words inside the reason", () => {
    const parts = highlightReason(
      "Replacing mandatory must with permissive may removes enforcement.",
      [{ text: "must", op: "removed" }],
      [{ text: "may", op: "added" }],
    );
    assert.deepEqual(
      parts.filter((p) => p.tone !== "plain").map((p) => [p.text, p.tone]),
      [
        ["must", "removed"],
        ["may", "added"],
      ],
    );
    assert.equal(
      parts.map((p) => p.text).join(""),
      "Replacing mandatory must with permissive may removes enforcement.",
    );
  });

  it("knows which filters belong to the table", () => {
    assert.equal(hasTableFilters(DEFAULT_SCOPE_FILTERS), false);
    assert.equal(
      hasTableFilters({ ...DEFAULT_SCOPE_FILTERS, search: "MANTA" }),
      true,
    );
    assert.equal(
      hasTableFilters({ ...DEFAULT_SCOPE_FILTERS, projectId: "p" }),
      false,
    );
  });

  it("recognizes scope creep stream events and pages", () => {
    assert.equal(isScopeCreepEvent("scope_creep.alert_raised"), true);
    assert.equal(isScopeCreepEvent("risk.detected"), false);
    assert.equal(isScopeCreepEvent(null), false);
    assert.equal(pageLabel({ page: 1, pages: 5 }), "1 / 5");
    assert.equal(pageLabel({ page: 1, pages: 0 }), "0 / 0");
  });

  it("uses the right headline and LLM label", () => {
    assert.equal(
      verdictHeadline("POSSIBLE_SCOPE_CHANGE", false),
      "POSSIBLE_SCOPE_CHANGE — Human Review Required",
    );
    assert.equal(
      verdictHeadline("POSSIBLE_SCOPE_CHANGE", true),
      "POSSIBLE_SCOPE_CHANGE — Examined by Human Reviewer",
    );
    assert.equal(llmLabel("cloud_zdr"), "ZDR LLM");
    assert.equal(llmLabel("local_only"), "Local LLM");
  });
});
