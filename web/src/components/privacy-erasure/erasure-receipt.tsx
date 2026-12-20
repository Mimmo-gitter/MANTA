"use client";

import {
  AlertCircle,
  BadgeCheck,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  History,
  TriangleAlert,
} from "lucide-react";
import { formatAuditUtcTimestamp } from "@/lib/audit-log-api";
import { buildErasureReceipt, getPseudonymShortRef } from "@/lib/contributors-api";
import { cn } from "@/lib/utils";
import type {
  AnonymizeContributorResponse,
  ErasureErrorInfo,
  ErasureOutcomeTone,
  ErasureReceiptStep,
} from "@/types/contributors";
import { MetaField, PanelCard, Pill, StepStateBadge, type PillTone } from "./privacy-primitives";

export const RECEIPT_TONE_BADGE: Record<ErasureOutcomeTone, { label: string; tone: PillTone }> = {
  completed: { label: "Completed", tone: "mint" },
  attention_queued: { label: "Queued", tone: "amber" },
  attention_incomplete: { label: "Requires Attention", tone: "red" },
  already_erased: { label: "Previously Erased", tone: "slate" },
};

const BANNER_STYLES: Record<ErasureOutcomeTone, { box: string; title: string; icon: string }> = {
  completed: {
    box: "border-[#00e599]/45 bg-[#0d2a24]",
    title: "Erasure Completed",
    icon: "text-[#00e599]",
  },
  attention_queued: {
    box: "border-[#fbbf24]/55 bg-[#2a2310]",
    title: "KMS Temporarily Unavailable",
    icon: "text-[#fbbf24]",
  },
  attention_incomplete: {
    box: "border-[#f87171]/55 bg-[#2a1418]",
    title: "Erasure Requires Attention",
    icon: "text-[#f87171]",
  },
  already_erased: {
    box: "border-[#38bdf8]/40 bg-[#0f2230]",
    title: "Contributor Already Erased",
    icon: "text-[#38bdf8]",
  },
};

function BannerIcon({ tone }: { tone: ErasureOutcomeTone }) {
  const className = cn("mt-0.5 size-5 shrink-0", BANNER_STYLES[tone].icon);
  if (tone === "completed") return <BadgeCheck className={className} aria-hidden="true" />;
  if (tone === "already_erased") return <History className={className} aria-hidden="true" />;
  return <TriangleAlert className={className} aria-hidden="true" />;
}

function StepIcon({ step }: { step: ErasureReceiptStep }) {
  const base = "mt-0.5 size-[18px] shrink-0";
  switch (step.state) {
    case "completed":
      return <CircleCheck className={cn(base, "text-[#00e599]")} aria-hidden="true" />;
    case "queued":
      return <Clock className={cn(base, "text-[#fbbf24]")} aria-hidden="true" />;
    case "not_completed":
    case "failed":
      return <CircleX className={cn(base, "text-[#f87171]")} aria-hidden="true" />;
    default:
      return <CircleDashed className={cn(base, "text-[#64748b]")} aria-hidden="true" />;
  }
}

function bannerBody(tone: ErasureOutcomeTone, reembedQueued: number): React.ReactNode {
  switch (tone) {
    case "completed":
      return (
        <>
          Contributor personal data has been erased within the active tenant scope.
          {reembedQueued > 0 && (
            <span className="mt-1.5 block text-[#fbbf24]">
              ADR re-indexing is queued and will complete asynchronously.
            </span>
          )}
        </>
      );
    case "attention_queued":
      return (
        <>
          Salt destruction has been queued and will execute when the KMS vault is available again.
          <span className="mt-1.5 block font-medium text-[#fbbf24]">
            Salt destruction has NOT yet completed. Identity linkage is not yet cryptographically
            severed.
          </span>
        </>
      );
    case "attention_incomplete":
      return (
        <>
          One or more mandatory steps did not complete according to the server receipt. Review the
          operations below and escalate to platform operations.
        </>
      );
    case "already_erased":
      return (
        <>
          This contributor was erased previously. No new erasure operations were executed by this
          request.
        </>
      );
  }
}

interface ErasureReceiptProps {
  response: AnonymizeContributorResponse;
  tenantLabel: string;
}

