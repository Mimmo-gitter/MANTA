
"use client";

import { useId, useState } from "react";
import { CheckCircle2, ShieldCheck } from "lucide-react";

import {
  ProjectModalShell,
  ModalCloseButton,
} from "@/components/projects/project-modal-shell";

interface ADRApproveModalProps {
  open: boolean;
  adrTitle: string;
  isSubmitting?: boolean;
  onClose: () => void;
  onConfirm: (rationale: string, sanitizationConfirmed: boolean) => void;
}

export function ADRApproveModal({
  open,
  adrTitle,
  isSubmitting = false,
  onClose,
  onConfirm,
}: ADRApproveModalProps) {
  const titleId = useId();
  const descriptionId = useId();

  const [rationale, setRationale] = useState("");
  const [sanitizationConfirmed, setSanitizationConfirmed] = useState(false);

  const canSubmit =
    rationale.trim().length > 0 &&
    sanitizationConfirmed &&
    !isSubmitting;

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
      maxWidthClassName="max-w-lg"
      dismissLocked={isSubmitting}
    >
      <div className="space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="rounded-lg border border-[#145c48] bg-[#10382e] p-2.5">
              <CheckCircle2 className="h-5 w-5 text-[#00e599]" />
            </div>

            <div>
              <h2
                id={titleId}
                className="text-lg font-semibold text-[#e2e8f0]"
              >
                Approve ADR
              </h2>
              <p
                id={descriptionId}
                className="mt-1 text-xs leading-5 text-[#8993a7]"
              >
                Approve this sanitized architectural decision.
              </p>
            </div>
          </div>

          <ModalCloseButton
            onClick={handleClose}
            disabled={isSubmitting}
            label="Close approval dialog"
          />
        </div>

        <div className="rounded-lg border border-[#293344] bg-[#111722] p-3">
          <p className="text-[9px] font-semibold tracking-wider text-[#7c879d]">
            SELECTED ADR
          </p>
          <p className="mt-1 break-words text-sm font-medium text-[#dce4ef]">
            {adrTitle}
          </p>
        </div>

        <div>
          <label
            htmlFor={`${titleId}-rationale`}
            className="mb-2 block text-xs font-medium text-[#cbd5e1]"
          >
            Approval rationale <span className="text-[#f87171]">*</span>
          </label>

          <textarea
            id={`${titleId}-rationale`}
            value={rationale}
            onChange={(event) => setRationale(event.target.value)}
            maxLength={2000}
            rows={4}
            placeholder="Explain why this architectural decision is safe and suitable for approval..."
            disabled={isSubmitting}
            className="w-full resize-y rounded-lg border border-[#30394b] bg-[#111722] px-3 py-2.5 text-xs leading-5 text-[#e2e8f0] outline-none placeholder:text-[#657087] focus:border-[#00b981] disabled:opacity-50"
          />

          <p className="mt-1 text-right text-[10px] text-[#737f94]">
            {rationale.length}/2000 characters
          </p>
        </div>

        <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-[#245442] bg-[#102820] p-3">
          <input
            type="checkbox"
            checked={sanitizationConfirmed}
            onChange={(event) =>
              setSanitizationConfirmed(event.target.checked)
            }
            disabled={isSubmitting}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[#00e599]"
          />

          <span>
            <span className="flex items-center gap-1.5 text-xs font-medium text-[#b8f5dc]">
              <ShieldCheck className="h-3.5 w-3.5" />
              Sanitization verified
            </span>
            <span className="mt-1 block text-[10px] leading-4 text-[#8bb9a7]">
              I have reviewed the Raw vs Sanitized diff and confirm that
              sensitive information has been properly removed.
            </span>
          </span>
        </label>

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
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#00d99a] px-4 py-2.5 text-xs font-semibold text-[#071b17] transition hover:bg-[#20efb0] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CheckCircle2 className="h-4 w-4" />
            {isSubmitting ? "Approving..." : "Confirm Approval"}
          </button>
        </div>
      </div>
    </ProjectModalShell>
  );
}
