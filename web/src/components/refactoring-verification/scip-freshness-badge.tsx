"use client";

import { cn } from "@/lib/utils";
import type { ScipFreshness } from "@/types/scip-index";

const BADGE_CLASS_MAP: Record<ScipFreshness, string> = {
  FRESH: "border-[#00e599]/45 bg-[#00e599]/15 text-[#00e599]",
  STALE: "border-[#fbbf24]/45 bg-[#fbbf24]/15 text-[#fbbf24]",
  MISSING: "border-[#ef4444]/45 bg-[#ef4444]/15 text-[#ef4444]",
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
        "inline-flex items-center rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.04em]",
        BADGE_CLASS_MAP[freshness],
      )}
    >
      {freshness}
    </span>
  );
}
