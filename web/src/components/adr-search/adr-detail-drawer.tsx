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
        className="whitespace-pre-line text-[12.5px] leading-[19px] text-[#cbd5e1]"
      >
        {parts.map((part, idx) =>
          REDACTED_TOKEN_EXACT_REGEX.test(part) ? (
            <mark
              key={idx}
              className="mx-0.5 inline-block rounded border border-[#00e599]/35 bg-[#00e599]/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#00e599]"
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
      className="fixed inset-0 m-0 h-dvh max-h-dvh w-screen max-w-none overflow-hidden border-0 bg-transparent p-0 text-[#f8fafc] backdrop:bg-[#050811]/70 backdrop:backdrop-blur-[2px] open:flex open:justify-end"
    >
      {item && (
        <div
          ref={panelRef}
          className="flex h-full w-full max-w-[560px] flex-col overflow-hidden border-l border-[#1e2636] bg-[#0f1422] shadow-2xl"
        >
          {/* Drawer Header */}
          <header className="shrink-0 border-b border-[#1e2636] px-6 py-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {similarityLabel && (
                  <span
                    data-testid="adr-drawer-similarity"
                    className="rounded border border-[#00e599]/45 bg-[#00e599]/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-[#00e599]"
                  >
                    {similarityLabel} similarity
                  </span>
                )}
                <span className="rounded border border-[#a78bfa]/35 bg-[#a78bfa]/15 px-2 py-0.5 font-mono text-[10px] font-medium text-[#a78bfa]">
                  {item.visibility}
                </span>
                {item.sanitization_verified && (
                  <span className="inline-flex items-center gap-1 rounded border border-[#00e599]/30 bg-[#00e599]/10 px-2 py-0.5 font-mono text-[10px] font-medium text-[#00e599]">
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
                className="flex size-7 shrink-0 items-center justify-center rounded-[6px] border border-[#252f44] bg-[#151c2e] text-[#94a3b8] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>

            <h1
              id={titleId}
              data-testid="adr-drawer-title"
              className="mt-3 text-[17px] font-bold leading-[23px] text-[#f8fafc]"
            >
              {item.title}
            </h1>

            <p className="mt-1.5 font-mono text-[11px] font-medium text-[#64748b]">
              {formatShortAdrId(item.id)} · Pattern:{" "}
              {item.architecture_pattern ?? "General"} · {item.redaction_count}{" "}
              {item.redaction_count === 1 ? "Redaction" : "Redactions"}
            </p>
          </header>

          {/* Scrollable Decision Body */}
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
            <section
              aria-label="Anonymized architectural decision summary"
              className="space-y-3 rounded-[8px] border border-[#1e2636] bg-[#070a12] p-4"
            >
              <h2 className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#00e599]">
                Anonymized Decision Record
              </h2>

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
                  className="text-[12px] italic text-[#64748b]"
                >
                  No anonymized decision narrative was recorded for this ADR.
                </p>
              )}
            </section>

            {/* 2x2 Provenance Metadata Grid */}
            <section aria-label="ADR provenance metadata">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="rounded-[6px] border border-[#1e2636] bg-[#0a0e18] p-3">
                  <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-[#64748b]">
                    Project Scope
                  </p>
                  <p className="mt-1 truncate text-[12px] font-semibold text-[#f8fafc]">
                    {projectName}
                  </p>
                </div>

                <div className="rounded-[6px] border border-[#1e2636] bg-[#0a0e18] p-3">
                  <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-[#64748b]">
                    Governance Status
                  </p>
                  <p className="mt-1 font-mono text-[11.5px] font-semibold text-[#00e599]">
                    {item.status.toUpperCase()} ·{" "}
                    {item.sanitization_verified ? "Verified" : "Unverified"}
                  </p>
                </div>

                <div className="rounded-[6px] border border-[#1e2636] bg-[#0a0e18] p-3">
                  <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-[#64748b]">
                    Source Commit SHA
                  </p>
                  <p className="mt-1 truncate font-mono text-[11.5px] font-semibold text-[#f8fafc]">
                    {item.source_commit_sha
                      ? item.source_commit_sha.slice(0, 12)
                      : "Not linked"}
                  </p>
                </div>

                <div className="rounded-[6px] border border-[#1e2636] bg-[#0a0e18] p-3">
                  <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-[#64748b]">
                    Approved At
                  </p>
                  <p className="mt-1 font-mono text-[11.5px] font-semibold text-[#f8fafc]">
                    {formatUtcTimestamp(item.approved_at)}
                  </p>
                </div>
              </div>
            </section>

            {/* Redaction Audit Strip */}
            <div
              data-testid="adr-drawer-redaction-strip"
              className="rounded-[6px] border border-[#00e599]/30 bg-[#00e599]/[0.08] px-3.5 py-2.5 font-mono text-[11px] font-medium text-[#00e599]"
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
          <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-[#1e2636] bg-[#0a0e18] px-6 py-3.5">
            <div>
              {canAccessGovernance && (
                <Link
                  href="/adr-governance"
                  data-testid="adr-drawer-governance-link"
                  className="inline-flex items-center gap-1.5 rounded-[6px] border border-[#00e599]/40 bg-[#00e599]/[0.08] px-3.5 py-2 text-[12px] font-semibold text-[#00e599] transition-colors hover:bg-[#00e599]/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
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
              className="rounded-[6px] border border-[#252f44] bg-[#151c2e] px-4 py-2 text-[12px] font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
            >
              Close Drawer
            </button>
          </footer>
        </div>
      )}
    </dialog>
  );
}
