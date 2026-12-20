"use client";

import Link from "next/link";
import { useEffect, useId, useRef } from "react";
import { ArrowUpRight, ShieldCheck, X } from "lucide-react";
import {
  extractRedactedTokens,
  formatShortAdrId,
  formatSimilarityPercent,
  formatUtcTimestamp,
} from "@/lib/adr-search-api";
import type { ADRSearchResultItem } from "@/types/adr-search";

interface ADRDetailDrawerProps {
  item: ADRSearchResultItem | null;
  open: boolean;
  projectName: string;
  canAccessGovernance: boolean;
  onClose: () => void;
}

const REDACTED_TOKEN_SPLIT_REGEX = /(\[(?:REDACTED|INTERNAL|TENANT)_[A-Z0-9_]+\])/g;
const REDACTED_TOKEN_EXACT_REGEX = /^\[(?:REDACTED|INTERNAL|TENANT)_[A-Z0-9_]+\]$/;

function renderHighlightedDecisionText(text: string) {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  return paragraphs.map((paragraph, pIdx) => {
    const parts = paragraph.split(REDACTED_TOKEN_SPLIT_REGEX);
    return (
      <p
        key={pIdx}
        className="whitespace-pre-line text-[0.78125rem] leading-[1.1875rem] text-[#cbd5e1]"
      >
        {parts.map((part, idx) =>
          REDACTED_TOKEN_EXACT_REGEX.test(part) ? (
            <mark
              key={idx}
              className="mx-0.5 inline-block rounded border border-[#00e599]/35 bg-[#00e599]/10 px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium text-[#00e599]"
            >
              {part}
            </mark>
          ) : (
            part
          ),
        )}
      </p>
    );
  });
}

