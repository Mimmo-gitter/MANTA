"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  FileCode2,
  FileText,
  Info,
  Loader2,
  ShieldCheck,
  X,
} from "lucide-react";

import { ADRGlobalPublishModal } from "./adr-global-publish-modal";
import type {
  ADRQueueItem,
  ADRDiffResponse,
  ADRDecisionResponse,
  ADRStatus,
} from "@/types/adr-governance";

interface ADRReviewDrawerProps {
  item: ADRQueueItem | null;
  diff: ADRDiffResponse | null;
  open: boolean;
  isDiffLoading?: boolean;
  diffError?: string | null;
  canReview?: boolean;
  isSubmitting?: boolean;
  canPublishGlobal?: boolean;
  isPublishing?: boolean;
  onPublishGlobal?: () => Promise<ADRDecisionResponse>;
  onClose: () => void;
  onApprove: () => void;
  onReject: () => void;
  onOpenDiff: () => void;
}

const colors = {
  background: "#11131f",
  card: "#191c2a",
  cardDark: "#0d101b",
  border: "#292d3e",
  text: "#e1e5ef",
  muted: "#8992a7",
  cyan: "#59dce5",
  green: "#00dfa0",
  yellow: "#f2bd62",
  red: "#f28b91",
};

function SectionCard({ children }: { children: React.ReactNode }) {
  return (
    <section
      className="border p-4"
      style={{
        backgroundColor: colors.card,
        borderColor: colors.border,
      }}
    >
      {children}
    </section>
  );
}

function SectionTitle({
  children,
  right,
}: {
  children: React.ReactNode;
  right?: React.ReactNode;
}) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3">
      <h3 className="font-mono text-[0.6875rem] font-semibold tracking-[0.13em] text-[#929bad]">
        {children}
      </h3>
      {right}
    </div>
  );
}

