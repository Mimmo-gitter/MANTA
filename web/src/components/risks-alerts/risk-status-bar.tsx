"use client";

import { RefreshCw } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  STREAM_TONE_DOT,
  type StreamPresentation,
} from "@/lib/risks-alerts-presentation";

interface RiskStatusBarProps {
  stream: StreamPresentation;
  projectCount: number;
  lastSnapshotAt: string | null;
  isRefreshing: boolean;
  failedProjectCount: number;
  isSnapshotLimitReached: boolean;
  onRefresh: () => void;
}

function formatClock(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function RiskStatusBar({
  stream,
  projectCount,
  lastSnapshotAt,
  isRefreshing,
  failedProjectCount,
  isSnapshotLimitReached,
  onRefresh,
}: RiskStatusBarProps) {
  return (
    <footer
      data-testid="risk-status-bar"
      className="flex w-full flex-wrap items-center justify-between gap-x-[24px] gap-y-[10px] rounded-[6px] bg-[#101520] px-[16px] py-[12px] font-mono text-[0.6875rem] leading-[1rem] text-[#c3cad8]"
    >
      <div className="flex min-w-0 items-center gap-[12px]">
        <span
          aria-hidden="true"
          className={cn(
            "size-[8px] shrink-0 rounded-full",
            STREAM_TONE_DOT[stream.tone],
          )}
        />
        <span data-testid="risk-status-state" role="status">
          {stream.description} Monitoring {projectCount}{" "}
          {projectCount === 1 ? "project" : "projects"}.
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-x-[24px] gap-y-[6px]">
        {failedProjectCount > 0 && (
          <span data-testid="risk-status-partial" className="text-[#fbbf24]">
            {failedProjectCount}{" "}
            {failedProjectCount === 1 ? "project" : "projects"} could not be
            loaded
          </span>
        )}
        {isSnapshotLimitReached && (
          <span data-testid="risk-status-limit" className="text-[#fbbf24]">
            Showing the 100 most recent risks per project
          </span>
        )}
        <span data-testid="risk-status-updated" className="flex flex-col">
          <span>Last snapshot:</span>
          <span className="font-semibold text-[#e2e8f0]">
            {formatClock(lastSnapshotAt)}
          </span>
        </span>
        <button
          type="button"
          data-testid="risk-refresh-button"
          onClick={onRefresh}
          disabled={isRefreshing}
          className="inline-flex h-[26px] items-center gap-[6px] rounded-[4px] border border-[#2a3145] bg-[#1b2130] px-[9px] font-sans text-[0.6875rem] font-medium text-[#2dd4bf] hover:border-[#2dd4bf]/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:opacity-60"
        >
          <RefreshCw
            className={cn("size-[11px]", isRefreshing && "animate-spin")}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>
    </footer>
  );
}
