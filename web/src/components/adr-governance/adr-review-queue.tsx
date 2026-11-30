"use client";

import { FileText, Folder, ArrowRight, FileX2, Inbox } from "lucide-react";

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
  const pendingItems = items.filter((item) => item.status === "pending_review");

  return (
    <section className="w-full overflow-hidden rounded-lg border border-[#252d40] bg-[#111522]">
      {/* Panel heading */}
      <div className="flex h-10 items-center gap-2.5 border-b border-[#252d40] bg-[#1b202c] px-4">
        <FileText className="h-3.5 w-3.5 text-[#00d9e5]" />

        <h2 className="text-sm font-semibold text-[#dce1ed]">Review Queue</h2>
      </div>

      {/* Table header */}
      <div className="grid h-9 grid-cols-[minmax(0,1.5fr)_minmax(90px,0.9fr)_minmax(90px,0.9fr)_minmax(75px,0.8fr)_65px] items-center gap-2 border-b border-[#252d40] bg-[#0d111c] px-3">
        {[
          "ADR TITLE & ID",
          "REPOSITORY",
          "SANITIZATION",
          "STATUS",
          "ACTION",
        ].map((heading) => (
          <span
            key={heading}
            className="truncate font-mono text-[9px] font-semibold tracking-[0.12em] text-[#89978e]"
          >
            {heading}
          </span>
        ))}
      </div>

      {/* Queue content */}
      {isLoading ? (
        <div className="min-h-[310px] space-y-3 p-4">
          {[1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-12 animate-pulse rounded bg-[#1b202c]"
            />
          ))}
        </div>
      ) : pendingItems.length === 0 ? (
        <div className="flex min-h-[310px] flex-col items-center justify-center px-5 py-8 text-center">
          <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-xl border border-[#293651] bg-[#171e2e]">
            <FileX2 className="h-7 w-7 text-[#69778f]" />
          </div>

          <span className="mb-4 rounded border border-[#293651] bg-[#182033] px-3 py-1 font-mono text-[9px] font-medium tracking-[0.12em] text-[#9aa8bf]">
            QUEUE EMPTY
          </span>

          <h3 className="text-base font-semibold text-[#e0e4ef]">
            No ADRs awaiting review
          </h3>

          <p className="mt-2 max-w-xl text-xs leading-5 text-[#8998b0]">
            There are currently no architectural decision records waiting for
            your approval.
          </p>
        </div>
      ) : (
        <div className="min-h-[310px] divide-y divide-[#252d40]">
          {pendingItems.map((item) => (
            <div
              key={item.id}
              className="grid grid-cols-1 gap-3 px-3 py-3 transition hover:bg-[#191f2c] sm:grid-cols-[minmax(0,1.5fr)_minmax(90px,0.9fr)_minmax(90px,0.9fr)_minmax(75px,0.8fr)_65px] sm:items-center sm:gap-2"
            >
              <div className="flex min-w-0 items-center gap-2">
                <FileText className="h-3.5 w-3.5 shrink-0 text-[#8998b0]" />

                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-[#dce1ed]">
                    {item.title}
                  </p>
                  <p className="mt-0.5 font-mono text-[9px] text-[#00cfe0]">
                    ADR-{item.id.slice(0, 8).toUpperCase()}
                  </p>
                </div>
              </div>

              <div className="flex min-w-0 items-center gap-1.5">
                <Folder className="h-3 w-3 shrink-0 text-[#8998b0]" />
                <span className="truncate text-[10px] text-[#aeb8c9]">
                  {item.repository_name || "Unknown"}
                </span>
              </div>

              <div>
                <span className="text-xs text-[#00d9e5]">
                  {item.redaction_count} redactions
                </span>
              </div>

              <div>
                <span className="rounded bg-[#382c20] px-2 py-1 text-[9px] font-semibold text-[#f5b64b]">
                  PENDING
                </span>
              </div>

              <button
                type="button"
                onClick={() => onSelect(item)}
                className="inline-flex h-7 items-center justify-center gap-1 rounded bg-[#00d99a] px-2 text-[10px] font-semibold text-[#071b17] transition hover:bg-[#20efb0]"
              >
                Review
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Footer */}
      <div className="flex h-9 items-center justify-between border-t border-[#252d40] bg-[#0d111c] px-4">
        <span className="text-[12px] text-[#8998b0]">
          Showing {pendingItems.length} pending records
        </span>
      </div>
    </section>
  );
}
