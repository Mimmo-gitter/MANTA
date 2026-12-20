"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  CheckCircle2,
  FileText,
  Fingerprint,
  Info,
  Loader2,
  Lock,
  ShieldCheck,
  X,
} from "lucide-react";

import {
  MAX_REMEDIATION_NOTE_LENGTH,
  validateRemediationNote,
  type AcknowledgeInput,
} from "@/lib/risk-acknowledge";
import type { AcknowledgeSummary } from "@/lib/risks-alerts-presentation";
import { cn } from "@/lib/utils";

export const ACKNOWLEDGE_POLICY_REFERENCE = "MANTA-SEC-GOV-2025";

export interface AcknowledgeOwner {
  /** The authenticated user's display name. */
  name: string;
  /** Primary role label of the authenticated user (e.g. "Tenant Admin"). */
  role: string;
}

interface RiskAcknowledgeModalProps {
  open: boolean;
  summary: AcknowledgeSummary | null;
  owner: AcknowledgeOwner;
  isSubmitting: boolean;
  /** Backend/API error of the last attempt; the modal stays open to show it. */
  errorMessage: string | null;
  /**
   * Backend-generated reference of the audit record. It only exists once the
   * acknowledgement has been written, so it is null (shown as pending) before.
   */
  auditReference?: string | null;
  onCancel: () => void;
  onConfirm: (input: AcknowledgeInput) => void;
}

const NOTE_PLACEHOLDER =
  "State planned triage action, reassigned reviewer, or exception rationale...";

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0].charAt(0);
  const last = parts.length > 1 ? parts[parts.length - 1].charAt(0) : "";
  return `${first}${last}`.toUpperCase();
}

/** "TX-1A2B3C4D" -> ["#TX-", "1A2B3C4D"] so the badge wraps like the design. */
function splitReference(
  reference: string | null | undefined,
): [string, string] {
  if (!reference) return ["#TX-", "PENDING"];
  const index = reference.indexOf("-");
  if (index < 0) return ["#", reference];
  return [`#${reference.slice(0, index + 1)}`, reference.slice(index + 1)];
}

function MetaItem({
  label,
  testId,
  children,
}: {
  label: string;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <div data-testid={testId} className="flex min-w-0 flex-col gap-[2px]">
      <span className="font-mono text-[0.6875rem] uppercase leading-[0.875rem] tracking-[1.2px] text-[#8b95a5]">
        {label}
      </span>
      <span className="truncate font-mono text-[0.75rem] leading-[1rem] text-[#f1f5f9]">
        {children}
      </span>
    </div>
  );
}

/**
 * Confirmation modal of the Acknowledge Risk flow. Rendering it never changes
 * the risk: only "Confirm Acknowledgment" calls `onConfirm`.
 */
