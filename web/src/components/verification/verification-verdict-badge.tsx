"use client";

import {
  CheckCircle2,
  Clock,
  Loader2,
  MinusCircle,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { normalizeVerificationVerdict } from "@/lib/verification-api";
import { cn } from "@/lib/utils";
import type { VerificationVerdict } from "@/types/verification";

interface VerificationVerdictBadgeProps {
  verdict?: VerificationVerdict | string | null;
  testId?: string;
}

/** Semantic pill for canonical UNVERIFIED / VERIFIED_AGAINST_DEFINED_CHECKS / VERIFICATION_FAILED verdicts. */
export function VerificationVerdictBadge({
  verdict,
  testId,
}: VerificationVerdictBadgeProps) {
  const normalized = normalizeVerificationVerdict(verdict);

  if (normalized === "VERIFIED_AGAINST_DEFINED_CHECKS") {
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

  if (normalized === "VERIFICATION_FAILED") {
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

/** Compact status pill for individual Stage-0 gates, Tiers 1-4, and TestResult rows. */
export function CheckStatusPill({
  status,
  testId,
}: {
  status?: string | null;
  testId?: string;
}) {
  const norm = (status ?? "PENDING").trim().toUpperCase();

  if (norm === "PASSED" || norm === "VERIFIED_AGAINST_DEFINED_CHECKS") {
    return (
      <span
        data-testid={testId}
        className="inline-flex items-center gap-1 rounded border border-[#103c32] bg-[#103c32]/80 px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase text-[#00e599]"
      >
        <CheckCircle2 className="size-3 shrink-0" aria-hidden="true" />
        <span>PASSED</span>
      </span>
    );
  }

  if (norm === "FAILED" || norm === "ERROR" || norm === "VERIFICATION_FAILED") {
    return (
      <span
        data-testid={testId}
        className="inline-flex items-center gap-1 rounded border border-[#f87171]/40 bg-[#f87171]/15 px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase text-[#f87171]"
      >
        <XCircle className="size-3 shrink-0" aria-hidden="true" />
        <span>{norm === "ERROR" ? "ERROR" : "FAILED"}</span>
      </span>
    );
  }

  if (norm === "SKIPPED") {
    return (
      <span
        data-testid={testId}
        className="inline-flex items-center gap-1 rounded border border-[#293651] bg-[#182033] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase text-[#8998b0]"
      >
        <MinusCircle className="size-3 shrink-0" aria-hidden="true" />
        <span>SKIPPED</span>
      </span>
    );
  }

  return (
    <span
      data-testid={testId}
      className="inline-flex items-center gap-1 rounded border border-[#16444c] bg-[#12313a] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase text-[#39d5e0]"
    >
      <Loader2
        className={cn("size-3 shrink-0", norm === "RUNNING" && "animate-spin")}
        aria-hidden="true"
      />
      <span>{norm}</span>
    </span>
  );
}
