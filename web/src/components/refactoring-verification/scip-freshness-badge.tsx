"use client";

import { cn } from "@/lib/utils";
import type { ScipFreshness } from "@/types/scip-index";

const BADGE_CLASS_MAP: Record<ScipFreshness, string> = {
  FRESH: "border-[#00e599]/35 bg-[#103c32] text-[#00e599]",
  STALE: "border-[#f4bd58]/40 bg-[#382d20] text-[#f4bd58]",
  MISSING: "border-[#f87171]/40 bg-[#2b151c] text-[#f87171]",
};

export function ScipFreshnessBadge({
  freshness,
  testId,
}: {
  freshness: ScipFreshness;
  testId?: string;
}) {
  return (
    <span
      data-testid={testId}
      className={cn(
        "inline-flex items-center rounded border px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em]",
        BADGE_CLASS_MAP[freshness],
      )}
    >
      {freshness}
    </span>
  );
}
