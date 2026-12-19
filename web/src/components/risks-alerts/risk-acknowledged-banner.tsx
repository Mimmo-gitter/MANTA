"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, X } from "lucide-react";

import { ACK_BANNER_SECONDS, bannerSecondsLeft } from "@/lib/risk-acknowledge";

/** One success notification. A new `id` replaces the previous one. */
export interface AcknowledgedBannerItem {
  id: number;
  /** "#418" (PR number when known) or the short risk reference. */
  reference: string;
  /** Real audit reference returned by the backend, e.g. "TX-1A2B3C4D". */
  auditReference: string | null;
  /** The acting user's name from the authenticated session. */
  actorName: string | null;
}

interface RiskAcknowledgedBannerProps {
  banner: AcknowledgedBannerItem | null;
  onDismiss: () => void;
}

function BannerBody({
  banner,
  onDismiss,
}: {
  banner: AcknowledgedBannerItem;
  onDismiss: () => void;
}) {
  const [secondsLeft, setSecondsLeft] = useState(ACK_BANNER_SECONDS);

  // Mounted per banner id (see `key` below): a replacement restarts both timers.
  useEffect(() => {
    const startedAt = Date.now();
    const tick = window.setInterval(() => {
      setSecondsLeft(bannerSecondsLeft(Date.now() - startedAt));
    }, 250);
    const close = window.setTimeout(onDismiss, ACK_BANNER_SECONDS * 1000);
    return () => {
      window.clearInterval(tick);
      window.clearTimeout(close);
    };
  }, [onDismiss]);

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="risk-ack-banner"
      className="mb-[16px] flex min-h-[50px] w-full flex-wrap items-center gap-x-[12px] gap-y-[8px] rounded-[4px] border border-solid border-[rgba(0,229,153,0.38)] bg-[#0f1b1e] px-[16px] py-[8px]"
    >
      <span className="flex size-[32px] shrink-0 items-center justify-center rounded-[6px] border border-solid border-[rgba(0,229,153,0.3)] bg-[rgba(0,229,153,0.1)]">
        <CheckCircle2
          className="size-[18px] text-[#00e599]"
          aria-hidden="true"
        />
      </span>

      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-[12px] gap-y-[4px]">
        <span
          data-testid="risk-ack-banner-title"
          className="shrink-0 font-mono text-[0.75rem] font-medium leading-[1rem] text-[#00e599]"
        >
          Alert {banner.reference} Acknowledged
        </span>

        {banner.auditReference && (
          <span
            data-testid="risk-ack-banner-hash"
            className="shrink-0 rounded-[2px] bg-[#16262a] px-[6px] py-[3px] font-mono text-[0.6875rem] uppercase leading-[12px] tracking-[0.6px] text-[#aab4c3]"
          >
            Hash: #{banner.auditReference}
          </span>
        )}

        {banner.actorName && (
          <>
            <span
              aria-hidden="true"
              className="size-[3px] shrink-0 rounded-full bg-[#7b8597]"
            />
            <span
              data-testid="risk-ack-banner-actor"
              className="min-w-0 truncate text-[0.75rem] leading-[1rem] text-[#d5dbe6]"
            >
              Authenticated via SSO as {banner.actorName}
            </span>
          </>
        )}
      </div>

      <span
        data-testid="risk-ack-banner-countdown"
        className="shrink-0 font-mono text-[0.6875rem] uppercase leading-[0.875rem] tracking-[1.2px] text-[#7b8597]"
      >
        Auto-dismiss in {secondsLeft}s
      </span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss notification"
        data-testid="risk-ack-banner-close"
        className="flex size-[20px] shrink-0 items-center justify-center text-[#e2e8f0] transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
      >
        <X className="size-[14px]" aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * Temporary success notification shown at the top of the Risks & Alerts content
 * after the backend confirmed an acknowledgement. Renders nothing (and takes no
 * space) while there is no banner; it is never persisted.
 */
export function RiskAcknowledgedBanner({
  banner,
  onDismiss,
}: RiskAcknowledgedBannerProps) {
  if (!banner) return null;
  return <BannerBody key={banner.id} banner={banner} onDismiss={onDismiss} />;
}
