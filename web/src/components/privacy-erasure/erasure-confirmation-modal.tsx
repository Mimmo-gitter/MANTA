"use client";

import { useId, useState, type FormEvent } from "react";
import { Loader2, TriangleAlert, X } from "lucide-react";
import {
  formatProviderLabel,
  getContributorDisplayName,
  getPseudonymShortRef,
  isErasureConfirmationValid,
} from "@/lib/contributors-api";
import { cn } from "@/lib/utils";
import type { ContributorSummaryResponse } from "@/types/contributors";
import {
  MetaField,
  ModalDialog,
  PRIVACY_FOCUS_RING,
  SECONDARY_BUTTON_CLASS,
  SECTION_LABEL_CLASS,
} from "./privacy-primitives";

interface ErasureConfirmationModalProps {
  open: boolean;
  contributor: ContributorSummaryResponse | null;
  tenantName: string;
  tenantLabel: string;
  isSubmitting: boolean;
  onCancel: () => void;
  onConfirm: (contributor: ContributorSummaryResponse) => void;
}

/**
 * Step 2: irreversible typed confirmation. The destructive action stays disabled
 * until the acknowledgement is checked AND the exact (case-sensitive) pseudonym
 * reference is typed. Mount with a fresh `key` per attempt to reset inputs.
 */
export function ErasureConfirmationModal({
  open,
  contributor,
  tenantName,
  tenantLabel,
  isSubmitting,
  onCancel,
  onConfirm,
}: ErasureConfirmationModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const ackId = useId();
  const inputId = useId();
  const hintId = useId();
  const [acknowledged, setAcknowledged] = useState(false);
  const [typed, setTyped] = useState("");

  if (!contributor) return null;

  const shortRef = getPseudonymShortRef(contributor.pseudonym_id);
  const phraseMatches = isErasureConfirmationValid(typed, contributor.pseudonym_id);
  const canSubmit = acknowledged && phraseMatches && !isSubmitting && !contributor.is_erased;
  const showMismatch = typed.length > 0 && !phraseMatches;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    onConfirm(contributor);
  };

  return (
    <ModalDialog
      open={open}
      onClose={onCancel}
      locked={isSubmitting}
      labelledBy={titleId}
      describedBy={descriptionId}
      variant="modal"
      testId="erasure-confirmation-modal"
      panelClassName="border-[#ef4444]/70"
    >
      <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col" noValidate>
        <header className="flex items-center justify-between gap-3 border-b border-[#262d3d] px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="flex size-9 items-center justify-center rounded-lg border border-[#ef4444]/50 bg-[#3b1418]">
              <TriangleAlert className="size-4 text-[#f87171]" aria-hidden="true" />
            </span>
            <h2 id={titleId} className="text-[1rem] font-semibold text-[#f1f5f9]">
              Confirm Permanent Erasure
            </h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={isSubmitting}
            aria-label="Close confirmation dialog"
            className={cn(
              "flex size-9 items-center justify-center rounded-lg border border-[#2b3344] bg-[#161b27] text-[#94a3b8] hover:text-white disabled:opacity-50",
              PRIVACY_FOCUS_RING,
            )}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
          <p
            id={descriptionId}
            className="rounded-xl border border-[#ef4444]/55 bg-[#2a1418] px-4 py-3 text-[0.8125rem] leading-5 text-[#e2e8f0]"
          >
            This action permanently destroys contributor personal data, KMS salt linkage, and
            vector attribution within{" "}
            <code className="break-all font-mono text-[0.78125rem]">{tenantLabel}</code>. It cannot be
            undone.
          </p>

          <dl className="grid grid-cols-1 gap-4 rounded-xl border border-[#2b3344] bg-[#1e2432] px-4 py-3.5 sm:grid-cols-2">
            <MetaField label="Pseudonym Ref">
              <span className="font-mono text-[0.78125rem] text-[#38bdf8]" title={contributor.pseudonym_id}>
                #{shortRef}
              </span>
            </MetaField>
            <MetaField label="Contributor">
              <span className="font-mono text-[0.78125rem]">{getContributorDisplayName(contributor)}</span>
            </MetaField>
            <MetaField label="Provider">
              {formatProviderLabel(contributor.provider)}{" "}
              <span className="font-mono text-[0.75rem] text-[#94a3b8]">
                {contributor.external_actor_id}
              </span>
            </MetaField>
            <MetaField label="Tenant Scope">{tenantName}</MetaField>
          </dl>

          <label
            htmlFor={ackId}
            className="flex cursor-pointer items-start gap-2.5 text-[0.8125rem] leading-5 text-[#e2e8f0]"
          >
            <input
              id={ackId}
              type="checkbox"
              checked={acknowledged}
              disabled={isSubmitting}
              onChange={(event) => setAcknowledged(event.target.checked)}
              data-testid="erasure-ack-checkbox"
              autoFocus
              className="mt-0.5 size-4 shrink-0 rounded-full border-[#475569] bg-[#131824] text-[#ef4444] focus:ring-[#ef4444] focus:ring-offset-[#181d29]"
            />
            I understand that this operation is permanent and cannot be undone.
          </label>

          <div>
            <label htmlFor={inputId} className={cn(SECTION_LABEL_CLASS, "mb-1.5 block")}>
              Type <span className="font-mono font-semibold normal-case text-[#e2e8f0]">{shortRef}</span>{" "}
              to confirm
            </label>
            <input
              id={inputId}
              type="text"
              value={typed}
              disabled={isSubmitting}
              onChange={(event) => setTyped(event.target.value)}
              placeholder={shortRef}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-invalid={showMismatch}
              aria-describedby={hintId}
              data-testid="erasure-confirm-input"
              className={cn(
                "h-10 w-full rounded-lg border bg-[#131824] px-3 font-mono text-[0.8125rem] text-[#e2e8f0] placeholder:text-[#475569] focus:outline-none focus:ring-1",
                showMismatch
                  ? "border-[#ef4444]/70 focus:ring-[#ef4444]"
                  : phraseMatches
                    ? "border-[#00e599]/60 focus:ring-[#00e599]"
                    : "border-[#2b3344] focus:border-[#ef4444]/60 focus:ring-[#ef4444]",
              )}
            />
            <p id={hintId} className="mt-1.5 text-[0.75rem] text-[#8a94a8]" aria-live="polite">
              {showMismatch
                ? "Does not match. The reference is case-sensitive — type it exactly."
                : "The first 12 characters of the contributor pseudonym (case-sensitive)."}
            </p>
          </div>
        </div>

        <footer className="flex justify-end gap-2.5 border-t border-[#262d3d] bg-[#151a24] px-6 py-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={isSubmitting}
            className={SECONDARY_BUTTON_CLASS}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            aria-disabled={!canSubmit}
            data-testid="erasure-confirm-submit"
            className={cn(
              "inline-flex h-9 items-center justify-center gap-2 rounded-lg border px-4 text-[0.8125rem] font-semibold transition-colors",
              PRIVACY_FOCUS_RING,
              canSubmit
                ? "border-[#ef4444] bg-[#c81e1e] text-white hover:bg-[#dc2626]"
                : "cursor-not-allowed border-[#ef4444]/50 bg-[#3b1418] text-[#f87171]",
            )}
          >
            {isSubmitting && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {isSubmitting ? "Erasing…" : "Confirm Erasure"}
          </button>
        </footer>
      </form>
    </ModalDialog>
  );
}
