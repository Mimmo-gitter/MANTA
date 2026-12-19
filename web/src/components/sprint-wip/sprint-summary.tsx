"use client";

import {
  CalendarDays,
  ShieldAlert,
  TrendingUp,
  TrendingDown,
  Minus,
} from "lucide-react";

interface SprintSummaryProps {
  variance: string;
  varianceValue?: number | null;
  completionDetail: string;
  blocked: number;
  completion: string;
  completionNote: string;
  status: "healthy" | "warning" | "critical";
}

export function SprintSummary({
  variance,
  varianceValue,
  blocked,
  completion,
  completionNote,
  completionDetail,
  status,
}: SprintSummaryProps) {
  const isCritical = status === "critical";
  const hasVariance = typeof varianceValue === "number";
  const isAheadOfPace = hasVariance && varianceValue < -8;
  const isBehindPace = hasVariance && varianceValue > 8;

  const VarianceIcon = !hasVariance
    ? Minus
    : varianceValue < 0
      ? TrendingDown
      : varianceValue > 0
        ? TrendingUp
        : Minus;

  const varianceColor = !hasVariance
    ? "text-[#e4eaf3]"
    : isBehindPace
      ? isCritical
        ? "text-[#ff7b83]"
        : "text-[#f6c453]"
      : "text-[#43e0ae]";

  const varianceBadge = !hasVariance
    ? "No data"
    : isAheadOfPace
      ? "Ahead of pace"
      : isBehindPace
        ? isCritical
          ? "Critical"
          : "Behind pace"
        : "Nominal";

  const completionTone =
    completionNote === "On Target"
      ? "text-[#43e0ae]"
      : completionNote === "Behind Deadline"
        ? "text-[#ff7b83]"
        : "text-[#e4eaf3]";

  const completionBadgeTone =
    completionNote === "On Target"
      ? "text-[#43e0ae]"
      : completionNote === "Behind Deadline"
        ? "text-[#ff7b83]"
        : "text-[#aab7c9]";

  const metrics = [
    {
      label: "Backlog delta",
      value: variance,
      badge: varianceBadge,
      note: !hasVariance
        ? "No burndown delta recorded yet."
        : isAheadOfPace
          ? "Ahead of the ideal burndown trajectory."
          : isBehindPace
            ? "Remaining work is above the ideal trajectory."
            : "Current pace within ±8 SP tolerance.",
      tone: varianceColor,
      badgeTone: varianceColor,
      icon: <VarianceIcon className="size-3.5" />,
    },
    {
      label: "Blocked issues",
      value: String(blocked),
      badge: blocked > 0 ? "Needs attention" : "Nominal",
      note: "Issues requiring attention.",
      tone: blocked > 0 ? "text-[#f6c453]" : "text-[#e4eaf3]",
      badgeTone: blocked > 0 ? "text-[#f6c453]" : "text-[#43e0ae]",
      icon: <ShieldAlert className="size-3" />,
    },
    {
      label: "Estimated sprint completion",
      value: completion,
      badge: completionNote,
      note: completionDetail,
      tone: completionTone,
      badgeTone: completionBadgeTone,
      icon: <CalendarDays className="size-3" />,
    },
  ];

  return (
    <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
      {metrics.map((metric) => (
        <div
          key={metric.label}
          className="min-w-0 rounded-md border border-[#1c2533] bg-[#151c28] px-4 py-3.5"
        >
          <div className="mb-2 flex min-h-[24px] items-start gap-1.5 text-[#84918e]">
            {metric.icon}
            <span className="min-h-[24px] font-mono text-[0.6875rem] font-medium uppercase leading-3 tracking-[0.12em]">
              {metric.label}
            </span>
          </div>

          <div className="flex min-h-[30px] flex-wrap items-baseline gap-2">
            <span
              className={`text-[1.5rem] font-semibold leading-none tracking-tight ${metric.tone}`}
            >
              {metric.value}
            </span>

            <span
              className={`text-[0.6875rem] font-mono font-medium ${metric.badgeTone}`}
            >
              {metric.badge}
            </span>
          </div>

          <p className="mt-2 min-h-[36px] text-xs leading-relaxed text-[#9aa5a8]">
            {metric.note}
          </p>
        </div>
      ))}
    </div>
  );
}
