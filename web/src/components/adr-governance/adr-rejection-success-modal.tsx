"use client";

import { useId } from "react";
import { Ban, ArrowRight } from "lucide-react";

import { ProjectModalShell } from "@/components/projects/project-modal-shell";

interface ADRRejectionSuccessModalProps {
  open: boolean;
  adrId: string;
  onReturn: () => void;
}

export function ADRRejectionSuccessModal({
  open,
  adrId,
  onReturn,
}: ADRRejectionSuccessModalProps) {
  const titleId = useId();
  const descriptionId = useId();

  const displayId = `ADR-${adrId.slice(0, 8).toUpperCase()}`;

  return (
    <ProjectModalShell
      open={open}
      onClose={onReturn}
      titleId={titleId}
      descriptionId={descriptionId}
      accentTone="danger"
      maxWidthClassName="max-w-[440px]"
    >
      <div className="flex w-full flex-col items-center px-7 py-6 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-[#71343c] bg-[#3b2028]">
          <Ban className="h-6 w-6 text-[#f87171]" />
        </div>

        <h2 id={titleId} className="text-base font-semibold text-[#e2e8f0]">
          ADR Rejected
        </h2>

        <span className="mt-2 inline-flex items-center gap-1.5 border border-[#71343c] bg-[#2b1c25] px-2 py-1 font-mono text-[0.6875rem] text-[#fca5a5]">
          <span className="h-1.5 w-1.5 rounded-full bg-[#f87171]" />
          {displayId}
        </span>

        <p
          id={descriptionId}
          className="mt-3 text-[0.6875rem] leading-5 text-[#8993a7]"
        >
          The proposal has been marked as rejected. All policy drift flags and
          zero-trust verification criteria remain sealed in the compliance
          ledger.
        </p>

        <button
          type="button"
          onClick={onReturn}
          className="mt-5 flex w-full items-center justify-center gap-2 bg-[#29232e] px-4 py-3 text-xs font-semibold text-[#e2d5dc] transition hover:bg-[#3b2934]"
        >
          Close &amp; Return to ADR Review
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </ProjectModalShell>
  );
}
