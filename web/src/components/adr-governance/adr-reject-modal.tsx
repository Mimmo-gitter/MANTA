
"use client";

import { useId, useState } from "react";
import { AlertTriangle, XCircle } from "lucide-react";

import {
  ProjectModalShell,
  ModalCloseButton,
} from "@/components/projects/project-modal-shell";

interface ADRRejectModalProps {
  open: boolean;
  adrTitle: string;
  adrId: string;
  isSubmitting?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: (rationale: string) => void;
}

export function ADRRejectModal({
  open,
  adrTitle,
  adrId,
  isSubmitting = false,
  error = null,
  onClose,
  onConfirm,
}: ADRRejectModalProps) {
  const titleId = useId();
  const descriptionId = useId();

  const [rationale, setRationale] = useState("");

  const canSubmit = rationale.trim().length > 0 && !isSubmitting;

  function handleClose() {
    if (isSubmitting) return;

    setRationale("");
    onClose();
  }

  function handleSubmit() {
    if (!canSubmit) return;
    onConfirm(rationale.trim());
  }

  return (
    <ProjectModalShell
      open={open}
      onClose={handleClose}
      titleId={titleId}
      descriptionId={descriptionId}
      accentTone="danger"
      maxWidthClassName="max-w-[680px]"
      dismissLocked={isSubmitting}
    >
      <div className="w-full space-y-4 p-4 sm:p-7">
        {/* Header */}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-[#3b2028] text-[#f87171]">
                <XCircle className="h-4 w-4" />
              </div>

              <h2
                id={titleId}
                className="text-lg font-semibold text-[#e2e8f0]"
              >
                Reject ADR
              </h2>

              <span className="shrink-0 bg-[#252d3d] px-2 py-1 font-mono text-[0.6875rem] text-[#aeb8c9]">
                {`ADR-${adrId.slice(0, 8).toUpperCase()}`}
              </span>
            </div>

            <p className="mt-2 text-sm text-[#cbd5e1]">
              {adrTitle}
            </p>
          </div>

          <ModalCloseButton
            onClick={handleClose}
            disabled={isSubmitting}
            label="Close rejection dialog"
          />
        </div>

        {/* Warning */}
        <div className="flex items-start gap-3 border border-[#71343c] bg-[#2b1c25] p-3.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#f87171]" />

          <div>
            <p className="text-sm font-semibold text-[#fca5a5]">
              This action cannot be undone
            </p>

            <p
              id={descriptionId}
              className="mt-1 text-xs leading-5 text-[#c49ba3]"
            >
              You are rejecting this architectural decision record. Rejection
              will immediately halt indexing for this record, invalidate
              downstream pull request checks, and alert the author.
            </p>
          </div>
        </div>

        {/* Rationale */}
        <div className="space-y-1.5">
          <label
            htmlFor={`${titleId}-rationale`}
            className="block font-mono text-[0.6875rem] font-semibold tracking-wider text-[#cbd5e1]"
          >
            RATIONALE <span className="text-[#f87171]">*</span>
          </label>

          <p className="text-[0.6875rem] text-[#8993a7]">
            Mandatory rationale explaining rejection grounds for governance audit log.
          </p>

          <textarea
            id={`${titleId}-rationale`}
            value={rationale}
            onChange={(event) => setRationale(event.target.value)}
            maxLength={2000}
            rows={4}
            placeholder="Explain why this ADR cannot be approved (e.g. transaction pooling incompatible with session PREPARE statements)..."
            disabled={isSubmitting}
            className="min-h-[112px] w-full resize-y border border-[#30394b] bg-[#0d121c] px-3 py-3 text-xs leading-5 text-[#e2e8f0] outline-none placeholder:text-[#657087] focus:border-[#f87171] disabled:opacity-50"
          />

          <p className="text-right font-mono text-[0.6875rem] text-[#737f94]">
            {rationale.length}/2000
          </p>
        </div>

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
            className="inline-flex items-center gap-2 border border-[#71343c] bg-[#8f2938] px-4 py-2.5 text-xs font-semibold text-[#ffd5d9] transition hover:bg-[#b93646] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <XCircle className="h-3.5 w-3.5" />
            {isSubmitting ? "Rejecting..." : "Confirm Rejection"}
          </button>
        </div>
      </div>
    </ProjectModalShell>
  );
}
