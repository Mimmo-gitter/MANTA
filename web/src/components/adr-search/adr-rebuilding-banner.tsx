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
      className="rounded-[10px] border border-[#38bdf8]/45 bg-[#071726] px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 rounded-[5px] border border-[#38bdf8]/50 bg-[#0e2d48] px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-[#38bdf8]">
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            <span>Index is being rebuilt</span>
          </span>
          <span className="rounded-[5px] border border-[#1e2636] bg-[#0a0e18] px-2 py-0.5 font-mono text-[11px] font-medium text-[#f8fafc]">
            {data.ai_processing_mode} ({data.active_embedding_dimensions}d) ·{" "}
            {data.active_embedding_model}
          </span>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={isFetching}
          data-testid="adr-rebuild-refresh-button"
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] border border-[#38bdf8]/40 bg-[#0f2840] px-2.5 text-[11px] font-semibold text-[#e0f2fe] transition-colors hover:bg-[#143554] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38bdf8] disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw
            className={`size-3 ${isFetching ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          <span>Refresh Status</span>
        </button>
      </div>

      <p className="mt-2 text-[12px] leading-[17px] text-[#cbd5e1]">
        Background vector re-embedding is active after an AI compliance mode
        transition. Semantic queries continue serving completed tenant records
        until re-indexing finishes.
      </p>

      <div className="mt-2.5 flex items-center gap-3">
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
          className="manta-reindex-progress block h-[6px] min-w-0 flex-1"
        />
        <span
          data-testid="adr-rebuild-progress-text"
          className="shrink-0 font-mono text-[11px] font-medium text-[#38bdf8]"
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