function StatusRow({
  label,
  value,
  color,
}: {
  label: string;
  value: string;
  color: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-[#292d3e] py-3 last:border-0 last:pb-0">
      <span className="text-[0.6875rem] text-[#929bad]">{label}</span>

      <span className="text-[0.6875rem] font-medium" style={{ color }}>
        {value}
      </span>
    </div>
  );
}

const statusBadgeStyles: Record<
  ADRStatus,
  { color: string; backgroundColor: string }
> = {
  pending_review: { color: "#f2bd62", backgroundColor: "#392e20" },
  approved: { color: "#00dfa0", backgroundColor: "#103c32" },
  rejected: { color: "#f28b91", backgroundColor: "#3b2028" },
  quarantined: { color: "#f87171", backgroundColor: "#351f29" },
  draft: { color: "#aeb8c9", backgroundColor: "#252d40" },
};

const statusBannerInfo: Record<
  ADRStatus,
  { iconColor: string; text: string }
> = {
  pending_review: {
    iconColor: "#65dcbf",
    text: "Review the sanitized architectural decision before approval and indexing.",
  },
  approved: {
    iconColor: "#00dfa0",
    text: "This ADR is approved and verified for tenant use. Use Publish as GLOBAL if authorized to share it cross-tenant.",
  },
  rejected: {
    iconColor: "#f28b91",
    text: "This ADR was rejected during governance review and is excluded from vector indexing.",
  },
  quarantined: {
    iconColor: "#f87171",
    text: "This ADR is quarantined. Review and indexing are disabled until the security issue is resolved.",
  },
  draft: {
    iconColor: "#aeb8c9",
    text: "This ADR is awaiting AI processing. Review will be available after sanitization is completed.",
  },
};

export function ADRReviewDrawer({
  item,
  diff,
  open,
  isSubmitting = false,
  canPublishGlobal = false,
  isPublishing = false,
  onPublishGlobal,
  onClose,
  onOpenDiff,
}: ADRReviewDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [isGlobalPublishModalOpen, setIsGlobalPublishModalOpen] =
    useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;

    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.showModal();
    }

    if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      setIsGlobalPublishModalOpen(false);
    }
  }, [open]);

  if (!item) return null;

  const categories = Object.entries(item.redaction_categories ?? {}).filter(
    ([, count]) => Number(count) > 0,
  );

  const canPerformGlobalPublish =
    canPublishGlobal &&
    item.status === "approved" &&
    item.sanitization_verified === true &&
    item.visibility !== "GLOBAL";

  const sanitizationStatus =
    item.status === "quarantined"
      ? "Failed"
      : item.status === "draft"
        ? "Awaiting Processing"
        : "Completed";

  const reviewStatus =
    item.status === "pending_review"
      ? "Pending Approval"
      : item.status === "approved"
        ? "Approved"
        : item.status === "rejected"
          ? "Rejected"
          : item.status === "quarantined"
            ? "Blocked"
            : "Awaiting Processing";

  const isIndexed = item.is_indexed === true;
  const badgeStyle = statusBadgeStyles[item.status];
  const banner = statusBannerInfo[item.status];

  const closeDrawer = () => {
    if (isSubmitting || isPublishing) return;
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      onCancel={(event) => {
        event.preventDefault();
        closeDrawer();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          closeDrawer();
        }
      }}
      style={{
        position: "fixed",
        inset: "0",
        margin: "0",
        padding: "0",
        width: "100vw",
        height: "100dvh",
        maxWidth: "100vw",
        maxHeight: "100dvh",
        transform: "none",
        border: "none",
        overflow: "hidden",
        background: "transparent",
      }}
      className="
    text-[#e1e5ef]
    backdrop:bg-black/60
    backdrop:backdrop-blur-[3px]
    open:flex
    open:justify-end
  "
    >
      <div
        className="
    flex
    h-full
    w-[min(545px,calc(100vw-220px))]
    flex-col
    overflow-hidden
    border-l
    border-[#292d3e]
    bg-[#11131f]
    shadow-2xl
    max-md:w-full
  "
      >
        {/* HEADER */}

        <header
          className="flex min-h-[72px] shrink-0 items-center justify-between border-b px-4 py-3 sm:px-6"
          style={{
            backgroundColor: colors.card,
            borderColor: colors.border,
          }}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center border"
              style={{
                backgroundColor: "#12332f",
                borderColor: "#244c49",
              }}
            >
              <FileText className="h-5 w-5" color={colors.cyan} />
            </div>

            <div className="min-w-0">
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <span className="font-mono text-[0.6875rem] font-semibold tracking-[0.15em] text-[#929bad]">
                  ADR GOVERNANCE REVIEW
                </span>

                <span
                  className="px-2 py-1 font-mono text-[0.6875rem] font-semibold"
                  style={badgeStyle}
                >
                  {item.status.replaceAll("_", " ").toUpperCase()}
                </span>
              </div>

              <h2 className="truncate text-[1.0625rem] font-semibold leading-tight">
                ADR Review
              </h2>
            </div>
          </div>

          <button
            type="button"
            onClick={closeDrawer}
            disabled={isSubmitting || isPublishing}
            aria-label="Close ADR review"
            className="ml-3 shrink-0 p-2 text-[#8992a7] transition hover:text-white disabled:opacity-40"
          >
            <X className="h-5 w-5" />
          </button>
        </header>

        {/* MAIN REVIEW CONTENT */}

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          {/* ADR SUMMARY */}

          <SectionCard>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span
                className="font-mono text-[0.6875rem] font-semibold tracking-wide"
                style={{ color: colors.cyan }}
              >
                ADR-{item.id.slice(0, 8).toUpperCase()}
              </span>

              <span
                className="shrink-0 px-3 py-1.5 font-mono text-[0.6875rem]"
                style={{
                  color: colors.cyan,
                  backgroundColor: "#12313a",
                }}
              >
                {item.redaction_count} Redactions
              </span>
            </div>

            <h3 className="break-words text-[1.0625rem] font-semibold leading-6">
              {item.title}
            </h3>

            {item.architecture_pattern && (
              <p className="mt-1 text-[0.6875rem] text-[#b3bac9]">
                {item.architecture_pattern}
              </p>
            )}

            <div className="mt-4 grid grid-cols-1 gap-4 border-t border-[#292d3e] pt-3 sm:grid-cols-2">
              <div className="min-w-0">
                <p className="mb-1 font-mono text-[0.6875rem] tracking-[0.12em] text-[#8992a7]">
                  REPOSITORY
                </p>

                <p className="flex items-start gap-2 break-all text-[0.6875rem] leading-4 text-[#d0d5e0]">
                  <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8992a7]" />
                  {item.repository_name || "Not specified"}
                </p>
              </div>

              <div className="min-w-0">
                <p className="mb-1 font-mono text-[0.6875rem] tracking-[0.12em] text-[#8992a7]">
                  SOURCE FILE
                </p>

                <p className="break-all text-[0.6875rem] leading-4 text-[#d0d5e0]">
                  {item.file_path || "Not specified"}
                </p>
              </div>
            </div>
          </SectionCard>

          {/* INFORMATION */}

          <div
            className="flex min-h-[56px] items-center gap-3 border px-4 py-3"
            style={{
              backgroundColor: colors.card,
              borderColor: colors.border,
            }}
          >
            <Info
              className="h-[17px] w-[17px] shrink-0"
              color={banner.iconColor}
            />

            <p className="text-[0.6875rem] leading-5 text-[#b3bac9]">
              {banner.text}
            </p>
          </div>

          {/* SANITIZATION */}

          <SectionCard>
            <SectionTitle
              right={
                <span className="bg-[#10382e] px-3 py-1.5 text-[0.6875rem] font-semibold text-[#65e6b6]">
                  Microsoft Presidio
                </span>
              }
            >
              SANITIZATION
            </SectionTitle>

            <p className="mb-3 font-mono text-[0.6875rem] tracking-[0.1em] text-[#929bad]">
              DETECTED &amp; SANITIZED CATEGORIES ({categories.length})
            </p>

            {categories.length > 0 ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {categories.map(([category, count]) => (
                  <div
                    key={category}
                    className="flex min-h-[34px] items-center justify-between gap-2 border px-3 py-2"
                    style={{
                      backgroundColor: colors.cardDark,
                      borderColor: "#30364a",
                    }}
                  >
                    <span className="text-[0.6875rem] text-[#d0d5e0]">
                      {category.replaceAll("_", " ")}
                    </span>

                    <span
                      className="shrink-0 font-mono text-[0.6875rem]"
                      style={{ color: colors.cyan }}
                    >
                      {count} detected
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="border border-[#30364a] bg-[#0d101b] px-3 py-3 text-[0.6875rem] text-[#8992a7]">
                No redaction categories reported.
              </div>
            )}
          </SectionCard>

          {/* PROCESSING STATUS */}

          <SectionCard>
            <SectionTitle>PROCESSING STATUS</SectionTitle>

            <StatusRow
              label="Sanitization:"
              value={sanitizationStatus}
              color={
                sanitizationStatus === "Completed"
                  ? colors.green
                  : sanitizationStatus === "Failed"
                    ? colors.red
                    : colors.yellow
              }
            />

            <StatusRow
              label="Review:"
              value={reviewStatus}
              color={
                item.status === "approved"
                  ? colors.green
                  : item.status === "rejected" || item.status === "quarantined"
                    ? colors.red
                    : item.status === "pending_review"
                      ? colors.yellow
                      : "#aeb8c9"
              }
            />

            <StatusRow
              label="Vector Indexing:"
              value={isIndexed ? "Indexed" : "Not Indexed"}
              color={isIndexed ? colors.green : "#c0c6d1"}
            />

            {item.sanitization_verified && (
              <div className="mt-3 flex items-center gap-2 border-t border-[#292d3e] pt-3 text-[0.6875rem] text-[#65e6b6]">
                <ShieldCheck className="h-3.5 w-3.5" />
                Sanitization verified
              </div>
            )}
          </SectionCard>

          {/* REVIEW CHECKLIST */}

          <SectionCard>
            <SectionTitle
              right={
                <span className="font-mono text-[0.6875rem] text-[#929bad]">
                  3 CHECKS
                </span>
              }
            >
              REVIEW CHECKLIST
            </SectionTitle>

            <div className="space-y-3">
              {[
                {
                  number: "01",
                  text: "Verify that IP addresses, email addresses and API tokens have been removed.",
                  color: colors.green,
                },
                {
                  number: "02",
                  text: "Verify that the architectural decision is correctly generalized.",
                  color: colors.cyan,
                },
                {
                  number: "03",
                  text: "Confirm that no client-specific confidential information remains.",
                  color: colors.yellow,
                },
              ].map((check) => (
                <div key={check.number} className="flex items-start gap-3">
                  <span
                    className="shrink-0 border px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold"
                    style={{
                      color: check.color,
                      backgroundColor: colors.cardDark,
                      borderColor: colors.border,
                    }}
                  >
                    {check.number}
                  </span>

                  <p className="text-[0.6875rem] leading-5 text-[#c3c9d5]">
                    {check.text}
                  </p>
                </div>
              ))}
            </div>
          </SectionCard>
        </div>

        {/* FIXED FOOTER */}

        <footer
          className="flex min-h-[80px] shrink-0 flex-wrap items-center gap-3 border-t px-4 py-3 sm:flex-nowrap sm:gap-4 sm:px-6 sm:py-4"
          style={{
            backgroundColor: colors.card,
            borderColor: colors.border,
          }}
        >
          <button
            type="button"
            onClick={onOpenDiff}
            className="flex h-[46px] min-w-[160px] flex-1 items-center justify-center gap-2 bg-[#00dfa0] px-3 text-[0.6875rem] font-semibold text-[#071b17] shadow-[0_0_20px_rgba(0,223,160,0.12)] transition hover:bg-[#20efb0]"
          >
            <FileCode2 className="h-4 w-4 shrink-0" />

            <span className="truncate">Open Side-by-Side Diff Viewer</span>

            <ArrowRight className="h-4 w-4 shrink-0" />
          </button>

          {canPerformGlobalPublish && (
            <button
              type="button"
              onClick={() => setIsGlobalPublishModalOpen(true)}
              disabled={isSubmitting || isPublishing}
              className="flex h-[46px] shrink-0 items-center justify-center gap-2 border border-[#a78bfa]/40 bg-[#29213f] px-4 text-[0.6875rem] font-semibold text-[#c4b5fd] transition hover:bg-[#392b56] disabled:opacity-40"
            >
              {isPublishing ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Publishing...
                </>
              ) : (
                <>
                  <ShieldCheck className="h-4 w-4" />
                  Publish as GLOBAL
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={closeDrawer}
            disabled={isSubmitting || isPublishing}
            className="shrink-0 px-1 text-[0.6875rem] text-[#b0b7c6] transition hover:text-white disabled:opacity-40"
          >
            Close
          </button>
        </footer>
      </div>
      {isGlobalPublishModalOpen && onPublishGlobal && (
        <ADRGlobalPublishModal
          open={isGlobalPublishModalOpen}
          item={item}
          isPublishing={isPublishing}
          sanitizationLogs={diff?.sanitization_logs ?? null}
          canPublishGlobal={canPublishGlobal}
          onClose={() => setIsGlobalPublishModalOpen(false)}
          onDone={() => {
            setIsGlobalPublishModalOpen(false);
            onClose();
          }}
          onConfirm={onPublishGlobal}
        />
      )}
    </dialog>
  );
}
