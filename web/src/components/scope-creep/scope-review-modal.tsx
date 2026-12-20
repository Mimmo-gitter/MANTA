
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
    <div className="flex items-center justify-between gap-4 py-[9px]">
      <dt className="text-[0.8125rem] text-[#8B93A7]">{label}</dt>
      <dd className="m-0 min-w-0 text-right">{children}</dd>
    </div>
  );
}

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

  const isConfirm = decision === "CONFIRMED";

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-testid="scope-review-modal"
      onCancel={(event) => {
        event.preventDefault();
        if (!isSubmitting) onCancel();
      }}
      onClick={(event) => {
        if (isSubmitting || event.target !== dialogRef.current) return;
        const rect = dialogRef.current.getBoundingClientRect();
        const inside =
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom;
        if (!inside) onCancel();
      }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-32px)] max-w-[440px] overflow-y-auto rounded-[14px] border border-[#293241] bg-[#151C28] p-0 text-[#E5E7EB] shadow-[0_24px_64px_rgba(0,0,0,0.45)] backdrop:bg-[rgba(5,10,18,0.75)] focus:outline-none"
    >
      <header className="flex items-start justify-between gap-3 px-4 pb-4 pt-5 sm:items-center sm:px-6">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full",
              isConfirm
                ? "bg-[rgba(0,214,155,0.12)] text-[#00D69B]"
                : "bg-[rgba(255,77,77,0.12)] text-[#FF6B6B]",
            )}
          >
            <CircleCheck className="size-[17px]" aria-hidden="true" />
          </span>

          <h2
            id={titleId}
            className="text-[1rem] font-semibold tracking-[-0.2px] text-[#E5E7EB]"
          >
            {isConfirm
              ? "Mark Issue as Reviewed?"
              : "Dismiss Scope Creep Alert?"}
          </h2>
        </div>

        <button
          type="button"
          onClick={onCancel}
          disabled={isSubmitting}
          aria-label="Close dialog"
          className="flex size-8 items-center justify-center rounded-full text-[#8B93A7] transition-colors hover:bg-white/[0.05] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00D69B] disabled:opacity-50"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </header>

      <div className="px-4 pb-5 sm:px-6">
        <p className="text-[0.84375rem] leading-[1.375rem] text-[#A7B0C0]">
          {isConfirm
            ? "You are about to mark this scope creep alert as reviewed. This confirms that the detected acceptance criteria changes have been examined."
            : "You are about to dismiss this scope creep alert. It will be resolved and removed from the pending review list; its change history will remain available."}
        </p>

        <dl className="mt-5 divide-y divide-[#293241] border-y border-[#293241]">
          <Row label="Issue">
            <span className="font-mono text-[0.78125rem] font-medium text-[#7CA7FF]">
              {alert.issue_key}
            </span>
          </Row>

          <Row label="Title">
            <span className="block max-w-full truncate text-[0.8125rem] text-[#E5E7EB] sm:max-w-[230px]">
              {alert.issue_title}
            </span>
          </Row>

          <Row label="Current status">
            <ReviewBadge
              status={alert.review_status}
              className="rounded-[5px]"
            />
          </Row>

          <Row label="Severity">
            <span
              className={cn(
                "text-[0.75rem] font-medium",
                severity === "CRITICAL"
                  ? "text-[#ff4d4d]"
                  : severity === "NONE"
                    ? "text-[#8B93A7]"
                    : "text-[#F5C45E]",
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
            className="mt-4 rounded-[8px] bg-[rgba(255,77,77,0.08)] px-3 py-2.5 text-[0.8125rem] text-[#FF6B6B]"
          >
            {errorMessage}
          </p>
        )}
      </div>

      <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-[#293241] px-4 py-4 sm:px-6">
        <button
          type="button"
          onClick={onCancel}
          disabled={isSubmitting}
          className="h-[36px] rounded-[8px] px-4 text-[0.8125rem] font-medium text-[#A7B0C0] transition-colors hover:bg-white/[0.05] hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00D69B] disabled:opacity-50"
        >
          Cancel
        </button>

        <button
          type="button"
          onClick={onConfirm}
          disabled={isSubmitting}
          data-testid="scope-confirm-review"
          className={cn(
            "inline-flex h-[36px] items-center gap-2 rounded-[8px] px-4 text-[0.8125rem] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-[#151C28] disabled:cursor-wait disabled:opacity-75",
            isConfirm
              ? "bg-[#00D69B] text-[#071B15] hover:bg-[#20E5AD] focus-visible:ring-[#00D69B]"
              : "bg-[#FF4D4D] text-white hover:bg-[#FF6B6B] focus-visible:ring-[#FF4D4D]",
          )}
        >
          {isSubmitting ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <CircleCheck className="size-4" aria-hidden="true" />
          )}

          {isSubmitting
            ? "Saving..."
            : isConfirm
              ? "Confirm Review"
              : "Confirm Dismissal"}
        </button>
      </footer>
    </dialog>
  );
}