export function ADRDetailDrawer({
  item,
  open,
  projectName,
  canAccessGovernance,
  onClose,
}: ADRDetailDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && item) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, item]);

  // Fallback for browsers without native HTMLDialogElement `closedby="any"` (e.g. Safari)
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    if ("closedBy" in HTMLDialogElement.prototype) return;

    let pressedOutside = false;
    const isOutsidePanel = (event: PointerEvent): boolean => {
      const rect = panelRef.current?.getBoundingClientRect();
      if (!rect) return false;
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };

    const handlePointerDown = (event: PointerEvent) => {
      pressedOutside = isOutsidePanel(event);
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutsidePanel(event)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("pointerdown", handlePointerDown);
    dialog.addEventListener("pointerup", handlePointerUp);
    return () => {
      dialog.removeEventListener("pointerdown", handlePointerDown);
      dialog.removeEventListener("pointerup", handlePointerUp);
    };
  }, [open]);

  const similarityLabel = item ? formatSimilarityPercent(item.similarity) : null;
  const redactedTokens = item
    ? extractRedactedTokens(item.decision_summary)
    : [];

  return (
    <dialog
      ref={dialogRef}
      data-testid="adr-detail-drawer"
      aria-labelledby={titleId}
      {...({ closedby: "any" } as Record<string, string>)}
      onClose={() => {
        if (open) {
          onClose();
        }
      }}
      className="fixed inset-0 !m-0 h-dvh max-h-dvh w-full max-w-none overflow-hidden border-0 bg-transparent p-0 text-[#f8fafc] outline-none backdrop:bg-[#050811]/70 backdrop:backdrop-blur-[2px] open:flex open:justify-end"
    >
      {item && (
        <div
          ref={panelRef}
          className="flex h-full w-full max-w-[560px] flex-col overflow-hidden border-l border-[#292e3d] bg-[#111522] shadow-2xl"
        >
          {/* Drawer Header */}
          <header className="shrink-0 border-b border-[#292e3d] bg-[#1d2230] px-4 py-4 sm:px-6 sm:py-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {similarityLabel && (
                  <span
                    data-testid="adr-drawer-similarity"
                    className="rounded border border-[#00e599]/45 bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#00e599]"
                  >
                    {similarityLabel} similarity
                  </span>
                )}
                <span className="rounded border border-[#a78bfa]/35 bg-[#a78bfa]/15 px-2 py-0.5 font-mono text-[0.6875rem] font-medium text-[#a78bfa]">
                  {item.visibility}
                </span>
                {item.sanitization_verified && (
                  <span className="inline-flex items-center gap-1 rounded border border-[#103c32] bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-medium text-[#00e599]">
                    <ShieldCheck className="size-3" aria-hidden="true" />
                    <span>SANITIZATION VERIFIED</span>
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close ADR detail drawer"
                data-testid="adr-drawer-close-icon"
                className="flex size-7 shrink-0 items-center justify-center rounded-md border border-[#293651] bg-[#111522] text-[#929bad] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>

            <h2
              id={titleId}
              data-testid="adr-drawer-title"
              className="mt-3 text-[1.0625rem] font-semibold leading-[1.4375rem] text-[#e2e4ef]"
            >
              {item.title}
            </h2>

            <p className="mt-1.5 font-mono text-[0.6875rem] font-medium text-[#36d5df]">
              {formatShortAdrId(item.id)} · Pattern:{" "}
              {item.architecture_pattern ?? "General"} · {item.redaction_count}{" "}
              {item.redaction_count === 1 ? "Redaction" : "Redactions"}
            </p>
          </header>

          {/* Scrollable Decision Body */}
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
            <section
              aria-label="Anonymized architectural decision summary"
              className="space-y-3 rounded-lg border border-[#252d3d] bg-[#0e121e] p-4"
            >
              <h3 className="font-mono text-[0.6875rem] font-bold uppercase tracking-[0.08em] text-[#00e599]">
                Anonymized Decision Record
              </h3>

              {item.decision_summary && item.decision_summary.trim() ? (
                <div
                  data-testid="adr-drawer-summary"
                  className="space-y-3"
                >
                  {renderHighlightedDecisionText(item.decision_summary)}
                </div>
              ) : (
                <p
                  data-testid="adr-drawer-summary"
                  className="text-xs italic text-[#929bad]"
                >
                  No anonymized decision narrative was recorded for this ADR.
                </p>
              )}
            </section>

            {/* 2x2 Provenance Metadata Grid */}
            <section aria-label="ADR provenance metadata">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="rounded-lg border border-[#252d3d] bg-[#191e2b] p-3">
                  <p className="font-mono text-[0.6875rem] font-medium uppercase tracking-[0.06em] text-[#929bad]">
                    Project Scope
                  </p>
                  <p className="mt-1 truncate text-xs font-semibold text-[#e1e6f0]">
                    {projectName}
                  </p>
                </div>

                <div className="rounded-lg border border-[#252d3d] bg-[#191e2b] p-3">
                  <p className="font-mono text-[0.6875rem] font-medium uppercase tracking-[0.06em] text-[#929bad]">
                    Governance Status
                  </p>
                  <p className="mt-1 font-mono text-[0.71875rem] font-semibold text-[#00e599]">
                    {item.status.toUpperCase()} ·{" "}
                    {item.sanitization_verified ? "Verified" : "Unverified"}
                  </p>
                </div>

                <div className="rounded-lg border border-[#252d3d] bg-[#191e2b] p-3">
                  <p className="font-mono text-[0.6875rem] font-medium uppercase tracking-[0.06em] text-[#929bad]">
                    Source Commit SHA
                  </p>
                  <p className="mt-1 truncate font-mono text-[0.71875rem] font-semibold text-[#e1e6f0]">
                    {item.source_commit_sha
                      ? item.source_commit_sha.slice(0, 12)
                      : "Not linked"}
                  </p>
                </div>

                <div className="rounded-lg border border-[#252d3d] bg-[#191e2b] p-3">
                  <p className="font-mono text-[0.6875rem] font-medium uppercase tracking-[0.06em] text-[#929bad]">
                    Approved At
                  </p>
                  <p className="mt-1 font-mono text-[0.71875rem] font-semibold text-[#e1e6f0]">
                    {formatUtcTimestamp(item.approved_at)}
                  </p>
                </div>
              </div>
            </section>

            {/* Redaction Audit Strip */}
            <div
              data-testid="adr-drawer-redaction-strip"
              className="rounded-lg border border-[#00e599]/30 bg-[#103c32]/70 px-3.5 py-2.5 font-mono text-[0.6875rem] font-medium text-[#00e599]"
            >
              {redactedTokens.length > 0 ? (
                <span>Scrubbed Tokens: {redactedTokens.join(", ")}</span>
              ) : item.redaction_count > 0 ? (
                <span>
                  Presidio Sanitization: {item.redaction_count} sensitive
                  entity redactions verified
                </span>
              ) : (
                <span>
                  Presidio Sanitization Verified · 0 sensitive entity leaks
                  detected
                </span>
              )}
            </div>
          </div>

          {/* Drawer Footer */}
          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[#292e3d] bg-[#0e121e] px-4 py-3.5 sm:gap-3 sm:px-6">
            <div>
              {canAccessGovernance && (
                <Link
                  href={`/adr-governance/${encodeURIComponent(item.id)}/diff`}
                  data-testid="adr-drawer-governance-link"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#00e599]/40 bg-[#103c32] px-3.5 py-2 text-xs font-semibold text-[#00e599] transition-colors hover:bg-[#144a3d] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                >
                  <span>Governance Diff</span>
                  <ArrowUpRight className="size-3.5" aria-hidden="true" />
                </Link>
              )}
            </div>

            <button
              type="button"
              onClick={onClose}
              data-testid="adr-drawer-close-button"
              className="rounded-lg border border-[#292e3d] bg-[#1d2230] px-4 py-2 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
            >
              Close Drawer
            </button>
          </footer>
        </div>
      )}
    </dialog>
  );
}
