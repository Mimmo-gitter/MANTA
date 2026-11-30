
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
  isSubmitting?: boolean;
  onClose: () => void;
  onConfirm: (rationale: string) => void;
}

export function ADRRejectModal({
  open,
  adrTitle,
  isSubmitting = false,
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
      maxWidthClassName="max-w-lg"
      dismissLocked={isSubmitting}
    >
      <div className="space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="rounded-lg border border-[#71343c] bg-[#3b2028] p-2.5">
              <XCircle className="h-5 w-5 text-[#f87171]" />
            </div>

            <div>
              <h2
                id={titleId}
                className="text-lg font-semibold text-[#e2e8f0]"
              >
                Reject ADR
              </h2>

              <p
                id={descriptionId}
                className="mt-1 text-xs leading-5 text-[#8993a7]"
              >
                Reject this architectural decision and prevent it from
                entering the knowledge index.
              </p>
            </div>
          </div>

          <ModalCloseButton
            onClick={handleClose}
            disabled={isSubmitting}
            label="Close rejection dialog"
          />
        </div>

        <div className="rounded-lg border border-[#343044] bg-[#1e1b29] p-3">
          <p className="text-[9px] font-semibold tracking-wider text-[#9b8ba9]">
            SELECTED ADR
          </p>

          <p className="mt-1 break-words text-sm font-medium text-[#e2e8f0]">
            {adrTitle}
          </p>
        </div>

        <div className="flex items-start gap-3 rounded-lg border border-[#71343c] bg-[#2b1c25] p-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#f87171]" />

          <div>
            <p className="text-xs font-semibold text-[#fca5a5]">
              This action cannot be undone
            </p>

            <p className="mt-1 text-[10px] leading-4 text-[#c49ba3]">
              The ADR will be marked as rejected and will not be available
              for knowledge search indexing.
            </p>
          </div>
        </div>

        <div>
          <label
            htmlFor={`${titleId}-rationale`}
            className="mb-2 block text-xs font-medium text-[#cbd5e1]"
          >
            Rejection rationale <span className="text-[#f87171]">*</span>
          </label>

          <textarea
            id={`${titleId}-rationale`}
            value={rationale}
            onChange={(event) => setRationale(event.target.value)}
            maxLength={2000}
            rows={4}
            placeholder="Explain why this architectural decision does not meet the governance requirements..."
            disabled={isSubmitting}
            className="w-full resize-y rounded-lg border border-[#30394b] bg-[#111722] px-3 py-2.5 text-xs leading-5 text-[#e2e8f0] outline-none placeholder:text-[#657087] focus:border-[#f87171] disabled:opacity-50"
          />

          <p className="mt-1 text-right text-[10px] text-[#737f94]">
            {rationale.length}/2000 characters
          </p>
        </div>

        <div className="flex flex-col-reverse gap-2 border-t border-[#293344] pt-4 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={handleClose}
            disabled={isSubmitting}
            className="rounded-lg border border-[#343d4d] px-4 py-2.5 text-xs font-medium text-[#b4bdce] transition hover:bg-[#222a38] disabled:opacity-50"
          >
            Cancel
          </button>

          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-[#a33d49] bg-[#b93646] px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-[#d04454] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <XCircle className="h-4 w-4" />
            {isSubmitting ? "Rejecting..." : "Confirm Rejection"}
          </button>
        </div>
      </div>
    </ProjectModalShell>
  );
}