export function RiskAcknowledgeModal({
  open,
  summary,
  owner,
  isSubmitting,
  errorMessage,
  auditReference = null,
  onCancel,
  onConfirm,
}: RiskAcknowledgeModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const titleId = useId();
  const noteId = useId();
  const noteErrorId = useId();

  const [note, setNote] = useState("");
  const [silenceEscalation, setSilenceEscalation] = useState(true);
  const [showNoteError, setShowNoteError] = useState(false);

  useEffect(() => {
    setNote("");
    setSilenceEscalation(true);
    setShowNoteError(false);
  }, [open, summary?.reference]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && summary && !dialog.open) {
      dialog.showModal();
    } else if ((!open || !summary) && dialog.open) {
      dialog.close();
    }
  }, [open, summary]);

  if (!open || !summary) return null;

  const noteError = validateRemediationNote(note);
  const visibleNoteError = showNoteError ? noteError : null;
  const [refPrefix, refValue] = splitReference(auditReference);

  const handleConfirm = () => {
    if (isSubmitting) return;
    if (noteError) {
      setShowNoteError(true);
      noteRef.current?.focus();
      return;
    }
    onConfirm({ remediationNote: note.trim(), silenceEscalation });
  };

  const handleCancel = () => {
    if (!isSubmitting) onCancel();
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-testid="risk-acknowledge-modal"
      onCancel={(event) => {
        event.preventDefault();
        handleCancel();
      }}
      onClick={(event) => {
        // Click on the backdrop (the dialog element itself) cancels.
        if (event.target === dialogRef.current) handleCancel();
      }}
      className="fixed inset-0 m-auto h-fit max-h-[calc(100dvh-32px)] w-[620px] max-w-[calc(100vw-32px)] overflow-y-auto rounded-[8px] border-0 bg-[#171b25] p-0 text-[#f8fafc] shadow-[0px_24px_64px_0px_rgba(3,5,10,0.7)] backdrop:bg-[rgba(6,9,17,0.72)] backdrop:backdrop-blur-[2px] focus:outline-none"
    >
      {/* Top accent border */}
      <div
        aria-hidden="true"
        data-testid="risk-acknowledge-accent"
        className="h-[3px] w-full"
        style={{
          background:
            "linear-gradient(90deg, #d4dd9a 0%, #00e599 42%, #22d3ee 100%)",
        }}
      />

      <div className="flex flex-col px-[24px] pb-[16px] pt-[22px]">
        {/* Header */}
        <div className="relative flex items-start gap-[8px] pr-[32px]">
          <span className="flex size-[32px] shrink-0 items-center justify-center rounded-[6px] bg-[#232936]">
            <ShieldCheck
              className="size-[16px] text-[#00e599]"
              aria-hidden="true"
            />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-[1px]">
            <div className="flex flex-wrap items-center gap-x-[8px] gap-y-[4px]">
              <h2
                id={titleId}
                className="text-[1.25rem] font-medium leading-[1.625rem] tracking-[-0.03em] text-[#f8fafc]"
              >
                Acknowledge Engineering Risk
              </h2>
              <span
                data-testid="risk-acknowledge-mode-badge"
                className="inline-flex h-[16px] items-center rounded-[2px] bg-[#1d2c3a] px-[8px] font-mono text-[0.6875rem] uppercase leading-none tracking-[1px] text-[#22d3ee]"
              >
                Sign-off mode
              </span>
            </div>
            <p
              data-testid="risk-acknowledge-subtitle"
              className="min-w-0 break-words font-mono text-[0.6875rem] leading-[1rem] text-[#c3cad8]"
            >
              <span
                data-testid="risk-acknowledge-reference"
                className="text-[#ff8a75]"
              >
                {summary.reference}
              </span>
              <span className="px-[6px] text-[#5b6577]">{"//"}</span>
              {summary.context}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            disabled={isSubmitting}
            aria-label="Close"
            data-testid="risk-acknowledge-close"
            className="absolute right-0 top-[2px] flex size-[20px] items-center justify-center text-[#e2e8f0] transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:opacity-40"
          >
            <X className="size-[18px]" aria-hidden="true" />
          </button>
        </div>

        {/* Operational governance notice */}
        <div
          data-testid="risk-acknowledge-notice"
          className="mt-[12px] flex items-start gap-[12px] rounded-[4px] bg-[#0f131c] px-[14px] py-[14px]"
        >
          <span className="mt-[1px] flex size-[20px] shrink-0 items-center justify-center rounded-[3px] border border-solid border-[#3a4254] bg-[#171b25]">
            <Info className="size-[12px] text-[#e2e8f0]" aria-hidden="true" />
          </span>
          <div className="flex min-w-0 flex-col gap-[4px]">
            <h3 className="text-[0.75rem] font-medium uppercase leading-[1rem] text-[#f3e3c3]">
              Operational Governance Notice
            </h3>
            <p className="text-[0.71875rem] leading-[1.125rem] tracking-[-0.01em] text-[#cbd5e1]">
              Acknowledging this alert records your sign-off and stops
              escalation notifications.{" "}
              <strong className="font-semibold text-[#f8fafc]">
                It does NOT mark{" "}
                <span className="underline decoration-[#8b95a5] underline-offset-[3px]">
                  the underlying risk or SLA breach as resolved
                </span>
                .
              </strong>{" "}
              Root cause remediation must still occur in GitHub.
            </p>
          </div>
        </div>

        {/* Risk metadata */}
        <div
          data-testid="risk-acknowledge-metadata"
          className="mt-[16px] grid grid-cols-1 gap-x-[12px] gap-y-[10px] rounded-[4px] bg-[#1b202b] px-[12px] py-[12px] sm:grid-cols-3"
        >
          <MetaItem
            label="Target Repository"
            testId="risk-acknowledge-repository"
          >
            <span title={summary.repository.title ?? undefined}>
              {summary.repository.label}
            </span>
          </MetaItem>
          <MetaItem
            label="Threshold Target"
            testId="risk-acknowledge-threshold"
          >
            {summary.threshold}
          </MetaItem>
          <MetaItem
            label="Current Violation"
            testId="risk-acknowledge-violation"
          >
            <span className="inline-flex items-center gap-[6px] text-[#ffb08a]">
              {summary.violation.breached && (
                <span
                  aria-hidden="true"
                  className="size-[6px] shrink-0 rounded-full bg-[#ff6b5e]"
                />
              )}
              {summary.violation.text}
            </span>
          </MetaItem>
        </div>

        {/* Action owner */}
        <div className="mt-[16px] flex items-center justify-between gap-[12px]">
          <span className="text-[0.75rem] leading-[1rem] text-[#e2e8f0]">
            Action Owner
          </span>
          <span className="inline-flex items-center gap-[5px] font-mono text-[0.6875rem] uppercase leading-[1rem] tracking-[1px] text-[#00e599]">
            <CheckCircle2 className="size-[11px]" aria-hidden="true" />
            Authenticated via SSO
          </span>
        </div>
        <div
          data-testid="risk-acknowledge-owner"
          className="mt-[6px] flex h-[44px] items-center gap-[10px] rounded-[4px] bg-[#0f131c] px-[12px]"
        >
          <span
            aria-hidden="true"
            className="flex size-[20px] shrink-0 items-center justify-center rounded-full bg-[#2a3142] font-mono text-[0.6875rem] font-semibold text-[#00e599]"
          >
            {initialsOf(owner.name)}
          </span>
          <span className="min-w-0 flex-1 truncate text-[0.8125rem] leading-[1.125rem] text-[#f1f5f9]">
            <span
              data-testid="risk-acknowledge-owner-name"
              className="font-medium"
            >
              {owner.name}
            </span>
            {owner.role && (
              <span
                data-testid="risk-acknowledge-owner-role"
                className="ml-[6px] text-[#aab2c3]"
              >
                ({owner.role})
              </span>
            )}
          </span>
          <Lock
            className="size-[14px] shrink-0 text-[#8b95a5]"
            aria-label="Read-only"
          />
        </div>

        {/* Remediation note */}
        <div className="mt-[16px] flex items-center justify-between gap-[12px]">
          <label
            htmlFor={noteId}
            className="text-[0.75rem] leading-[1rem] text-[#e2e8f0]"
          >
            Remediation Note / Expected ETA{" "}
            <span className="text-[#ff6b7a]" aria-hidden="true">
              *
            </span>
          </label>
          <span
            data-testid="risk-acknowledge-counter"
            className={cn(
              "font-mono text-[0.6875rem] leading-[1rem]",
              note.length >= MAX_REMEDIATION_NOTE_LENGTH
                ? "text-[#ffb08a]"
                : "text-[#8b95a5]",
            )}
          >
            {note.length} / {MAX_REMEDIATION_NOTE_LENGTH}
          </span>
        </div>
        <textarea
          ref={noteRef}
          id={noteId}
          data-testid="risk-acknowledge-note"
          value={note}
          maxLength={MAX_REMEDIATION_NOTE_LENGTH}
          disabled={isSubmitting}
          required
          aria-required="true"
          aria-invalid={visibleNoteError ? true : undefined}
          aria-describedby={visibleNoteError ? noteErrorId : undefined}
          placeholder={NOTE_PLACEHOLDER}
          onChange={(event) => setNote(event.target.value)}
          onBlur={() => setShowNoteError(true)}
          className={cn(
            "mt-[6px] block h-[78px] w-full resize-none rounded-[4px] border border-solid bg-[#1b202b] px-[12px] py-[12px] text-[0.78125rem] leading-[1.125rem] text-[#f1f5f9] placeholder:text-[#5b6577] focus:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:opacity-60",
            visibleNoteError ? "border-[#ff6b7a]" : "border-transparent",
          )}
        />
        {visibleNoteError && (
          <p
            id={noteErrorId}
            role="alert"
            data-testid="risk-acknowledge-note-error"
            className="mt-[6px] text-[0.71875rem] leading-[1rem] text-[#fda4af]"
          >
            {visibleNoteError}
          </p>
        )}
        <p className="mt-[10px] inline-flex items-center gap-[6px] font-mono text-[0.6875rem] leading-[1rem] text-[#8b95a5]">
          <FileText className="size-[11px] shrink-0" aria-hidden="true" />
          Document reassignments, reviewer PTO handovers, or merge blocker
          dependencies.
        </p>

        {/* Silence escalation alerts */}
        <label
          data-testid="risk-acknowledge-silence"
          className="mt-[16px] flex cursor-pointer items-start gap-[12px] rounded-[4px] bg-[#1b202b] px-[14px] py-[14px]"
        >
          <input
            type="checkbox"
            checked={silenceEscalation}
            disabled={isSubmitting}
            onChange={(event) => setSilenceEscalation(event.target.checked)}
            data-testid="risk-acknowledge-silence-checkbox"
            className="peer sr-only"
          />
          <span
            aria-hidden="true"
            className="mt-[1px] flex size-[16px] shrink-0 items-center justify-center rounded-[3px] border border-solid border-[#3a4254] bg-[#0f131c] text-[#04281d] peer-checked:border-[#1de9a0] peer-checked:bg-[#1de9a0] peer-focus-visible:ring-1 peer-focus-visible:ring-[#00e599]"
          >
            <svg
              viewBox="0 0 12 12"
              className={cn("size-[10px]", !silenceEscalation && "hidden")}
            >
              <path
                d="M2.2 6.4 4.9 9l4.9-5.6"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <span className="flex min-w-0 flex-col gap-[2px]">
            <span className="text-[0.75rem] font-medium leading-[1rem] text-[#f1f5f9]">
              Silence escalation alerts for 24 hours
            </span>
            <span className="text-[0.75rem] leading-[1rem] text-[#aab2c3]">
              Suppresses high-priority Slack, PagerDuty, and email alarms while
              remediation is underway. Auto-resumes at 24h if unresolved.
            </span>
          </span>
        </label>

        {errorMessage && (
          <p
            role="alert"
            data-testid="risk-acknowledge-error"
            className="mt-[14px] rounded-[4px] border border-solid border-[rgba(255,107,122,0.4)] bg-[rgba(127,29,29,0.25)] px-[12px] py-[10px] text-[0.75rem] leading-[1.0625rem] text-[#fda4af]"
          >
            {errorMessage}
          </p>
        )}

        {/* Footer */}
        <div className="mt-[28px] flex flex-wrap items-center justify-between gap-x-[16px] gap-y-[12px]">
          <span
            data-testid="risk-acknowledge-policy"
            className="inline-flex items-center gap-[6px] font-mono text-[0.6875rem] leading-[1rem] text-[#8b95a5]"
          >
            <FileText className="size-[11px] shrink-0" aria-hidden="true" />
            Policy: {ACKNOWLEDGE_POLICY_REFERENCE}
          </span>
          <div className="flex flex-wrap items-center gap-[8px]">
            <button
              type="button"
              onClick={handleCancel}
              disabled={isSubmitting}
              data-testid="risk-acknowledge-cancel"
              className="inline-flex h-[40px] min-w-[69px] items-center justify-center rounded-[4px] bg-[#252b38] px-[16px] text-[0.75rem] font-medium text-[#e2e8f0] transition-colors hover:bg-[#2c3342] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleConfirm}
              disabled={isSubmitting}
              aria-busy={isSubmitting}
              data-testid="risk-acknowledge-confirm"
              className="inline-flex h-[40px] min-w-0 items-center justify-center gap-[8px] rounded-[4px] bg-[#1de9a0] px-[16px] text-[0.75rem] font-semibold text-[#04281d] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#171b25] disabled:cursor-not-allowed disabled:opacity-70 sm:min-w-[204px]"
            >
              {isSubmitting ? (
                <Loader2
                  className="size-[16px] animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <CheckCircle2 className="size-[16px]" aria-hidden="true" />
              )}
              {isSubmitting ? "Acknowledging…" : "Confirm Acknowledgment"}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
