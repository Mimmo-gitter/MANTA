"use client";

import {
  computeMutationDelta,
  formatMutationPercent,
  formatVerificationDuration,
} from "@/lib/verification-api";
import { cn } from "@/lib/utils";
import type { MutationEvidenceSummary } from "@/types/verification";
import { CheckStatusPill } from "./verification-verdict-badge";

interface MutationScoreGaugeProps {
  mutation: MutationEvidenceSummary;
}

const CX = 110;
const CY = 104;
const RADIUS = 82;
const SEMI_CIRCUMFERENCE = Math.PI * RADIUS;

/** Accessible SVG semi-circle gauge plotting Tier-4 AST mutation kill-rate vs baseline threshold. */
export function MutationScoreGauge({ mutation }: MutationScoreGaugeProps) {
  const score = Math.min(1, Math.max(0, mutation.mutation_score));
  const baseline = Math.min(1, Math.max(0, mutation.baseline_mutation_score));
  const isSkipped = mutation.status.trim().toUpperCase() === "SKIPPED";

  const delta = computeMutationDelta(score, baseline);
  const strokeDashoffset = SEMI_CIRCUMFERENCE * (1 - score);

  // Angle runs from PI (left) to 0 (right) across the upper semicircle
  const thresholdAngle = Math.PI * (1 - baseline);
  const tickInnerR = RADIUS - 11;
  const tickOuterR = RADIUS + 11;
  const tx1 = CX + tickInnerR * Math.cos(thresholdAngle);
  const ty1 = CY - tickInnerR * Math.sin(thresholdAngle);
  const tx2 = CX + tickOuterR * Math.cos(thresholdAngle);
  const ty2 = CY - tickOuterR * Math.sin(thresholdAngle);

  const arcColor = isSkipped
    ? "#64748b"
    : delta.meetsBaseline
      ? "#00e599"
      : "#f87171";

  const scoreDisplay = isSkipped ? "SKIPPED" : formatMutationPercent(score);

  return (
    <section
      data-testid="mutation-score-gauge"
      aria-label="Tier 4 AST mutation score vs baseline"
      className="flex flex-col justify-between rounded-xl border border-[#292e3d] bg-[#0c111b] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.1em] text-[#8998b0]">
            TIER 4 · DIFF-TARGETED MUTATION
          </p>
          <h3 className="mt-1 text-sm font-semibold text-[#e2e8f0]">
            Kill Rate vs Baseline
          </h3>
        </div>
        <CheckStatusPill status={mutation.status} />
      </div>

      {/* Semi-Circle SVG Gauge */}
      <div className="my-4 flex flex-col items-center">
        <svg
          viewBox="0 0 220 126"
          role="img"
          aria-label={`Mutation score ${scoreDisplay}, baseline ${formatMutationPercent(baseline)}`}
          className="h-auto w-full max-w-[236px] overflow-visible"
        >
          {/* Background Track */}
          <path
            d={`M ${CX - RADIUS} ${CY} A ${RADIUS} ${RADIUS} 0 0 1 ${CX + RADIUS} ${CY}`}
            fill="none"
            stroke="#1e293b"
            strokeWidth="14"
            strokeLinecap="round"
          />

          {/* Value Arc */}
          <path
            d={`M ${CX - RADIUS} ${CY} A ${RADIUS} ${RADIUS} 0 0 1 ${CX + RADIUS} ${CY}`}
            fill="none"
            stroke={arcColor}
            strokeWidth="14"
            strokeLinecap="round"
            strokeDasharray={SEMI_CIRCUMFERENCE}
            strokeDashoffset={isSkipped ? SEMI_CIRCUMFERENCE : strokeDashoffset}
            className="transition-all duration-500"
          />

          {/* Baseline Threshold Marker */}
          <line
            x1={tx1}
            y1={ty1}
            x2={tx2}
            y2={ty2}
            stroke="#f4bd58"
            strokeWidth="2.5"
            strokeLinecap="round"
          />

          <text
            x={CX}
            y={CY - 16}
            textAnchor="middle"
            className="fill-[#e2e8f0] font-mono text-[1.5rem] font-bold"
          >
            {scoreDisplay}
          </text>
          <text
            x={CX}
            y={CY + 4}
            textAnchor="middle"
            className="fill-[#8998b0] font-mono text-[0.6875rem]"
          >
            Baseline {formatMutationPercent(baseline)}
          </text>
        </svg>

        <span
          data-testid="mutation-delta-pill"
          className={cn(
            "mt-1 max-w-full rounded border px-2.5 py-0.5 text-center font-mono text-[0.6875rem] font-semibold",
            isSkipped
              ? "border-[#293651] bg-[#182033] text-[#8998b0]"
              : delta.meetsBaseline
                ? "border-[#103c32] bg-[#103c32]/70 text-[#00e599]"
                : "border-[#f87171]/40 bg-[#f87171]/15 text-[#f87171]",
          )}
        >
          {isSkipped ? "Mutation skipped after prior stage failure" : delta.formatted}
        </span>
      </div>

      {/* Mutant Breakdown Counters */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-2">
        {[
          { label: "TOTAL", value: mutation.total_mutants, color: "text-[#e2e8f0]" },
          { label: "KILLED", value: mutation.killed_mutants, color: "text-[#00e599]" },
          {
            label: "SURVIVED",
            value: mutation.survived_mutants,
            color:
              mutation.survived_mutants > 0 ? "text-[#f87171]" : "text-[#9aa8bf]",
          },
          {
            label: "TIMED OUT",
            value: mutation.timed_out_mutants,
            color: "text-[#f4bd58]",
          },
        ].map((metric) => (
          <div
            key={metric.label}
            className="rounded-lg border border-[#1e293b] bg-[#111522] px-2.5 py-2 text-center"
          >
            <p className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#8998b0]">
              {metric.label}
            </p>
            <p className={cn("mt-0.5 font-mono text-sm font-bold", metric.color)}>
              {metric.value}
            </p>
          </div>
        ))}
      </div>

      <p className="mt-3 text-right font-mono text-[0.6875rem] text-[#69778f]">
        Tier 4 runtime: {formatVerificationDuration(mutation.duration_ms)}
      </p>
    </section>
  );
}
