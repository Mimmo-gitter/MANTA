"use client";

import Link from "next/link";
import { Download, SlidersHorizontal } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  STREAM_TONE_TEXT,
  type StreamPresentation,
} from "@/lib/risks-alerts-presentation";

interface RisksAlertsHeaderProps {
  stream: StreamPresentation;
  /** Number of alerts the PDF would contain (the currently filtered list). */
  exportCount: number;
  onExport: () => void;
  /** Null hides the action (the user cannot edit project settings). */
  configureHref: string | null;
}

const ACTION_CLASS =
  "inline-flex h-[34px] items-center gap-[8px] rounded-[4px] border border-solid border-[#2a3145] bg-[#1b2130] px-[14px] text-[0.78125rem] font-medium leading-[1rem] text-[#2dd4bf] transition-colors hover:border-[#2dd4bf]/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-45";

export function RisksAlertsHeader({
  stream,
  exportCount,
  onExport,
  configureHref,
}: RisksAlertsHeaderProps) {
  return (
    <header className="flex w-full flex-wrap items-start justify-between gap-[16px]">
      <div className="flex min-w-0 flex-col gap-[4px]">
        <p
          data-testid="risks-eyebrow"
          className="font-mono text-[0.6875rem] uppercase leading-[1rem] tracking-[1.6px] text-[#aab2c3]"
        >
          Telemetry Feed <span className="text-[#aab2c3]">/</span>{" "}
          <span
            data-testid="risks-stream-label"
            data-tone={stream.tone}
            className={cn("font-medium", STREAM_TONE_TEXT[stream.tone])}
          >
            {stream.label}
          </span>
        </p>
        <h1 className="text-[1.625rem] font-medium leading-[2.125rem] text-[#f1f5f9]">
          Risks &amp; Alerts
        </h1>
        <p className="mt-[4px] max-w-[720px] text-[0.78125rem] leading-[1.125rem] text-[#c3cad8]">
          Real-time engineering risk detection across your projects.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-[8px]">
        <button
          type="button"
          data-testid="risks-export-button"
          onClick={onExport}
          disabled={exportCount === 0}
          title={
            exportCount === 0
              ? "There are no alerts in the current view to export."
              : `Export ${exportCount} ${exportCount === 1 ? "alert" : "alerts"} as PDF`
          }
          className={ACTION_CLASS}
        >
          <Download className="size-[14px]" aria-hidden="true" />
          Export Report
        </button>
      </div>
    </header>
  );
}
