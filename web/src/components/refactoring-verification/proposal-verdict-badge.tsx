"use client";

import { Clock, Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { normalizeProposalVerdict } from "@/lib/refactoring-proposals-api";
import { cn } from "@/lib/utils";
import type { ProposalVerdictStatus } from "@/types/refactoring-proposals";

interface ProposalVerdictBadgeProps {
  status?: ProposalVerdictStatus | null;
  testId?: string;
}

/** Semantic badge rendering canonical verification verdicts (UNVERIFIED / VERIFIED / FAILED). */
export function ProposalVerdictBadge({
  status,
  testId,
}: ProposalVerdictBadgeProps) {
  const verdict = normalizeProposalVerdict(status);

  if (verdict === "VERIFIED_AGAINST_DEFINED_CHECKS") {
    return (
      <span
        data-testid={testId}
        className="inline-flex max-w-full items-center gap-1.5 rounded border border-[#103c32] bg-[#103c32]/85 px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#00e599]"
      >
        <ShieldCheck className="size-3 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-all">VERIFIED_AGAINST_DEFINED_CHECKS</span>
      </span>
    );
  }

  if (verdict === "VERIFICATION_FAILED") {
    return (
      <span
        data-testid={testId}
        className="inline-flex max-w-full items-center gap-1.5 rounded border border-[#f87171]/40 bg-[#f87171]/15 px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#f87171]"
      >
        <ShieldAlert className="size-3 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-all">VERIFICATION_FAILED</span>
      </span>
    );
  }

  if (verdict === "RUNNING" || verdict === "PENDING") {
    return (
      <span
        data-testid={testId}
        className="inline-flex max-w-full items-center gap-1.5 rounded border border-[#16444c] bg-[#12313a] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#39d5e0]"
      >
        <Loader2
          className={cn("size-3 shrink-0", verdict === "RUNNING" && "animate-spin")}
          aria-hidden="true"
        />
        <span className="min-w-0 break-words">{verdict}</span>
      </span>
    );
  }

  return (
    <span
      data-testid={testId}
      className="inline-flex max-w-full items-center gap-1.5 rounded border border-[#f4bd58]/40 bg-[#382d20] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#f4bd58]"
    >
      <Clock className="size-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">UNVERIFIED</span>
    </span>
  );
}
