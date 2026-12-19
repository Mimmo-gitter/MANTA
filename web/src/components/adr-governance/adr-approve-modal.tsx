"use client";

import { useId, useState } from "react";
import { AlertTriangle, CheckCircle2, Gavel } from "lucide-react";

import {
  ProjectModalShell,
  ModalCloseButton,
} from "@/components/projects/project-modal-shell";

interface ADRApproveModalProps {
  open: boolean;
  adrTitle: string;
  adrId: string;
  isSubmitting?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: (rationale: string, sanitizationConfirmed: boolean) => void;
}

export function ADRApproveModal({
  open,
  adrId,
  adrTitle,
  isSubmitting = false,
  error = null,
  onClose,
  onConfirm,
}: ADRApproveModalProps) {
  const titleId = useId();
  const descriptionId = useId();

  const [rationale, setRationale] = useState("");
  const [sanitizationConfirmed, setSanitizationConfirmed] = useState(false);

  const canSubmit =
    rationale.trim().length > 0 && sanitizationConfirmed && !isSubmitting;

  function handleClose() {
    if (isSubmitting) return;

    setRationale("");
    setSanitizationConfirmed(false);
    onClose();
  }

  function handleSubmit() {
    if (!canSubmit) return;
    onConfirm(rationale.trim(), sanitizationConfirmed);
  }

  return (
    <ProjectModalShell
      open={open}
      onClose={handleClose}
      titleId={titleId}
      descriptionId={descriptionId}
      accentTone="emerald"
      maxWidthClassName="max-w-[680px]"
      dismissLocked={isSubmitting}
    >
      <div className="w-full space-y-4 p-4 sm:p-7">
        {/* Header */}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-[#10382e] text-[#65e6b6]">
                <Gavel className="h-4 w-4" />
              </div>

              <h2 id={titleId} className="text-lg font-semibold text-[#e2e8f0]">
                Approve ADR
              </h2>

              <span className="shrink-0 bg-[#252d3d] px-2 py-1 font-mono text-[0.6875rem] text-[#aeb8c9]">
                {`ADR-${adrId.slice(0, 8).toUpperCase()}`}
              </span>
            </div>

            <p className="mt-2 text-sm text-[#cbd5e1]">{adrTitle}</p>

            <p
              id={descriptionId}
              className="mt-2 max-w-full text-xs leading-5 text-[#8993a7]"
            >
              You are approving this sanitized architectural decision record for
              your tenant&apos;s private repository.
            </p>
          </div>

          <ModalCloseButton
            onClick={handleClose}
            disabled={isSubmitting}
            label="Close approval dialog"
          />
        </div>

        {/* Rationale */}
        <div className="space-y-1.5">
          <label
            htmlFor={`${titleId}-rationale`}
            className="block font-mono text-[0.6875rem] font-semibold tracking-wider text-[#cbd5e1]"
          >
            RATIONALE <span className="text-[#f87171]">*</span>
          </label>

          <p className="text-[0.6875rem] text-[#737f94]">
            Mandatory rationale for architectural governance audit trail
          </p>

          <textarea
            id={`${titleId}-rationale`}
            value={rationale}
            onChange={(event) => setRationale(event.target.value)}
            maxLength={2000}
            rows={4}
            className="min-h-[112px] w-full resize-y border border-[#30394b] bg-[#0d121c] px-3 py-3 text-xs leading-5 text-[#e2e8f0] outline-none placeholder:text-[#657087] focus:border-[#00b981] disabled:opacity-50"
            placeholder="Explain why this ADR is safe and suitable for approval..."
            disabled={isSubmitting}
          />

          <p className="text-right font-mono text-[0.6875rem] text-[#737f94]">
            {rationale.length}/2000
          </p>
        </div>

        {/* Sanitization confirmation */}
        <label className="flex cursor-pointer items-start gap-2.5 text-xs text-[#aeb8c9]">
          <input
            type="checkbox"
            checked={sanitizationConfirmed}
            onChange={(event) => setSanitizationConfirmed(event.target.checked)}
            disabled={isSubmitting}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[#00e599]"
          />
          <span>
            I confirm that I reviewed the Raw vs Sanitized diff and verified the
            removal of sensitive information.
          </span>
        </label>

        {/* Inline Error */}
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2.5 border border-[#71343c] bg-[#2b1c25] p-3"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#f87171]" />
            <p className="min-w-0 break-words text-xs leading-5 text-[#fca5a5]">
              {error}
            </p>
          </div>
        )}

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-[#293344] pt-4">
          <button
            type="button"
            onClick={handleClose}
            disabled={isSubmitting}
            className="border border-[#30394b] bg-[#191f2c] px-4 py-2.5 text-xs font-medium text-[#cbd5e1] transition hover:bg-[#252d3d] disabled:opacity-50"
          >
            Cancel
          </button>

          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            className="inline-flex items-center gap-2 bg-[#176b50] px-4 py-2.5 text-xs font-semibold text-[#d1fae5] transition hover:bg-[#19845f] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            {isSubmitting ? "Approving..." : "Confirm Approval"}
          </button>
        </div>
      </div>
    </ProjectModalShell>
  );
}
