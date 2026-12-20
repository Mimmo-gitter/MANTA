"use client";

import Link from "next/link";
import { useId, useMemo } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Cpu,
  Layers,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import {
  GovernanceKpiCard,
  GovernancePageHeader,
} from "@/components/ui/governance-theme";
import { usePermissions } from "@/hooks/use-permissions";
import { useVerificationRunDetailQuery } from "@/hooks/use-verification";
import {
  formatShortSha,
  formatUtcTimestamp,
} from "@/lib/scip-index-api";
import {
  extractFailingDiagnostics,
  extractOrderedTierSummaries,
  extractStage0GateCards,
  extractSurvivingMutants,
  formatMutationPercent,
  formatVerificationDuration,
  isVerificationForbiddenError,
  isVerificationNotFoundError,
  normalizeVerificationVerdict,
} from "@/lib/verification-api";
import { cn } from "@/lib/utils";
import { MutationScoreGauge } from "./mutation-score-gauge";
import {
  CheckStatusPill,
  VerificationVerdictBadge,
} from "./verification-verdict-badge";

interface VerificationEvidenceMatrixProps {
  runId: string;
}

/** Architecture §9.5 Verification Evidence Matrix for a single sandbox run (/verification/[runId]). */
export function VerificationEvidenceMatrix({
  runId,
}: VerificationEvidenceMatrixProps) {
  const mutantsCaptionId = useId();
  const resultsCaptionId = useId();

  const { can } = usePermissions();
  const canView = can("VIEW_VERIFICATION_EVIDENCE");

  const runQuery = useVerificationRunDetailQuery(runId, canView);
  const detail = runQuery.data;

  const isForbidden =
    !canView ||
    (runQuery.isError && isVerificationForbiddenError(runQuery.error));
  const isNotFound =
    runQuery.isError && isVerificationNotFoundError(runQuery.error);

  const stage0Cards = useMemo(
    () => (detail ? extractStage0GateCards(detail) : []),
    [detail],
  );
  const tierCards = useMemo(
    () => (detail ? extractOrderedTierSummaries(detail) : []),
    [detail],
  );
  const survivingMutants = useMemo(
    () => (detail ? extractSurvivingMutants(detail) : []),
    [detail],
  );
  const diagnostics = useMemo(
    () => (detail ? extractFailingDiagnostics(detail) : null),
    [detail],
  );

  const verdict = detail
    ? normalizeVerificationVerdict(detail.verdict || detail.status)
    : "UNVERIFIED";
  const mutationSummary = detail?.evidence_report?.tier_4_mutation ?? null;
  const totalDurationMs =
    detail?.evidence_report?.total_duration_ms ?? detail?.duration_ms ?? null;

  return (
    <div
      data-testid="verification-evidence-matrix"
      className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8"
    >
      <GovernancePageHeader
        breadcrumbs={[
          { label: "Engineering" },
          { label: "Verification Evidence", href: "/verification" },
          { label: `Run ${runId.slice(0, 8)}` },
        ]}
        title={
          <span className="inline-flex flex-wrap items-center gap-3">
            <span>Evidence Matrix</span>
            {detail && (
              <VerificationVerdictBadge
                verdict={verdict}
                testId="matrix-header-verdict"
              />
            )}
          </span>
        }
        helpTitle="Verification Evidence Matrix"
        help={{
          summary:
            "Architecture §9.5 sandbox verification breakdown combining Stage-0 static gates, Tiers 1–3 test execution, and Tier-4 AST mutation kill-rates.",
          points: [
            {
              label: "Stage-0 Gates",
              detail:
                "Offline Ruff SAST, Mypy type check, and local CVE vulnerability scan executed in a --network none sandbox.",
            },
            {
              label: "Tiers 1–3 Execution",
              detail:
                "Diff-targeted unit tests, SCIP caller integration tests, and regression suites with quarantine tracking for flaky tests.",
            },
            {
              label: "Tier-4 Mutation Gauge",
              detail:
                "Measures mutant kill-rate against the baseline threshold (default 85%) and lists every surviving mutant for inspection.",
            },
          ],
        }}
        action={
          <div className="flex flex-wrap items-center gap-2.5">
            <Link
              href="/verification"
              data-testid="matrix-back-to-runs"
              className="inline-flex h-[36px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:text-white"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              <span>All Runs</span>
            </Link>
            {!isForbidden && (
              <button
                type="button"
                onClick={() => void runQuery.refetch()}
                disabled={runQuery.isFetching}
                data-testid="matrix-refresh-button"
                className="inline-flex h-[36px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:text-white disabled:opacity-50"
              >
                <RefreshCw
                  className={cn("size-3.5", runQuery.isFetching && "animate-spin")}
                  aria-hidden="true"
                />
                <span>Refresh</span>
              </button>
            )}
          </div>
        }
      />

      {isForbidden ? (
        <section
          role="alert"
          data-testid="verification-rbac-restricted"
          className="flex flex-col items-center rounded-xl border border-[#f87171]/40 px-8 py-12 text-center"
          style={{
            background: "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
          }}
        >
          <span className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/45 bg-[#f87171]/15 px-2.5 py-1 font-mono text-[0.6875rem] font-bold uppercase text-[#f87171]">
            <ShieldAlert className="size-3.5" aria-hidden="true" />
            <span>Permission Required · VIEW_VERIFICATION_EVIDENCE</span>
          </span>
          <h2 className="mt-3 text-[1.0625rem] font-semibold text-[#e2e8f0]">
            Verification Evidence Access Restricted
          </h2>
          <p className="mt-1.5 max-w-[560px] text-xs leading-5 text-[#cbd5e1]">
            You do not have permission or project membership to inspect this
            verification evidence report.
          </p>
          <Link
            href="/"
            className="mt-5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
          >
            Back to Overview →
          </Link>
        </section>
      ) : runQuery.isPending && !detail ? (
        <div
          data-testid="matrix-loading-skeleton"
          aria-busy="true"
          className="space-y-4"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="h-24 animate-pulse rounded-lg border border-[#1e293b] bg-[#111522]"
              />
            ))}
          </div>
          <div className="h-64 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
        </div>
      ) : isNotFound ? (
        <section
          role="alert"
          data-testid="verification-not-found"
          className="flex flex-col items-center rounded-xl border border-[#292e3d] bg-[#111522] px-8 py-12 text-center"
        >
          <span className="rounded border border-[#f4bd58]/40 bg-[#382d20] px-2.5 py-1 font-mono text-[0.6875rem] font-semibold uppercase text-[#f4bd58]">
            HTTP 404 · Run Not Found
          </span>
          <h2 className="mt-3 break-all text-base font-semibold text-[#e2e8f0]">
            Verification run {runId} could not be found
          </h2>
          <p className="mt-1 text-xs text-[#8998b0]">
            It may belong to another workspace tenant or have expired per
            retention policy.
          </p>
          <Link
            href="/verification"
            className="mt-4 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
          >
            Back to Verification Runs →
          </Link>
        </section>
      ) : runQuery.isError || !detail ? (
        <div
          role="alert"
          data-testid="matrix-error-alert"
          className="rounded-xl border border-[#f87171]/40 bg-[#111522] p-5"
        >
          <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">
            Failed to load verification evidence report
          </h2>
          <p className="mt-1 text-xs text-[#cbd5e1]">
            {runQuery.error instanceof Error
              ? runQuery.error.message
              : "Unexpected error querying verification run detail."}
          </p>
          <button
            type="button"
            onClick={() => void runQuery.refetch()}
            className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Retry</span>
          </button>
        </div>
      ) : (
        <>
          {/* Failing Stage Diagnostics Banner */}
          {diagnostics?.hasFailure && (
            <section
              role="alert"
              data-testid="verification-failure-diagnostics"
              className="rounded-xl border border-[#f87171]/45 p-5"
              style={{
                background:
                  "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
              }}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/45 bg-[#f87171]/15 px-2.5 py-0.5 font-mono text-[0.6875rem] font-bold uppercase text-[#f87171]">
                      <AlertTriangle className="size-3.5" aria-hidden="true" />
                      <span>Failing Stage Diagnostics</span>
                    </span>
                    {diagnostics.failedStage && (
                      <span
                        data-testid="diagnostics-failed-stage"
                        className="rounded border border-[#f4bd58]/40 bg-[#382d20] px-2 py-0.5 font-mono text-[0.6875rem] font-bold text-[#f4bd58]"
                      >
                        stage: {diagnostics.failedStage}
                      </span>
                    )}
                    {diagnostics.failureCode && (
                      <span
                        data-testid="diagnostics-failure-code"
                        className="rounded border border-[#f87171]/35 bg-[#111522] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-[#fca5a5]"
                      >
                        code: {diagnostics.failureCode}
                      </span>
                    )}
                  </div>

                  {diagnostics.summary && (
                    <p className="text-xs leading-5 text-[#e2e8f0]">
                      {diagnostics.summary}
                    </p>
                  )}
                </div>

                <span className="font-mono text-[0.6875rem] text-[#fca5a5]">
                  exit code: {detail.exit_code ?? 1}
                </span>
              </div>

              {diagnostics.failedChecks.length > 0 && (
                <div className="mt-3 space-y-1.5 rounded-lg border border-[#f87171]/25 bg-[#0c111b] p-3">
                  <p className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#fca5a5]">
                    Failed Gate / Tier Messages
                  </p>
                  <ul className="space-y-1 font-mono text-[0.6875rem] text-[#cbd5e1]">
                    {diagnostics.failedChecks.map((check) => (
                      <li key={check.id} className="break-words">
                        <span className="text-[#f87171]">{check.test_name}</span>
                        {check.failure_message ? `: ${check.failure_message}` : ""}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(diagnostics.stderrTail || diagnostics.stdoutTail) && (
                <div className="mt-3 space-y-2">
                  {diagnostics.stderrTail && (
                    <div className="overflow-hidden rounded-lg border border-[#f87171]/30 bg-[#0c111b]">
                      <div className="flex items-center gap-1.5 border-b border-[#1e293b] bg-[#151a28] px-3 py-1.5 font-mono text-[0.6875rem] font-semibold uppercase text-[#fca5a5]">
                        <Terminal className="size-3" aria-hidden="true" />
                        <span>Sandbox stderr tail</span>
                      </div>
                      <pre className="max-h-40 overflow-auto p-3 font-mono text-[0.6875rem] whitespace-pre-wrap text-[#fecaca]">
                        {diagnostics.stderrTail}
                      </pre>
                    </div>
                  )}
                  {diagnostics.stdoutTail && (
                    <div className="overflow-hidden rounded-lg border border-[#292e3d] bg-[#0c111b]">
                      <div className="flex items-center gap-1.5 border-b border-[#1e293b] bg-[#151a28] px-3 py-1.5 font-mono text-[0.6875rem] font-semibold uppercase text-[#9aa8bf]">
                        <Terminal className="size-3" aria-hidden="true" />
                        <span>Sandbox stdout tail</span>
                      </div>
                      <pre className="max-h-40 overflow-auto p-3 font-mono text-[0.6875rem] whitespace-pre-wrap text-[#cbd5e1]">
                        {diagnostics.stdoutTail}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 4-Card KPI Strip */}
          <section
            aria-label="Verification run summary KPIs"
            data-testid="matrix-kpi-strip"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
          >
            <GovernanceKpiCard
              tone={
                verdict === "VERIFIED_AGAINST_DEFINED_CHECKS"
                  ? "mint"
                  : verdict === "VERIFICATION_FAILED"
                    ? "red"
                    : "amber"
              }
              label="CANONICAL VERDICT"
              badge={detail.kind.toUpperCase()}
              compactValue
              valueTestId="matrix-kpi-verdict"
              value={
                <span title={verdict} className="block break-all">
                  {verdict}
                </span>
              }
              valueColor={
                verdict === "VERIFIED_AGAINST_DEFINED_CHECKS"
                  ? "#00e599"
                  : verdict === "VERIFICATION_FAILED"
                    ? "#f87171"
                    : "#f4bd58"
              }
              description={
                detail.completed_at
                  ? `Completed ${formatUtcTimestamp(detail.completed_at)}`
                  : `Created ${formatUtcTimestamp(detail.created_at)}`
              }
            />

            <GovernanceKpiCard
              tone="slate"
              label="COMMIT SHA"
              badge="GIT PARITY"
              compactValue
              valueTestId="matrix-kpi-commit"
              value={formatShortSha(
                detail.evidence_report?.commit_sha ?? detail.commit_sha,
                12,
              )}
              description={`Run #${detail.run_index} · ${detail.sandbox_runtime ?? "runsc"}`}
            />

            <GovernanceKpiCard
              tone="slate"
              label="PIPELINE DURATION"
              badge="SANDBOX"
              valueTestId="matrix-kpi-duration"
              value={formatVerificationDuration(totalDurationMs)}
              description={`Exit code ${detail.exit_code ?? "—"}`}
            />

            <GovernanceKpiCard
              tone={
                !mutationSummary
                  ? "slate"
                  : mutationSummary.passed
                    ? "mint"
                    : mutationSummary.status.toUpperCase() === "SKIPPED"
                      ? "slate"
                      : "red"
              }
              label="MUTATION SCORE"
              badge={
                mutationSummary
                  ? `BASE ${formatMutationPercent(mutationSummary.baseline_mutation_score)}`
                  : "TIER 4"
              }
              valueTestId="matrix-kpi-mutation"
              value={
                mutationSummary
                  ? mutationSummary.status.toUpperCase() === "SKIPPED"
                    ? "SKIPPED"
                    : formatMutationPercent(mutationSummary.mutation_score)
                  : "—"
              }
              description={
                mutationSummary
                  ? `${mutationSummary.killed_mutants}/${mutationSummary.total_mutants} killed · ${mutationSummary.survived_mutants} survived`
                  : "No mutation report attached"
              }
            />
          </section>

          {/* Stage-0 Static / Type / CVE Cards */}
          <section
            aria-label="Stage-0 offline static gates"
            data-testid="verification-stage0-section"
            className="rounded-xl border border-[#292e3d] bg-[#111522] p-5"
          >
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <ShieldCheck
                  className="size-4 text-[#00e599]"
                  aria-hidden="true"
                />
                <h2 className="text-base font-semibold text-[#e2e8f0]">
                  Stage-0 Offline Static Gates
                </h2>
              </div>
              {detail.evidence_report?.stage0 && (
                <span className="font-mono text-[0.6875rem] text-[#9aa8bf]">
                  Stage-0 total:{" "}
                  {formatVerificationDuration(
                    detail.evidence_report.stage0.duration_ms,
                  )}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              {stage0Cards.map((gate) => (
                <article
                  key={gate.key}
                  data-testid={`stage0-card-${gate.key}`}
                  className={cn(
                    "rounded-lg border bg-[#0c111b] p-4",
                    gate.status.toUpperCase() === "FAILED"
                      ? "border-[#f87171]/40"
                      : "border-[#252d3d]",
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#8998b0]">
                        {gate.category}
                      </p>
                      <h3 className="mt-1 text-sm font-semibold text-[#e2e8f0]">
                        {gate.label}
                      </h3>
                    </div>
                    <CheckStatusPill
                      status={gate.status}
                      testId={`stage0-status-${gate.key}`}
                    />
                  </div>

                  <div className="mt-3 flex items-center justify-between font-mono text-[0.6875rem] text-[#9aa8bf]">
                    <span>
                      Findings:{" "}
                      <strong
                        className={
                          gate.findingsCount > 0
                            ? "text-[#f87171]"
                            : "text-[#00e599]"
                        }
                      >
                        {gate.findingsCount}
                      </strong>
                    </span>
                    <span>
                      {gate.durationMs !== null
                        ? formatVerificationDuration(gate.durationMs)
                        : "—"}
                    </span>
                  </div>

                  {gate.failureMessage && (
                    <pre className="mt-3 max-h-24 overflow-auto rounded border border-[#f87171]/25 bg-[#111522] p-2 font-mono text-[0.6875rem] whitespace-pre-wrap text-[#fecaca]">
                      {gate.failureMessage}
                    </pre>
                  )}
                </article>
              ))}
            </div>
          </section>

          {/* Tiers 1-3 Pass/Fail Breakdown */}
          <section
            aria-label="Tiers 1 to 3 test execution breakdown"
            data-testid="verification-tiers-section"
            className="rounded-xl border border-[#292e3d] bg-[#111522] p-5"
          >
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <Layers className="size-4 text-[#39d5e0]" aria-hidden="true" />
                <h2 className="text-base font-semibold text-[#e2e8f0]">
                  Tiers 1–3 Sandbox Test Breakdown
                </h2>
              </div>
              <span className="font-mono text-[0.6875rem] text-[#8998b0]">
                AST-diff + SCIP call-graph selection &amp; quarantine gating
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
              {tierCards.map(({ key, label, subtitle, summary, failureMessage }) => {
                const total = Math.max(
                  1,
                  summary.passed + summary.failed + summary.skipped,
                );
                const passedPct = (summary.passed / total) * 100;
                const failedPct = (summary.failed / total) * 100;

                return (
                  <article
                    key={key}
                    data-testid={`tier-card-${key}`}
                    className={cn(
                      "flex flex-col justify-between rounded-lg border bg-[#0c111b] p-4",
                      summary.status.toUpperCase() === "FAILED"
                        ? "border-[#f87171]/40"
                        : "border-[#252d3d]",
                    )}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h3 className="text-sm font-semibold text-[#e2e8f0]">
                            {label}
                          </h3>
                          <p className="mt-0.5 text-[0.6875rem] text-[#8998b0]">
                            {subtitle}
                          </p>
                        </div>
                        <CheckStatusPill
                          status={summary.status}
                          testId={`tier-status-${key}`}
                        />
                      </div>

                      {/* Progress Bar */}
                      <div
                        aria-hidden="true"
                        className="mt-3 flex h-1.5 w-full overflow-hidden rounded-full bg-[#1e293b]"
                      >
                        {passedPct > 0 && (
                          <div
                            className="bg-[#00e599]"
                            style={{ width: `${passedPct}%` }}
                          />
                        )}
                        {failedPct > 0 && (
                          <div
                            className="bg-[#f87171]"
                            style={{ width: `${failedPct}%` }}
                          />
                        )}
                      </div>

                      <div className="mt-2.5 grid grid-cols-4 gap-1.5 font-mono text-[0.6875rem]">
                        <div>
                          <span className="block text-[#69778f]">EXEC</span>
                          <span className="font-semibold text-[#e2e8f0]">
                            {summary.executed}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[#69778f]">PASS</span>
                          <span className="font-semibold text-[#00e599]">
                            {summary.passed}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[#69778f]">FAIL</span>
                          <span
                            className={cn(
                              "font-semibold",
                              summary.failed > 0
                                ? "text-[#f87171]"
                                : "text-[#9aa8bf]",
                            )}
                          >
                            {summary.failed}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[#69778f]">SKIP</span>
                          <span className="font-semibold text-[#8998b0]">
                            {summary.skipped}
                          </span>
                        </div>
                      </div>

                      {summary.selected_tests.length > 0 && (
                        <details className="mt-3 rounded border border-[#1e293b] bg-[#111522] p-2">
                          <summary
                            title={summary.selected_tests.join(", ")}
                            className="cursor-pointer font-mono text-[0.6875rem] uppercase text-[#69778f] hover:text-[#cbd5e1]"
                          >
                            Selected Targets ({summary.selected_tests.length})
                          </summary>
                          <p
                            title={summary.selected_tests.join(", ")}
                            className="mt-1 break-all font-mono text-[0.6875rem] text-[#cbd5e1]"
                          >
                            {summary.selected_tests.join(", ")}
                          </p>
                        </details>
                      )}

                      {summary.flaky_quarantined.length > 0 && (
                        <details
                          open
                          data-testid={`tier-quarantined-${key}`}
                          className="mt-2.5 rounded border border-[#f4bd58]/35 bg-[#382d20]/60 p-2"
                        >
                          <summary
                            title={summary.flaky_quarantined.join(", ")}
                            className="cursor-pointer font-mono text-[0.6875rem] font-bold uppercase text-[#f4bd58]"
                          >
                            Flaky Quarantined ({summary.flaky_quarantined.length})
                          </summary>
                          <p
                            title={summary.flaky_quarantined.join(", ")}
                            className="mt-0.5 break-all font-mono text-[0.6875rem] text-[#fde68a]"
                          >
                            {summary.flaky_quarantined.join(", ")}
                          </p>
                        </details>
                      )}

                      {failureMessage && (
                        <pre className="mt-2.5 max-h-24 overflow-auto rounded border border-[#f87171]/25 bg-[#111522] p-2 font-mono text-[0.6875rem] whitespace-pre-wrap text-[#fecaca]">
                          {failureMessage}
                        </pre>
                      )}
                    </div>

                    <p className="mt-3 text-right font-mono text-[0.6875rem] text-[#69778f]">
                      Duration: {formatVerificationDuration(summary.duration_ms)}
                    </p>
                  </article>
                );
              })}
            </div>
          </section>

          {/* Tier-4 Mutation Gauge & Surviving Mutants Table */}
          <section
            aria-label="Tier 4 AST mutation score and surviving mutants"
            data-testid="verification-mutation-section"
            className="grid grid-cols-1 gap-4 xl:grid-cols-[360px_minmax(0,1fr)]"
          >
            {mutationSummary ? (
              <MutationScoreGauge mutation={mutationSummary} />
            ) : (
              <div className="flex items-center justify-center rounded-xl border border-[#292e3d] bg-[#0c111b] p-6 text-center text-xs text-[#8998b0]">
                Tier-4 AST mutation telemetry unavailable for this run.
              </div>
            )}

            <section className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
              <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] bg-[#151a28] px-4 py-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#e2e8f0]">
                    Surviving Mutants
                  </h2>
                  <p className="text-[0.6875rem] text-[#8998b0]">
                    AST mutations not killed by covering regression tests
                  </p>
                </div>
                <span className="rounded border border-[#293651] bg-[#0c111b] px-2.5 py-0.5 font-mono text-[0.6875rem] text-[#9aa8bf]">
                  {survivingMutants.length} logged
                </span>
              </header>

              {survivingMutants.length === 0 ? (
                <div
                  data-testid="surviving-mutants-empty"
                  className="px-6 py-10 text-center text-xs text-[#8998b0]"
                >
                  {mutationSummary && mutationSummary.survived_mutants > 0
                    ? `${mutationSummary.survived_mutants} surviving mutants counted; detailed per-mutant AST diffs were omitted from the summary payload.`
                    : "Zero surviving mutants recorded — test assertions killed all generated mutants."}
                </div>
              ) : (
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={mutantsCaptionId}
                  className="max-h-[360px] overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                >
                  <table
                    data-testid="verification-surviving-mutants-table"
                    className="w-full min-w-[680px] border-separate border-spacing-0 text-left"
                  >
                    <caption id={mutantsCaptionId} className="sr-only">
                      Surviving AST mutants in verification run
                    </caption>
                    <thead className="sticky top-0 z-10 bg-[#151a28]">
                      <tr className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#8998b0]">
                        <th scope="col" className="border-b border-[#292e3d] px-4 py-2.5">
                          Mutant / Location
                        </th>
                        <th scope="col" className="border-b border-[#292e3d] px-4 py-2.5">
                          Operator
                        </th>
                        <th scope="col" className="border-b border-[#292e3d] px-4 py-2.5">
                          Original → Mutated
                        </th>
                        <th scope="col" className="border-b border-[#292e3d] px-4 py-2.5">
                          Coverage
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {survivingMutants.map((mutant) => (
                        <tr
                          key={mutant.mutant_id}
                          data-testid={`surviving-mutant-row-${mutant.mutant_id}`}
                          className="hover:bg-[#191e2b]"
                        >
                          <td className="border-b border-[#1e293b] px-4 py-3 align-top">
                            <p className="font-mono text-xs font-semibold text-[#e2e8f0]">
                              {mutant.file_path}:{mutant.line}
                            </p>
                            <p className="mt-0.5 font-mono text-[0.6875rem] text-[#69778f]">
                              {mutant.mutant_id}
                            </p>
                          </td>
                          <td className="border-b border-[#1e293b] px-4 py-3 align-top">
                            <code className="rounded border border-[#292e3d] bg-[#0c111b] px-2 py-0.5 font-mono text-[0.6875rem] text-[#36d5df]">
                              {mutant.operator}
                            </code>
                          </td>
                          <td className="border-b border-[#1e293b] px-4 py-3 align-top font-mono text-[0.6875rem]">
                            <div className="space-y-1">
                              <p className="text-[#00e599]">
                                - {mutant.original_code}
                              </p>
                              <p className="text-[#f87171]">
                                + {mutant.mutated_code}
                              </p>
                            </div>
                          </td>
                          <td className="border-b border-[#1e293b] px-4 py-3 align-top font-mono text-[0.6875rem]">
                            {mutant.uncovered ? (
                              <span className="rounded border border-[#f4bd58]/40 bg-[#382d20] px-2 py-0.5 text-[0.6875rem] font-bold uppercase text-[#f4bd58]">
                                UNCOVERED
                              </span>
                            ) : mutant.covering_tests.length > 0 ? (
                              <span className="text-[#9aa8bf]">
                                {mutant.covering_tests.join(", ")}
                              </span>
                            ) : (
                              <span className="text-[#69778f]">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </section>

          {/* Confinement Receipt & Per-Check Results Table */}
          <section className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] bg-[#151a28] px-4 py-3">
              <div className="flex items-center gap-2">
                <Cpu className="size-4 text-[#00e599]" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-[#e2e8f0]">
                  Sandbox Confinement &amp; Per-Stage Check Ledger
                </h2>
              </div>
              <span className="max-w-full break-all font-mono text-[0.6875rem] text-[#8998b0] sm:truncate sm:break-normal">
                runtime: {detail.sandbox_runtime ?? "runsc"} · image:{" "}
                {detail.sandbox_image_digest ?? "digest-pinned"}
              </span>
            </header>

            {detail.results.length === 0 ? (
              <p className="px-4 py-6 text-center text-xs text-[#8998b0]">
                No individual check rows recorded for this run.
              </p>
            ) : (
              <div
                tabIndex={0}
                role="region"
                aria-labelledby={resultsCaptionId}
                className="max-h-[320px] overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <table
                  data-testid="verification-results-table"
                  className="w-full min-w-[680px] border-separate border-spacing-0 text-left"
                >
                  <caption id={resultsCaptionId} className="sr-only">
                    Individual Stage-0 and Tier check outcomes
                  </caption>
                  <thead className="sticky top-0 z-10 bg-[#151a28]">
                    <tr className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#8998b0]">
                      <th scope="col" className="border-b border-[#292e3d] px-4 py-2.5">
                        Check Name
                      </th>
                      <th scope="col" className="border-b border-[#292e3d] px-4 py-2.5">
                        Status
                      </th>
                      <th scope="col" className="border-b border-[#292e3d] px-4 py-2.5">
                        Duration
                      </th>
                      <th scope="col" className="border-b border-[#292e3d] px-4 py-2.5">
                        Diagnostic Detail
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.results.map((row) => (
                      <tr key={row.id} className="hover:bg-[#191e2b]">
                        <td className="border-b border-[#1e293b] px-4 py-2.5 font-mono text-xs text-[#e2e8f0]">
                          {row.test_name}
                        </td>
                        <td className="border-b border-[#1e293b] px-4 py-2.5">
                          <CheckStatusPill status={row.status} />
                        </td>
                        <td className="border-b border-[#1e293b] px-4 py-2.5 font-mono text-xs text-[#9aa8bf]">
                          {formatVerificationDuration(row.duration_ms)}
                        </td>
                        <td className="max-w-[420px] border-b border-[#1e293b] px-4 py-2.5 font-mono text-[0.6875rem] text-[#9aa8bf]">
                          {row.failure_message ? (
                            <details>
                              <summary
                                title={row.failure_message}
                                className="max-w-[380px] cursor-pointer truncate hover:text-[#cbd5e1]"
                              >
                                {row.failure_message}
                              </summary>
                              <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-[#292e3d] bg-[#0c111b] p-2 text-[0.6875rem] text-[#fecaca]">
                                {row.failure_message}
                              </pre>
                            </details>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