/** Receipt view built only from the POST /compliance/anonymize-contributor response. */
export function ErasureReceipt({ response, tenantLabel }: ErasureReceiptProps) {
  const receipt = buildErasureReceipt(response);
  const banner = BANNER_STYLES[receipt.tone];
  const totalSteps = receipt.steps.length;

  return (
    <div className="space-y-4" data-testid="erasure-receipt" data-tone={receipt.tone}>
      <div
        role="status"
        className={cn("flex gap-3 rounded-xl border px-4 py-3.5", banner.box)}
      >
        <BannerIcon tone={receipt.tone} />
        <div className="min-w-0 text-[0.8125rem] leading-5 text-[#cbd5e1]">
          <p className="font-semibold text-[#f1f5f9]">{banner.title}</p>
          <p className="mt-0.5">{bannerBody(receipt.tone, response.reembed_jobs_queued)}</p>
        </div>
      </div>

      <PanelCard>
        <dl className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2">
          <MetaField label="Contributor Pseudonym">
            <span className="font-mono text-[0.78125rem]" title={response.pseudonym_id}>
              #{getPseudonymShortRef(response.pseudonym_id)}
            </span>
          </MetaField>
          <MetaField label="Tenant">
            <span className="font-mono text-[0.78125rem]">{tenantLabel}</span>
          </MetaField>
          <MetaField label="Erased At">
            <span className="font-mono text-[0.78125rem]">
              {formatAuditUtcTimestamp(response.erased_at)}
            </span>
          </MetaField>
          <MetaField label="Audit Event ID">
            {response.audit_log_id ? (
              <span className="break-all font-mono text-[0.75rem] text-[#00e599]">
                {response.audit_log_id}
              </span>
            ) : (
              <span className="text-[#94a3b8]">
                {response.status === "ALREADY_ERASED" ? "No new event (already erased)" : "Not returned"}
              </span>
            )}
          </MetaField>
        </dl>
      </PanelCard>

      {totalSteps > 0 && (
        <PanelCard
          title="Erasure Operation Status"
          testId="erasure-receipt-steps"
          trailing={
            <span className="font-mono text-[0.75rem]">
              <span className="text-[#00e599]">{receipt.completedCount} completed</span>
              {receipt.queuedCount > 0 && (
                <span className="text-[#fbbf24]"> · {receipt.queuedCount} queued</span>
              )}
              {receipt.notCompletedCount > 0 && (
                <span className="text-[#f87171]"> · {receipt.notCompletedCount} not completed</span>
              )}
            </span>
          }
        >
          <ul>
            {receipt.steps.map((step) => (
              <li
                key={step.id}
                data-testid={`receipt-step-${step.id}`}
                data-state={step.state}
                className={cn(
                  "flex items-start gap-3 border-b border-[#262d3d] px-4 py-3 last:border-b-0",
                  step.state === "queued" && "bg-[#211d12]",
                  (step.state === "not_completed" || step.state === "failed") && "bg-[#231418]",
                )}
              >
                <StepIcon step={step} />
                <div className="min-w-0 flex-1">
                  <p className="text-[0.8125rem] text-[#e2e8f0]">{step.label}</p>
                  <p className="text-[0.75rem] leading-[1.0625rem] text-[#8a94a8]">{step.description}</p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <StepStateBadge state={step.state} />
                  {step.meta && step.state !== "none_found" && (
                    <span className="font-mono text-[0.6875rem] text-[#94a3b8]">{step.meta}</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </PanelCard>
      )}

      <p className="rounded-lg border border-[#262d3d] bg-[#131824] px-3.5 py-2.5 font-mono text-[0.71875rem] leading-[1.0625rem] text-[#94a3b8]">
        <span className="text-[#64748b]">Server detail: </span>
        {response.detail}
      </p>
    </div>
  );
}

interface ErasureErrorPanelProps {
  error: ErasureErrorInfo;
  verification?: React.ReactNode;
}

export function ErasureErrorPanel({ error, verification }: ErasureErrorPanelProps) {
  return (
    <div
      role="alert"
      data-testid="erasure-error"
      className="flex gap-3 rounded-xl border border-[#f87171]/55 bg-[#2a1418] px-4 py-3.5"
    >
      <AlertCircle className="mt-0.5 size-5 shrink-0 text-[#f87171]" aria-hidden="true" />
      <div className="min-w-0 text-[0.8125rem] leading-5 text-[#cbd5e1]">
        <p className="font-semibold text-[#f1f5f9]">{error.title}</p>
        <p className="mt-0.5">{error.message}</p>
        <p className="mt-1.5 font-mono text-[0.71875rem] text-[#f87171]">
          {typeof error.status === "number" ? `HTTP ${error.status}` : "No HTTP response"}
          {error.requestId ? ` · Request ID: ${error.requestId}` : ""}
          {" · "}The contributor was not marked as erased by this client.
        </p>
        {verification}
      </div>
    </div>
  );
}

export function ReceiptHeaderBadge({ response }: { response: AnonymizeContributorResponse }) {
  const tone = buildErasureReceipt(response).tone;
  const meta = RECEIPT_TONE_BADGE[tone];
  return <Pill tone={meta.tone}>{meta.label}</Pill>;
}
