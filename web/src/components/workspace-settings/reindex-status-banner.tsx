"use client";

import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import {
  getAiModeLabel,
  getReindexProgressPercent,
  isReindexActive,
} from "@/lib/tenant-settings-api";
import type { TenantSettingsResponse } from "@/types/tenant-settings";

interface ReindexStatusBannerProps {
  settings: TenantSettingsResponse;
  isFetching: boolean;
  dismissedJobKey: string | null;
  onRefresh: () => void;
  onDismiss: (jobKey: string) => void;
}

function formatShortJobId(jobId: string): string {
  return jobId.length > 12 ? `${jobId.slice(0, 8)}...` : jobId;
}

export function ReindexStatusBanner({
  settings,
  isFetching,
  dismissedJobKey,
  onRefresh,
  onDismiss,
}: ReindexStatusBannerProps) {
  const normalizedStatus = settings.reindex_status.trim().toLowerCase();
  const active = isReindexActive(settings);

  if (!active && normalizedStatus === "idle") {
    return null;
  }

  const jobKey = `${normalizedStatus}:${settings.reindex_job_id ?? settings.updated_at}`;

  if (!active && dismissedJobKey === jobKey) {
    return null;
  }

  const modeLabel = getAiModeLabel(settings.ai_processing_mode);
  const progressPercent = getReindexProgressPercent(
    settings.reindexed_count,
    settings.reindex_total_count,
  );

  if (active) {
    const isRunning = normalizedStatus === "running";
    const hasTotal = settings.reindex_total_count > 0;
    const progressText = hasTotal
      ? `Rebuilding ADR vector index — ${settings.reindexed_count} / ${settings.reindex_total_count} approved ADRs re-embedded (${progressPercent ?? 0}%) · Model: ${settings.active_embedding_model}`
      : isRunning
        ? `Scanning approved ADRs and generating fresh vector embeddings · Model: ${settings.active_embedding_model}`
        : `Job queued on high-priority ARQ worker — re-embedding will begin shortly · Model: ${settings.active_embedding_model}`;

    return (
      <section
        data-testid="reindex-status-banner"
        data-reindex-status={isRunning ? "running" : "queued"}
        aria-label="Live ADR re-indexing status"
        className="rounded-xl border border-[#16444c] bg-[#111522] px-5 py-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[#16444c] bg-[#12313a] text-[#39d5e0]">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  data-testid="reindex-status-badge"
                  className="inline-flex items-center gap-1.5 rounded border border-[#16444c] bg-[#12313a] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#40dce5]"
                >
                  <span
                    className="size-[5px] rounded-full bg-[#39d5e0]"
                    aria-hidden="true"
                  />
                  <span>
                    {isRunning ? "Re-Indexing · Running" : "Re-Indexing · Queued"}
                  </span>
                </span>
                <span className="rounded border border-[#252d3d] bg-[#0e121e] px-2 py-0.5 font-mono text-[0.6875rem] font-medium text-[#cbd5e1]">
                  {modeLabel} · {settings.active_embedding_dimensions}d
                </span>
                {settings.reindex_job_id && (
                  <code
                    title={settings.reindex_job_id}
                    className="rounded border border-[#252d3d] bg-[#0e121e] px-2 py-0.5 font-mono text-[0.6875rem] text-[#929bad]"
                  >
                    job:{formatShortJobId(settings.reindex_job_id)}
                  </code>
                )}
              </div>

              <p
                data-testid="reindex-progress-summary"
                className="mt-1 truncate text-[0.71875rem] font-medium leading-4 text-[#cbd5e1]"
                title={progressText}
              >
                {progressText}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded border border-[#16444c] bg-[#12313a] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#40dce5]">
              <span
                className="size-[5px] animate-pulse rounded-full bg-[#39d5e0]"
                aria-hidden="true"
              />
              <span>Live polling 2.5s</span>
            </span>
            <button
              type="button"
              onClick={onRefresh}
              disabled={isFetching}
              data-testid="reindex-refresh-button"
              className="inline-flex h-[28px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-2.5 text-[0.6875rem] font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#39d5e0] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw
                className={`size-3 ${isFetching ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <div className="mt-2.5 flex items-center gap-3">
          <progress
            data-testid="reindex-progress-bar"
            aria-label={
              hasTotal
                ? "ADR vector re-indexing progress"
                : "ADR vector re-indexing in progress"
            }
            {...(hasTotal
              ? {
                  value: Math.min(
                    settings.reindexed_count,
                    settings.reindex_total_count,
                  ),
                  max: settings.reindex_total_count,
                }
              : {})}
            className="manta-reindex-progress block h-[6px] min-w-0 flex-1"
          />
          <span className="shrink-0 font-mono text-[0.6875rem] font-bold text-[#39d5e0]">
            {hasTotal
              ? `${settings.reindexed_count} / ${settings.reindex_total_count} (${progressPercent ?? 0}%)`
              : isRunning
                ? "In progress..."
                : "Queued..."}
          </span>
        </div>
      </section>
    );
  }

  if (normalizedStatus === "failed") {
    const hasProcessed = settings.reindex_total_count > 0;
    return (
      <div
        role="alert"
        data-testid="reindex-status-banner"
        data-reindex-status="failed"
        className="rounded-xl border border-[#f87171]/45 px-5 py-3.5"
        style={{
          background: "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[#f87171]/45 bg-[#38131d] text-[#f87171]">
              <AlertTriangle className="size-4" aria-hidden="true" />
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  data-testid="reindex-status-badge"
                  className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/55 bg-[#3d1520] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#fca5a5]"
                >
                  <span
                    className="size-[5px] rounded-full bg-[#f87171]"
                    aria-hidden="true"
                  />
                  <span>Re-Index · Failed</span>
                </span>
                <span className="rounded border border-[#451a26] bg-[#180c12] px-2 py-0.5 font-mono text-[0.6875rem] font-medium text-[#e2e8f0]">
                  {modeLabel} · {settings.active_embedding_dimensions}d
                </span>
                {settings.reindex_job_id && (
                  <code
                    title={settings.reindex_job_id}
                    className="rounded border border-[#451a26] bg-[#180c12] px-2 py-0.5 font-mono text-[0.6875rem] text-[#929bad]"
                  >
                    job:{formatShortJobId(settings.reindex_job_id)}
                  </code>
                )}
                {hasProcessed && (
                  <span className="rounded border border-[#451a26] bg-[#180c12] px-2 py-0.5 font-mono text-[0.6875rem] font-medium text-[#fca5a5]">
                    {settings.reindexed_count} / {settings.reindex_total_count} processed
                  </span>
                )}
              </div>

              <p
                data-testid="reindex-error-detail"
                className="mt-1 text-[0.71875rem] font-medium leading-4 text-[#fecaca]"
              >
                {settings.reindex_error?.trim() ||
                  "The background worker could not finish re-embedding approved ADRs. Verify AI provider credentials and worker connectivity."}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onRefresh}
              disabled={isFetching}
              data-testid="reindex-refresh-button"
              className="inline-flex h-[28px] items-center gap-1.5 rounded-lg border border-[#f87171]/45 bg-[#38131d] px-2.5 text-[0.6875rem] font-medium text-[#fee2e2] transition-colors hover:bg-[#4c1826] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f87171] disabled:opacity-60"
            >
              <RefreshCw
                className={`size-3 ${isFetching ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>Check Status</span>
            </button>
            <button
              type="button"
              onClick={() => onDismiss(jobKey)}
              aria-label="Dismiss re-index failure banner"
              className="flex size-[26px] items-center justify-center rounded-md border border-[#f87171]/30 bg-[#2b1018] text-[#fca5a5] transition-colors hover:bg-[#3d1520] hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f87171]"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (normalizedStatus === "completed") {
    const countCopy =
      settings.reindex_total_count > 0
        ? `${settings.reindexed_count} / ${settings.reindex_total_count} approved ADRs indexed`
        : "0 approved ADRs required re-embedding";

    return (
      <section
        data-testid="reindex-status-banner"
        data-reindex-status="completed"
        aria-label="Completed ADR re-indexing status"
        className="rounded-xl border border-[#00e599]/35 px-5 py-3.5"
        style={{
          background: "linear-gradient(135deg, #191f29 0%, #17252a 100%)",
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-[#103c32] bg-[#103c32] text-[#00e599]">
              <CheckCircle2 className="size-3.5" aria-hidden="true" />
            </div>

            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              <span
                data-testid="reindex-status-badge"
                className="inline-flex shrink-0 items-center rounded border border-[#103c32] bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#00e599]"
              >
                Re-Index · Completed
              </span>
              <p
                data-testid="reindex-progress-summary"
                className="text-xs font-medium leading-4 text-[#d1fae5]"
              >
                ADR vector index synchronized — {countCopy} in{" "}
                {settings.active_embedding_dimensions}d (
                {settings.active_embedding_model}).
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onDismiss(jobKey)}
            aria-label="Dismiss completed re-index banner"
            data-testid="reindex-dismiss-button"
            className="flex size-[26px] shrink-0 items-center justify-center rounded-md border border-[#103c32] bg-[#0e121e] text-[#929bad] transition-colors hover:bg-[#191e2b] hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599]"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </div>
      </section>
    );
  }

  return null;
}
