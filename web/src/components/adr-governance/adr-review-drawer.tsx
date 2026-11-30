"use client";

import { useEffect, useId, useRef } from "react";
import {
  X,
  FileText,
  GitCommit,
  CalendarDays,
  CheckCircle2,
  XCircle,
  ShieldCheck,
  AlertTriangle,
  Loader2,
} from "lucide-react";

import type { ADRQueueItem, ADRDiffResponse } from "@/types/adr-governance";

import { ADRDiffViewer } from "./adr-diff-viewer";
import { ADRSanitizationLogs } from "./adr-sanitization-logs";

interface ADRReviewDrawerProps {
  item: ADRQueueItem | null;
  diff: ADRDiffResponse | null;
  open: boolean;
  isDiffLoading?: boolean;
  diffError?: string | null;
  canReview?: boolean;
  isSubmitting?: boolean;
  onClose: () => void;
  onApprove: () => void;
  onReject: () => void;
}

function formatDate(value: string | null | undefined) {
  if (!value) return "Not available";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return value;

  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function DetailItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <p className="text-[9px] font-semibold tracking-wider text-[#737f94]">
        {label}
      </p>
      <p className="mt-1 break-words text-xs text-[#cbd5e1]">{value}</p>
    </div>
  );
}

export function ADRReviewDrawer({
  item,
  diff,
  open,
  isDiffLoading = false,
  diffError = null,
  canReview = false,
  isSubmitting = false,
  onClose,
  onApprove,
  onReject,
}: ADRReviewDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;

    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  function handleCancel(event: React.SyntheticEvent<HTMLDialogElement>) {
    event.preventDefault();

    if (!isSubmitting) {
      onClose();
    }
  }

  function handleBackdropClick(event: React.MouseEvent<HTMLDialogElement>) {
    if (event.target === event.currentTarget && !isSubmitting) {
      onClose();
    }
  }

  if (!item) return null;

  const canPerformReview = canReview && item.status === "pending_review";

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={handleCancel}
      onClick={handleBackdropClick}
      className="fixed inset-y-0 right-0 m-0 ml-auto h-dvh max-h-dvh w-full max-w-[760px] overflow-hidden border-l border-[#30394b] bg-[#111621] p-0 text-[#e2e8f0] shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-[2px] open:flex open:flex-col"
    >
      {/* Header */}
      <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[#293344] bg-[#191f2c] px-5 py-4">
        <div className="flex min-w-0 items-start gap-3">
          <div className="rounded-lg border border-[#344253] bg-[#222c3b] p-2">
            <FileText className="h-5 w-5 text-[#00d9e5]" />
          </div>

          <div className="min-w-0">
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <span className="text-[9px] font-semibold tracking-[0.14em] text-[#00d9e5]">
                ADR GOVERNANCE
              </span>

              <span className="rounded bg-[#382c20] px-2 py-1 text-[9px] font-semibold text-[#f5b64b]">
                {item.status.replace("_", " ").toUpperCase()}
              </span>
            </div>

            <h2
              id={titleId}
              className="break-words text-base font-semibold text-[#e2e8f0]"
            >
              {item.title}
            </h2>

            <p
              id={descriptionId}
              className="mt-1 font-mono text-[10px] text-[#7c879d]"
            >
              ADR-{item.id.slice(0, 8).toUpperCase()}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          disabled={isSubmitting}
          aria-label="Close ADR review"
          className="shrink-0 rounded-lg border border-[#343d4d] p-2 text-[#8993a7] transition hover:bg-[#293344] hover:text-white disabled:opacity-40"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Scrollable content */}
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
        {/* Overview */}
        <section className="rounded-lg border border-[#293344] bg-[#171e2b] p-4">
          <div className="mb-4 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-[#e2e8f0]">
              ADR Overview
            </h3>

            <span className="flex items-center gap-1.5 text-[10px] text-[#8993a7]">
              {item.sanitization_verified ? (
                <>
                  <ShieldCheck className="h-3.5 w-3.5 text-[#00e599]" />
                  Sanitization verified
                </>
              ) : (
                <>
                  <AlertTriangle className="h-3.5 w-3.5 text-[#f59e0b]" />
                  Verification pending
                </>
              )}
            </span>
          </div>

          {item.decision_summary && (
            <p className="mb-4 text-xs leading-5 text-[#aeb8c9]">
              {item.decision_summary}
            </p>
          )}

          <div className="grid grid-cols-2 gap-4 border-t border-[#293344] pt-4 sm:grid-cols-3">
            <DetailItem
              label="REPOSITORY"
              value={item.repository_name || "Unknown"}
            />

            <DetailItem label="VISIBILITY" value={item.visibility} />

            <DetailItem
              label="REDACTIONS"
              value={String(item.redaction_count)}
            />

            <DetailItem label="CREATED" value={formatDate(item.created_at)} />

            <DetailItem label="UPDATED" value={formatDate(item.updated_at)} />

            <DetailItem
              label="INDEXED"
              value={item.is_indexed ? "Yes" : "No"}
            />
          </div>

          {item.source_commit_sha && (
            <div className="mt-4 flex items-center gap-2 border-t border-[#293344] pt-3">
              <GitCommit className="h-3.5 w-3.5 text-[#7c879d]" />
              <span className="font-mono text-[10px] text-[#8993a7]">
                {item.source_commit_sha}
              </span>
            </div>
          )}

          {item.architecture_pattern && (
            <div className="mt-4 border-t border-[#293344] pt-3">
              <p className="mb-1 text-[9px] font-semibold tracking-wider text-[#737f94]">
                ARCHITECTURE PATTERN
              </p>
              <p className="text-xs leading-5 text-[#cbd5e1]">
                {item.architecture_pattern}
              </p>
            </div>
          )}
        </section>

        {/* Diff viewer */}
        <section>
          {isDiffLoading ? (
            <div className="flex min-h-[220px] flex-col items-center justify-center rounded-lg border border-[#293344] bg-[#171e2b]">
              <Loader2 className="mb-3 h-6 w-6 animate-spin text-[#00d9e5]" />
              <p className="text-xs text-[#8993a7]">Loading ADR diff...</p>
            </div>
          ) : diffError ? (
            <div className="rounded-lg border border-[#71343c] bg-[#2b1c25] p-4">
              <div className="flex items-center gap-2 text-[#fca5a5]">
                <AlertTriangle className="h-4 w-4" />
                <p className="text-xs font-semibold">Failed to load ADR diff</p>
              </div>
              <p className="mt-2 break-words text-xs text-[#c49ba3]">
                {diffError}
              </p>
            </div>
          ) : diff ? (
            <ADRDiffViewer
              diffLines={diff.diff_lines}
              rawMarkdown={diff.raw_markdown}
              sanitizedText={diff.sanitized_text}
            />
          ) : (
            <div className="rounded-lg border border-[#293344] bg-[#171e2b] p-5 text-center">
              <FileText className="mx-auto mb-2 h-5 w-5 text-[#657087]" />
              <p className="text-xs text-[#8993a7]">No diff data available.</p>
            </div>
          )}
        </section>

        {/* Sanitization logs */}
        {diff && <ADRSanitizationLogs logs={diff.sanitization_logs} />}

        {/* Review information */}
        {diff && (
          <section className="rounded-lg border border-[#293344] bg-[#171e2b] p-4">
            <div className="mb-3 flex items-center gap-2">
              <CalendarDays className="h-4 w-4 text-[#00d9e5]" />
              <h3 className="text-xs font-semibold text-[#e2e8f0]">
                Review Information
              </h3>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <DetailItem
                label="SANITIZATION"
                value={diff.sanitization_verified ? "Verified" : "Not verified"}
              />

              <DetailItem
                label="REDACTIONS"
                value={String(diff.redaction_count)}
              />

              <DetailItem
                label="SOURCE FILE"
                value={diff.file_path || "Not available"}
              />

              <DetailItem label="PROJECT ID" value={diff.project_id} />
            </div>
          </section>
        )}
      </div>

      {/* Footer actions */}
      <div className="flex shrink-0 flex-col gap-3 border-t border-[#293344] bg-[#191f2c] px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-[10px] leading-4 text-[#7c879d]">
          {canPerformReview
            ? "Review the sanitized content before making a decision."
            : "You can inspect this ADR but do not have permission to approve or reject it."}
        </div>

        {canPerformReview && (
          <div className="flex shrink-0 gap-2">
            <button
              type="button"
              onClick={onReject}
              disabled={isSubmitting}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#71343c] bg-[#2b1c25] px-3 py-2.5 text-xs font-semibold text-[#fca5a5] transition hover:bg-[#43232d] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <XCircle className="h-3.5 w-3.5" />
              Reject
            </button>

            <button
              type="button"
              onClick={onApprove}
              disabled={isSubmitting}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#00d99a] px-3 py-2.5 text-xs font-semibold text-[#071b17] transition hover:bg-[#20efb0] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              Approve
            </button>
          </div>
        )}
      </div>
    </dialog>
  );
}
