"use client";

import { useEffect, useId, useRef } from "react";
import { CircleCheck, Loader2, X } from "lucide-react";

import { ReviewBadge } from "@/components/scope-creep/scope-badges";
import { SEVERITY_PRIORITY, severityTitle } from "@/lib/scope-creep";
import { cn } from "@/lib/utils";
import type { ScopeReviewDecision } from "@/components/scope-creep/scope-alert-drawer";
import type { ScopeAlertDetail } from "@/types/scope-creep";

interface ScopeReviewModalProps {
  alert: ScopeAlertDetail | null;
  decision: ScopeReviewDecision;
  isSubmitting: boolean;
  errorMessage: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-[16px] py-[5px]">
      <dt className="text-[12.5px] text-[#8b949e]">{label}</dt>
      <dd className="m-0 min-w-0 text-right">{children}</dd>
    </div>
  );
}

/** Confirmation dialog: rendering it never changes state; only "Confirm Review" does. */
export function ScopeReviewModal({
  alert,
  decision,
  isSubmitting,
  errorMessage,
  onCancel,
  onConfirm,
}: ScopeReviewModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const open = alert !== null;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  if (!alert) return null;

  const severity = alert.severity;
  const severityText =
    severity === "NONE"
      ? "None"
      : `${severityTitle(severity)} (${SEVERITY_PRIORITY[severity]})`;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-testid="scope-review-modal"
      onCancel={(event) => {
        event.preventDefault();
        if (!isSubmitting) onCancel();
      }}
      className="m-auto w-[calc(100%-32px)] max-w-[480px] overflow-hidden rounded-[16px] border border-[#2a3441] bg-[#1d2630] p-0 text-[#e6edf3] shadow-[0_24px_64px_rgba(0,0,0,0.55)] backdrop:bg-[rgba(10,14,20,0.9)] focus:outline-none"
    >
      <header className="flex items-center justify-between gap-[12px] border-b border-[#262f3b] px-[24px] py-[16px]">
        <div className="flex items-center gap-[10px]">
          <span
            aria-hidden="true"
            className="flex size-[28px] items-center justify-center rounded-[8px] border border-[rgba(0,229,153,0.55)] bg-[rgba(0,229,153,0.12)] text-[#00e599]"
          >
            <CircleCheck className="size-[15px]" />
          </span>
          <h2 id={titleId} className="text-[17px] font-semibold text-[#e6edf3]">
            {decision === "CONFIRMED" ? "Mark Issue as Reviewed?" : "Dismiss Scope Creep Alert?"}
          </h2>
        </div>
        <button
          type="button"
          onClick={onCancel}
          disabled={isSubmitting}
          aria-label="Close dialog"
          className="flex size-[32px] items-center justify-center rounded-[8px] border border-[#323a46] bg-[#181a25] text-[#c9d1d9] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:opacity-50"
        >
          <X className="size-[15px]" aria-hidden="true" />
        </button>
      </header>

      <div className="flex flex-col gap-[16px] px-[24px] py-[20px]">
        <p className="text-[14px] leading-[23px] text-[#c9d1d9]">
          {decision === "CONFIRMED"
            ? "You are about to mark this scope creep alert as reviewed. This confirms that the detected acceptance criteria changes have been examined."
            : "You are about to dismiss this scope creep alert. It will be resolved and removed from the pending review list; its change history will remain available."}
        </p>
        <dl className="m-0 rounded-[12px] border border-[#2a3441] bg-[#181a25] px-[16px] py-[10px]">
          <Row label="Issue">
            <span className="font-mono text-[12px] text-[#38bdf8]">
              {alert.issue_key}
            </span>
          </Row>
          <Row label="Title">
            <span className="block truncate text-[13px] text-[#e6edf3]">
              {alert.issue_title}
            </span>
          </Row>
          <div className="my-[4px] border-t border-[#262f3b]" />
          <Row label="Current status">
            <ReviewBadge
              status={alert.review_status}
              className="rounded-[4px]"
            />
          </Row>
          <Row label="Severity">
            <span
              className={cn(
                "inline-flex h-[22px] items-center rounded-[6px] border px-[8px] font-mono text-[12px]",
                severity === "NONE"
                  ? "border-[#3a4450] text-[#8b949e]"
                  : "border-[rgba(245,158,11,0.6)] bg-[rgba(245,158,11,0.08)] text-[#fcd34d]",
              )}
            >
              {severityText}
            </span>
          </Row>
        </dl>
        {errorMessage && (
          <p
            role="alert"
            data-testid="scope-review-error"
            className="rounded-[8px] border border-[rgba(255,77,77,0.55)] bg-[rgba(255,77,77,0.08)] px-[12px] py-[9px] text-[13px] text-[#ff6b6b]"
          >
            {errorMessage}
          </p>
        )}
      </div>

      <footer className="flex items-center justify-end gap-[10px] border-t border-[#262f3b] px-[24px] py-[16px]">
        <button
          type="button"
          onClick={onCancel}
          disabled={isSubmitting}
          className="inline-flex h-[34px] items-center rounded-[8px] border border-[#323a46] bg-[#181a25] px-[16px] text-[13.5px] font-medium text-[#c9d1d9] hover:border-[#4a5563] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={isSubmitting}
          data-testid="scope-confirm-review"
          className={cn("inline-flex h-[34px] items-center gap-[8px] rounded-[8px] px-[16px] text-[13.5px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-[#1d2630] disabled:cursor-wait disabled:opacity-75", decision === "CONFIRMED" ? "bg-[#00e599] text-[#04130d] hover:bg-[#2bf0b0] focus-visible:ring-[#00e599]" : "bg-[#ff4d4d] text-white hover:bg-[#ff6b6b] focus-visible:ring-[#ff4d4d]")}
        >
          {isSubmitting ? (
            <Loader2 className="size-[15px] animate-spin" aria-hidden="true" />
          ) : (
            <CircleCheck className="size-[15px]" aria-hidden="true" />
          )}
          {isSubmitting ? "Saving..." : decision === "CONFIRMED" ? "Confirm Review" : "Confirm Dismissal"}
        </button>
      </footer>
    </dialog>
  );
}
