"use client";

import { ShieldAlert, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AuditOutcome, AuditSeverity } from "@/types/audit-log";

interface AuditOutcomeBadgeProps {
  outcome: AuditOutcome;
  testId?: string;
}

/** Semantic ALLOWED / DENIED authorization badge for security audit entries. */
export function AuditOutcomeBadge({ outcome, testId }: AuditOutcomeBadgeProps) {
  const isDenied = outcome === "DENIED";

  return (
    <span
      data-testid={testId}
      className={cn(
        "inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em]",
        isDenied
          ? "border-[#f87171]/40 bg-[#f87171]/15 text-[#f87171]"
          : "border-[#103c32] bg-[#103c32]/80 text-[#00e599]",
      )}
    >
      {isDenied ? (
        <ShieldAlert className="size-3 shrink-0" aria-hidden="true" />
      ) : (
        <ShieldCheck className="size-3 shrink-0" aria-hidden="true" />
      )}
      <span>{outcome}</span>
    </span>
  );
}

/** Severity pill for INFO / WARNING / CRITICAL audit events. */
export function AuditSeverityBadge({ severity }: { severity: AuditSeverity }) {
  const normalized = severity.toUpperCase();
  const toneClass =
    normalized === "CRITICAL"
      ? "border-[#f87171]/40 bg-[#f87171]/15 text-[#f87171]"
      : normalized === "WARNING"
        ? "border-[#f4bd58]/40 bg-[#382d20] text-[#f4bd58]"
        : "border-[#293651] bg-[#182033] text-[#9aa8bf]";

  return (
    <span
      className={cn(
        "inline-flex items-center rounded border px-2 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.04em]",
        toneClass,
      )}
    >
      {normalized}
    </span>
  );
}
