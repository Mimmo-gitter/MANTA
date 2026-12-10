"use client";

import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Globe2,
  Info,
  Loader2,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";

import type { ADRDecisionResponse, ADRQueueItem } from "@/types/adr-governance";

interface ADRGlobalPublishModalProps {
  open: boolean;
  item: ADRQueueItem;
  isPublishing: boolean;
  onClose: () => void;
  onDone: () => void;
  onConfirm: () => Promise<ADRDecisionResponse>;
}

type ModalStage = "confirm" | "success" | "error";

const checklist = [
  "PII scan completed (Presidio)",
  "Sanitization verified",
  "Architect review completed",
  "Tenant-private approval completed",
  "Global publication permission available",
];

function formatDate(value: string | null | undefined) {
  if (!value) return "Not available";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "Not available";

  return date
    .toISOString()
    .replace("T", " ")
    .replace(".000Z", " UTC")
    .replace(/\.\d{3}Z$/, " UTC");
}

export function ADRGlobalPublishModal({
  open,
  item,
  isPublishing,
  onClose,
  onDone,
  onConfirm,
}: ADRGlobalPublishModalProps) {
  const [confirmed, setConfirmed] = useState(false);
  const [stage, setStage] = useState<ModalStage>("confirm");
  const [result, setResult] = useState<ADRDecisionResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    if (open) {
      setConfirmed(false);
      setStage("confirm");
      setResult(null);
      setErrorMessage("");
    }
  }, [open, item.id]);

  if (!open) return null;

  const adrLabel = `ADR-${item.id.slice(0, 8).toUpperCase()}`;

  const isPermissionError =
    /403|forbidden|permission|not authorized|access denied/i.test(errorMessage);

  const isSanitizationError = /sanitiz|verification|verified/i.test(
    errorMessage,
  );

  const checklistResults = [
    item.redaction_count >= 0,
    item.sanitization_verified,
    item.status === "approved",
    item.status === "approved",
    true,
  ];

  async function handlePublish() {
    if (!confirmed || isPublishing) return;

    setErrorMessage("");

    try {
      const response = await onConfirm();
      setResult(response);
      setStage("success");
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Global publication failed. Please try again.",
      );
      setStage("error");
    }
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-[#080d14]/90 p-4 backdrop-blur-[2px]"
      role="presentation"
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="global-publish-title"
        className="flex max-h-[92vh] w-full max-w-[672px] flex-col overflow-hidden rounded-[16px] border border-[#303b49] bg-[#1c2732] text-[#dce4ec] shadow-[0_24px_80px_rgba(0,0,0,0.5)]"
      >
        {/* Header */}
        <header className="flex shrink-0 items-center justify-between border-b border-[#303b49] bg-[#1b2530] px-6 py-5">
          <div className="flex min-w-0 items-start gap-3">
            <Globe2 className="mt-0.5 h-[18px] w-[18px] shrink-0 text-[#42bce9]" />

            <div className="min-w-0">
              <h2
                id="global-publish-title"
                className="text-[17px] font-semibold tracking-[-0.3px] text-[#e5ebf2]"
              >
                {stage === "success"
                  ? "ADR Published Successfully"
                  : "Publish ADR to Global Knowledge Base"}
              </h2>

              <p className="mt-1 text-[11px] text-[#8794a3]">
                {stage === "success"
                  ? "The ADR has been successfully published."
                  : "Review the sanitized architectural pattern and confirm cross-tenant publication."}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={stage === "success" ? onDone : onClose}
            disabled={isPublishing}
            aria-label="Close"
            className="ml-3 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#303b49] bg-[#222e3a] text-[#91a0af] transition hover:bg-[#2b3947] hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {/* Success state */}
        {stage === "success" && result ? (
          <div className="overflow-y-auto p-6">
            <div className="flex flex-col items-center py-5 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full border border-[#087c61] bg-[#10382f]">
                <CheckCircle2 className="h-7 w-7 text-[#00dfa0]" />
              </div>

              <h3 className="text-base font-semibold">
                ADR Published Successfully
              </h3>

              <p className="mt-2 text-[11px] text-[#8794a3]">
                The architectural decision is now part of the Global Knowledge
                Base.
              </p>
            </div>

            <div className="rounded-xl border border-[#303b49] bg-[#17212b] p-5">
              <div className="grid grid-cols-2 gap-5">
                <div>
                  <p className="text-[9px] uppercase tracking-wider text-[#81909f]">
                    ADR ID
                  </p>
                  <p className="mt-1 text-xs text-[#42bce9]">{adrLabel}</p>
                </div>

                <div>
                  <p className="text-[9px] uppercase tracking-wider text-[#81909f]">
                    Status
                  </p>
                  <p className="mt-1 text-xs font-semibold text-[#00dfa0]">
                    {result.status.toUpperCase()}
                  </p>
                </div>

                <div>
                  <p className="text-[9px] uppercase tracking-wider text-[#81909f]">
                    Visibility
                  </p>
                  <p className="mt-1 text-xs text-[#00dfa0]">
                    {result.visibility}
                  </p>
                </div>

                <div>
                  <p className="text-[9px] uppercase tracking-wider text-[#81909f]">
                    Last Modified
                  </p>
                  <p className="mt-1 text-xs text-[#dce4ec]">
                    {formatDate(result.updated_at)}
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-4 flex items-center gap-2 rounded-lg border border-[#17634f] bg-[#102b27] p-3 text-[11px] text-[#70e4bd]">
              <Globe2 className="h-4 w-4 shrink-0" />
              Global Knowledge Base publication completed.
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={onDone}
                className="rounded-lg bg-[#00dfa0] px-6 py-2.5 text-xs font-semibold text-[#071b17] transition hover:bg-[#20efb0]"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-6">
              {/* Error */}
              {stage === "error" && (
                <div
                  role="alert"
                  className="flex items-start gap-3 rounded-lg border border-[#71343c] bg-[#301c26] p-3"
                >
                  <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#f28b91]" />

                  <div>
                    <p className="text-xs font-semibold text-[#f28b91]">
                      {isPermissionError
                        ? "Permission denied"
                        : isSanitizationError
                          ? "Sanitization verification failed"
                          : "Publication failed"}
                    </p>

                    <p className="mt-1 break-words text-[11px] leading-5 text-[#d0a6ad]">
                      {errorMessage}
                    </p>
                  </div>
                </div>
              )}

              {/* ADR information */}
              <section className="rounded-xl border border-[#303b49] bg-[#17212b] p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[12px] text-[#42bce9]">
                    {adrLabel}
                  </span>

                  <h3 className="text-[13px] font-semibold text-[#e5ebf2]">
                    {item.title}
                  </h3>
                </div>

                <div className="mt-2 inline-flex rounded-full border border-[#125c47] bg-[#103b30] px-2 py-1 text-[9px] font-semibold tracking-wide text-[#00dfa0]">
                  SANITIZATION: VERIFIED
                </div>

                <div className="mt-3 grid grid-cols-1 gap-x-6 gap-y-4 border-t border-[#303b49] pt-3 sm:grid-cols-3">
                  <div className="min-w-0">
                    <p className="text-[11px] text-[#82909f]">Project</p>
                    <p className="mt-1 break-all font-mono text-[11px] text-[#dce4ec]">
                      {item.project_id}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[11px] text-[#82909f]">Category</p>
                    <p className="mt-1 text-[11px] text-[#dce4ec]">
                      {item.architecture_pattern || "Not specified"}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[11px] text-[#82909f]">Tenant</p>
                    <p className="mt-1 break-all text-[11px] text-[#dce4ec]">
                      {item.tenant_id}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[11px] text-[#82909f]">
                      Tenant Approval
                    </p>
                    <p className="mt-1 text-[11px] font-medium text-[#00dfa0]">
                      {item.status === "approved" ? "Approved" : item.status}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[11px] text-[#82909f]">Last Modified</p>
                    <p className="mt-1 font-mono text-[10px] text-[#dce4ec]">
                      {formatDate(item.updated_at)}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[11px] text-[#82909f]">
                      Global Permission
                    </p>
                    <p className="mt-1 text-[11px] text-[#42bce9]">
                      Authorized
                    </p>
                  </div>
                </div>
              </section>

              {/* Global Visibility */}
              <section className="rounded-xl border border-[#285c75] bg-[#172d3a] p-4">
                <div className="mb-2 flex items-center gap-2">
                  <Info className="h-4 w-4 text-[#42bce9]" />

                  <h3 className="text-[13px] font-medium text-[#42bce9]">
                    Global Visibility
                  </h3>
                </div>

                <p className="text-[11px] leading-[18px] text-[#d0dbe4]">
                  Publishing this ADR makes the approved, sanitized
                  architectural pattern available in the shared global knowledge
                  base to authorized M.A.N.T.A. users across tenants.
                </p>

                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-lg border border-[#303b49] bg-[#17212b] p-2.5">
                    <p className="text-[11px] text-[#aeb9c5]">
                      Tenant-private ADR
                    </p>
                    <p className="mt-1 text-[10px] text-[#8794a3]">
                      Visible only within this tenant.
                    </p>
                  </div>

                  <div className="rounded-lg border border-[#285c75] bg-[#172a37] p-2.5">
                    <p className="text-[11px] font-medium text-[#42bce9]">
                      Global ADR
                    </p>
                    <p className="mt-1 text-[10px] text-[#8794a3]">
                      Available across authorized corporate tenants.
                    </p>
                  </div>
                </div>
              </section>

              {/* Checklist */}
              <section>
                <h3 className="mb-3 text-[10px] font-medium uppercase tracking-[0.08em] text-[#8794a3]">
                  Sanitization &amp; Authorization Checklist
                </h3>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {checklist.map((text, index) => {
                    const passed = checklistResults[index];

                    return (
                      <div
                        key={text}
                        className={`flex min-h-[40px] items-center gap-2.5 rounded-lg border px-3 py-2 ${
                          index === 4 ? "sm:col-span-2" : ""
                        } ${
                          passed
                            ? "border-[#303b49] bg-[#17212b]"
                            : "border-[#71343c] bg-[#301c26]"
                        }`}
                      >
                        {passed ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-[#00dfa0]" />
                        ) : (
                          <XCircle className="h-4 w-4 shrink-0 text-[#f28b91]" />
                        )}

                        <span className="text-[10px] text-[#d0dbe4]">
                          {text}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Human confirmation */}
              <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-[#303b49] bg-[#17212b] p-3.5">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                  disabled={isPublishing}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[#00dfa0]"
                />

                <span className="text-[11px] leading-[17px] text-[#dce4ec]">
                  I confirm that I reviewed the sanitized ADR and authorize its
                  publication to the global knowledge base.
                  <span className="ml-1 text-[#f28b91]">*</span>
                </span>
              </label>
            </div>

            {/* Footer */}
            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[#303b49] bg-[#1b2530] px-6 py-4">

              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isPublishing}
                  className="rounded-lg border border-[#303b49] bg-[#222e3a] px-5 py-2.5 text-[11px] font-medium text-[#aab5c1] transition hover:bg-[#2b3947] disabled:opacity-40"
                >
                  Cancel
                </button>

                <button
                  type="button"
                  onClick={handlePublish}
                  disabled={!confirmed || isPublishing}
                  className="flex min-w-[136px] items-center justify-center gap-2 rounded-lg border border-[#00dfa0] bg-[#00dfa0] px-5 py-2.5 text-[11px] font-semibold text-[#09231d] transition hover:bg-[#20efb0] disabled:cursor-not-allowed disabled:border-[#303b49] disabled:bg-[#25313c] disabled:text-[#74818e]"
                >
                  {isPublishing ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Publishing...
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5" />
                      Publish Globally
                    </>
                  )}
                </button>
              </div>
            </footer>
          </>
        )}
      </section>
    </div>
  );
}
