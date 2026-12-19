"use client";

import { Loader2, RefreshCw } from "lucide-react";
import { isSearchRebuilding } from "@/lib/adr-search-api";
import type { ADRSearchResponse } from "@/types/adr-search";

interface ADRRebuildingBannerProps {
  data: ADRSearchResponse;
  isFetching: boolean;
  onRefresh: () => void;
}

export function ADRRebuildingBanner({
  data,
  isFetching,
  onRefresh,
}: ADRRebuildingBannerProps) {
  if (!isSearchRebuilding(data)) {
    return null;
  }

  const normalizedStatus = data.reindex_status.trim().toLowerCase();
  const isRunning = normalizedStatus === "running";
  const hasTotal = data.reindex_total_count > 0;
  const clampedDone = hasTotal
    ? Math.max(0, Math.min(data.reindexed_count, data.reindex_total_count))
    : 0;
  const progressPercent = hasTotal
    ? Math.round((clampedDone / data.reindex_total_count) * 100)
    : null;

  return (
    <section
      role="status"
      aria-live="polite"
      data-testid="adr-index-rebuilding-banner"
      data-reindex-status={isRunning ? "running" : "queued"}
      className="rounded-xl border border-[#16444c] bg-[#111522] px-4 py-4 sm:px-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 rounded border border-[#16444c] bg-[#12313a] px-2.5 py-1 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#40dce5]">
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            <span>Index is being rebuilt</span>
          </span>
          <span className="break-words rounded border border-[#252d3d] bg-[#0e121e] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#e2e8f0]">
            {data.ai_processing_mode} ({data.active_embedding_dimensions}d) ·{" "}
            {data.active_embedding_model}
          </span>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={isFetching}
          data-testid="adr-rebuild-refresh-button"
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[#16444c] bg-[#12313a] px-3 text-xs font-semibold text-[#40dce5] transition-colors hover:bg-[#163f4b] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#39d5e0] disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw
            className={`size-3 ${isFetching ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          <span>Refresh Status</span>
        </button>
      </div>

      <p className="mt-2.5 text-xs leading-[1.125rem] text-[#b3bdce]">
        Background vector re-embedding is active after an AI compliance mode
        transition. Semantic queries continue serving completed tenant records
        until re-indexing finishes.
      </p>

      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
        <progress
          data-testid="adr-rebuild-progress-bar"
          aria-label={
            hasTotal
              ? "ADR vector index rebuild progress"
              : "ADR vector index rebuild in progress"
          }
          {...(hasTotal
            ? {
                value: clampedDone,
                max: data.reindex_total_count,
              }
            : {})}
          className="manta-reindex-progress block h-[6px] w-full sm:w-auto sm:min-w-[120px] sm:flex-1"
        />
        <span
          data-testid="adr-rebuild-progress-text"
          className="shrink-0 break-words font-mono text-[0.6875rem] font-medium text-[#39d5e0]"
        >
          {hasTotal
            ? `${clampedDone} / ${data.reindex_total_count} approved ADRs re-embedded (${progressPercent ?? 0}%)`
            : isRunning
              ? "Re-embedding in progress..."
              : "Queued on worker..."}
        </span>
      </div>
    </section>
  );
}
