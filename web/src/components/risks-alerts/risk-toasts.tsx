"use client";

import { useEffect } from "react";
import { X } from "lucide-react";

import { cn } from "@/lib/utils";
import {
  describeRiskEventDetail,
  formatRiskTypeLabel,
  formatShortRiskId,
} from "@/lib/risks-alerts";
import type { RiskToastItem } from "@/types/risks-alerts";
import {
  RiskSeverityTag,
  getSeverityTheme,
} from "@/components/risks-alerts/risk-severity-badge";

const TOAST_DURATION_MS = 8000;

interface RiskToastsProps {
  toasts: RiskToastItem[];
  projectNames: ReadonlyMap<string, string>;
  /** Ids of risks currently available in the loaded feed. */
  availableRiskIds: ReadonlySet<string>;
  onDismiss: (key: string) => void;
  onOpen: (riskId: string) => void;
}

function ToastCard({
  toast,
  projectName,
  canOpen,
  onDismiss,
  onOpen,
}: {
  toast: RiskToastItem;
  projectName: string | null;
  canOpen: boolean;
  onDismiss: (key: string) => void;
  onOpen: (riskId: string) => void;
}) {
  const theme = getSeverityTheme(toast.severity);
  const detail = describeRiskEventDetail(toast.detail);

  useEffect(() => {
    const timer = window.setTimeout(
      () => onDismiss(toast.key),
      TOAST_DURATION_MS,
    );
    return () => window.clearTimeout(timer);
  }, [toast.key, onDismiss]);

  return (
    <div
      role="status"
      data-testid="risk-toast"
      data-risk-id={toast.riskId}
      className={cn(
        "pointer-events-auto w-full overflow-hidden rounded-[10px] border border-solid bg-[#171b26]",
        theme.toast,
      )}
    >
      <div className="flex items-start gap-[10px] px-[14px] pb-[10px] pt-[12px]">
        <div className="flex min-w-0 flex-1 flex-col gap-[6px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <RiskSeverityTag severity={toast.severity} withDot />
            <span className="font-mono text-[10px] uppercase tracking-[0.6px] text-[#7c839b]">
              New risk detected
            </span>
          </div>
          <p className="truncate text-[13px] font-semibold text-[#e2e8f0]">
            {formatRiskTypeLabel(toast.riskType)}
          </p>
          <p className="truncate font-mono text-[11px] text-[#8b95a5]">
            {projectName ?? "Unknown project"} ·{" "}
            {formatShortRiskId(toast.riskId)}
          </p>
          {detail && (
            <p
              data-testid="risk-toast-detail"
              className="line-clamp-2 break-words text-[11.5px] leading-[16px] text-[#cbd5e1]"
            >
              {detail}
            </p>
          )}
          {canOpen && (
            <button
              type="button"
              data-testid="risk-toast-open"
              onClick={() => {
                onOpen(toast.riskId);
                onDismiss(toast.key);
              }}
              className="mt-[2px] self-start text-[11.5px] font-medium text-[#00e599] hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
            >
              View details
            </button>
          )}
        </div>
        <button
          type="button"
          aria-label="Dismiss notification"
          data-testid="risk-toast-dismiss"
          onClick={() => onDismiss(toast.key)}
          className="flex size-[22px] shrink-0 items-center justify-center rounded-[5px] text-[#94a3b8] hover:text-[#f8fafc] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
        >
          <X className="size-[13px]" aria-hidden="true" />
        </button>
      </div>
      <div className="h-[2px] w-full bg-[#1f2433]">
        <div
          className={cn("h-full origin-left", theme.bar)}
          style={{
            animation: `risk-toast-countdown ${TOAST_DURATION_MS}ms linear forwards`,
          }}
        />
      </div>
      <style>{`@keyframes risk-toast-countdown{from{transform:scaleX(1)}to{transform:scaleX(0)}}@media (prefers-reduced-motion:reduce){[data-testid="risk-toast"] .origin-left{animation:none!important}}`}</style>
    </div>
  );
}

export function RiskToasts({
  toasts,
  projectNames,
  availableRiskIds,
  onDismiss,
  onOpen,
}: RiskToastsProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      data-testid="risk-toasts"
      aria-live="polite"
      className="pointer-events-none fixed bottom-[16px] right-[16px] z-[60] flex w-[calc(100vw-32px)] max-w-[380px] flex-col gap-[10px]"
    >
      {toasts.map((toast) => (
        <ToastCard
          key={toast.key}
          toast={toast}
          projectName={projectNames.get(toast.projectId) ?? null}
          canOpen={availableRiskIds.has(toast.riskId)}
          onDismiss={onDismiss}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}
