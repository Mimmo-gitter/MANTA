"use client";

import { FileText, Folder, ArrowRight, FileX2 } from "lucide-react";

import type { ADRQueueItem } from "@/types/adr-governance";

interface ADRReviewQueueProps {
  items: ADRQueueItem[];
  onSelect: (item: ADRQueueItem) => void;
  isLoading?: boolean;
}

export function ADRReviewQueue({
  items,
  onSelect,
  isLoading = false,
}: ADRReviewQueueProps) {
  const visibleItems = items.filter(
    (item) =>
      item.status === "pending_review" || item.status === "draft",
  );

  const pendingCount = visibleItems.filter(
    (item) => item.status === "pending_review",
  ).length;

  const draftCount = visibleItems.filter(
    (item) => item.status === "draft",
  ).length;

  return (
    <section className="w-full overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
      {/* Header */}
      <div className="flex h-[50px] items-center gap-3 border-b border-[#292e3d] bg-[#1d2230] px-5">
        <FileText className="h-5 w-5 text-[#39d5e0]" />
        <h2 className="text-base font-semibold text-[#e2e8f0]">
          Review Queue
        </h2>
      </div>

      {/* Column headings & content wrapper for horizontal scroll on narrow screens */}
      <div className="overflow-x-auto">
        <div className="min-w-[680px]">
          {/* Column headings */}
          <div className="grid grid-cols-[minmax(0,1.55fr)_minmax(0,0.9fr)_minmax(112px,0.85fr)_minmax(90px,0.65fr)_minmax(104px,0.7fr)] items-center gap-5 border-b border-[#292e3d] bg-[#0e121e] px-5 py-4">
            {[
              "ADR TITLE & ID",
              "REPOSITORY",
              "SANITIZATION",
              "STATUS",
              "ACTION",
            ].map((heading) => (
              <span
                key={heading}
                className="truncate font-mono text-[0.6875rem] font-semibold tracking-[0.14em] text-[#929bad]"
              >
                {heading}
              </span>
            ))}
          </div>

          {/* Content */}
          {isLoading ? (
        <div className="space-y-2 p-3">
          {[1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-28 animate-pulse rounded-lg bg-[#1b202c]"
            />
          ))}
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="flex min-h-[310px] flex-col items-center justify-center px-5 py-8 text-center">
          <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-xl border border-[#293651] bg-[#171e2e]">
            <FileX2 className="h-7 w-7 text-[#69778f]" />
          </div>

          <span className="mb-4 rounded border border-[#293651] bg-[#182033] px-3 py-1 font-mono text-[0.6875rem] font-medium tracking-[0.12em] text-[#9aa8bf]">
            QUEUE EMPTY
          </span>

          <h3 className="text-base font-semibold text-[#e0e4ef]">
            No ADRs available
          </h3>

          <p className="mt-2 max-w-xl text-xs leading-5 text-[#8998b0]">
            Imported ADRs will appear here after they are received from a connected repository.
          </p>
        </div>
      ) : (
        <div className="space-y-1.5 p-2">
          {visibleItems.map((item) => {
            const isPending = item.status === "pending_review";

            return (
              <div
                key={item.id}
                className="grid min-h-[112px] grid-cols-[minmax(0,1.55fr)_minmax(0,0.9fr)_minmax(112px,0.85fr)_minmax(90px,0.65fr)_minmax(104px,0.7fr)] items-center gap-5 rounded-lg bg-[#191e2b] px-5 py-4 transition-colors hover:bg-[#202636]"
              >
                {/* ADR title, ID and description */}
                <div className="flex min-w-0 items-start gap-3">
                  <FileText className="mt-1 h-4 w-4 shrink-0 text-[#9ba7ba]" />

                  <div className="min-w-0">
                    <p className="text-[0.8125rem] font-medium leading-[1.0625rem] text-[#e1e6f0]">
                      {item.title}
                    </p>

                    <p className="mt-1 font-mono text-[0.6875rem] text-[#36d5df]">
                      ADR-{item.id.slice(0, 8).toUpperCase()}
                    </p>

                    {item.architecture_pattern && (
                      <p className="mt-1.5 line-clamp-2 text-[0.6875rem] leading-[0.875rem] text-[#a0aabc]">
                        {item.architecture_pattern}
                      </p>
                    )}
                  </div>
                </div>

                {/* Repository */}
                <div className="flex min-w-0 items-start gap-2">
                  <Folder className="mt-0.5 h-4 w-4 shrink-0 text-[#8998b0]" />

                  <span className="min-w-0 break-words text-[0.6875rem] leading-[1rem] text-[#b3bdce]">
                    {item.repository_name || "Unknown"}
                  </span>
                </div>

                {/* Sanitization */}
                <div className="flex items-center">
                  {isPending ? (
                    <span className="inline-flex min-w-[88px] items-center justify-center rounded-sm border border-[#16444c] bg-[#12313a] px-2.5 py-2 font-mono text-[0.6875rem] text-[#40dce5]">
                      {item.redaction_count}
                      {" "}
                      Redactions
                    </span>
                  ) : (
                    <span className="text-[0.6875rem] text-[#8998b0]">
                      Awaiting AI
                    </span>
                  )}
                </div>

                {/* Status */}
                <div className="flex items-center">
                  <span
                    className={`inline-flex min-w-[72px] flex-col items-center justify-center rounded-sm px-2 py-2 text-center font-mono text-[0.6875rem] font-semibold leading-[11px] tracking-wide ${
                      isPending
                        ? "bg-[#382d20] text-[#f4bd58]"
                        : "bg-[#252d40] text-[#aeb8c9]"
                    }`}
                  >
                    {isPending ? (
                      <>
                        PENDING
                        <span>REVIEW</span>
                      </>
                    ) : (
                      "DRAFT"
                    )}
                  </span>
                </div>

                {/* Action */}
                <div className="flex items-center">
                  <button
                    type="button"
                    disabled={!isPending}
                    onClick={() => onSelect(item)}
                    className={`inline-flex h-[36px] w-full max-w-[104px] items-center justify-center gap-1 rounded-md px-2 text-[0.6875rem] font-semibold transition-colors ${
                      isPending
                        ? "bg-[#16d99b] text-[#071b17] hover:bg-[#2aebb0]"
                        : "cursor-not-allowed bg-[#252d40] text-[#69778f]"
                    }`}
                  >
                    {isPending ? (
                      <>
                        Review
                        <ArrowRight className="h-3 w-3" />
                      </>
                    ) : (
                      "Not ready"
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
        </div>
      </div>

      {/* Footer */}
      <div className="flex min-h-[54px] flex-wrap items-center justify-between gap-3 border-t border-[#292e3d] bg-[#0e121e] px-5 py-3">
        <span className="text-[0.6875rem] text-[#929bad]">
          Showing {visibleItems.length}{" "}
          {visibleItems.length === 1 ? "record" : "records"}
        </span>

        <div className="flex items-center gap-4 font-mono text-[0.6875rem]">
          <span className="text-[#929bad]">
            Draft: {draftCount}
          </span>
          <span className="text-[#f4bd58]">
            Pending: {pendingCount}
          </span>
        </div>
      </div>
    </section>
  );
}
