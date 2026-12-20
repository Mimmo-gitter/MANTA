"use client";

import { useId } from "react";
import { CheckCircle2, ArrowRight } from "lucide-react";

import { ProjectModalShell } from "@/components/projects/project-modal-shell";

interface ADRApprovalSuccessModalProps {
  open: boolean;
  adrId: string;
  onReturn: () => void;
}

export function ADRApprovalSuccessModal({
  open,
  adrId,
  onReturn,
}: ADRApprovalSuccessModalProps) {
  const titleId = useId();
  const descriptionId = useId();

  const displayId = `ADR-${adrId.slice(0, 8).toUpperCase()}`;

  return (
    <ProjectModalShell
      open={open}
      onClose={onReturn}
      titleId={titleId}
      descriptionId={descriptionId}
      accentTone="emerald"
      maxWidthClassName="max-w-[440px]"
    >
      <div className="flex w-full flex-col items-center px-7 py-6 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-[#145c48] bg-[#10382e]">
          <CheckCircle2 className="h-6 w-6 text-[#00e599]" />
        </div>

        <h2 id={titleId} className="text-base font-semibold text-[#e2e8f0]">
          ADR Approved
        </h2>

        <span className="mt-2 inline-flex items-center gap-1.5 border border-[#245442] bg-[#102820] px-2 py-1 font-mono text-[0.6875rem] text-[#9ce8c5]">
          <span className="h-1 w-1 rounded-full bg-[#00e599]" />
          {displayId}
        </span>

        <p
          id={descriptionId}
          className="mt-3 text-[0.6875rem] leading-5 text-[#8993a7]"
        >
          The ADR has been approved for the tenant&apos;s private repository.
        </p>

        <button
          type="button"
          onClick={onReturn}
          className="mt-5 flex w-full items-center justify-center gap-2 bg-[#00e599] px-4 py-3 text-xs font-semibold text-[#071b17] transition hover:bg-[#20efb0]"
        >
          Return to ADR Review
          <ArrowRight className="h-3 w-3" />
        </button>
      </div>
    </ProjectModalShell>
  );
}
