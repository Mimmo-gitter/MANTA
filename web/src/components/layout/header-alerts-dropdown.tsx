/* eslint-disable @next/next/no-img-element */
"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronRight } from "lucide-react";

import { RiskSeverityTag } from "@/components/risks-alerts/risk-severity-badge";
import { useActiveAlertSummary } from "@/hooks/use-active-alert-summary";
import { usePermissions } from "@/hooks/use-permissions";
import { formatBadgeCount, formatRiskTypeLabel } from "@/lib/risks-alerts";
import {
  describeRiskType,
  formatRelativeAgo,
} from "@/lib/risks-alerts-presentation";
import { cn } from "@/lib/utils";

interface HeaderAlertsDropdownProps {
  /** "tablet" keeps the borderless 32px bell of the tablet header. */
  variant: "desktop" | "tablet";
}

/**
 * Notification bell for the portal header.
 *
 * Keeps `data-testid="header-alerts-link"` on the trigger. The content is the
 * newest unacknowledged (OPEN) risks from the shared React Query cache; it opens
 * no WebSocket of its own. There is no read/unread state in the backend, so
 * nothing here pretends to have one: the indicator and the badge mean
 * "unacknowledged risks exist".
 */
export function HeaderAlertsDropdown({ variant }: HeaderAlertsDropdownProps) {
  const { can } = usePermissions();
  const canView = can("VIEW_PROJECT_DORA");
  const summary = useActiveAlertSummary();
  const pathname = usePathname();

  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const [nowMs, setNowMs] = useState(() => Date.now());

  const { openCount, activeCount, recentOpenAlerts, isLoading } = summary;
  const hasOpenAlerts = canView && openCount > 0;

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());

    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const iconSrc =
    variant === "tablet" ? "/icons/shell/3a4fe.svg" : "/icons/shell/cea19.svg";

  const label = !canView
    ? "View Risks and Alerts"
    : hasOpenAlerts
      ? `Notifications: ${openCount} unacknowledged ${openCount === 1 ? "risk" : "risks"}`
      : "Notifications: no unacknowledged risks";

  const triggerClass =
    variant === "tablet"
      ? "relative flex size-[32px] shrink-0 items-center justify-center rounded-[6px]"
      : cn(
          "relative flex size-[32px] shrink-0 items-center justify-center rounded-[6px] border border-solid bg-[#171b26] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
          open
            ? "border-[rgba(0,229,153,0.6)]"
            : "border-[#252b3b] hover:border-[#7c839b]/40",
        );

  const icon = (
    <>
      <img
        src={iconSrc}
        alt=""
        aria-hidden="true"
        className={variant === "tablet" ? "size-[32px]" : "size-[14px]"}
      />
      {hasOpenAlerts && (
        <span
          data-testid="header-alerts-indicator"
          aria-hidden="true"
          className="absolute right-[7px] top-[7px] size-[7px] rounded-full bg-[#ff4d4d]"
        />
      )}
    </>
  );

  // Without the permission there is nothing to preview: keep the original link.
  if (!canView) {
    return (
      <Link
        href="/risks-alerts"
        aria-label={label}
        data-testid="header-alerts-link"
        className={triggerClass}
      >
        {icon}
      </Link>
    );
  }

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        data-testid="header-alerts-link"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((previous) => !previous)}
        className={triggerClass}
      >
        {icon}
      </button>

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="Notifications"
          data-testid="header-alerts-dropdown"
          className="absolute right-0 top-[calc(100%+8px)] z-50 flex w-[min(420px,calc(100vw-24px))] flex-col overflow-hidden rounded-[10px] border border-solid border-[#252b3b] bg-[#161b26] shadow-[0px_25px_50px_-12px_rgba(0,0,0,0.7)]"
        >
          <div className="flex items-center gap-[10px] border-b border-[#252b3b] px-[16px] py-[14px]">
            <h2 className="text-[14px] font-semibold leading-[20px] text-[#f1f5f9]">
              Notifications
            </h2>
            {hasOpenAlerts && (
              <span
                data-testid="header-alerts-count"
                className="rounded-full border border-solid border-[rgba(0,229,153,0.35)] bg-[rgba(0,229,153,0.1)] px-[9px] py-[1px] font-mono text-[10px] leading-[16px] text-[#00e599]"
              >
                {formatBadgeCount(openCount)} Unacknowledged
              </span>
            )}
          </div>

          <div className="max-h-[60vh] overflow-y-auto">
            {isLoading && recentOpenAlerts.length === 0 ? (
              <div
                data-testid="header-alerts-loading"
                role="status"
                className="px-[16px] py-[22px] text-[12px] text-[#8b95a5]"
              >
                Loading risks…
              </div>
            ) : recentOpenAlerts.length === 0 ? (
              <div
                data-testid="header-alerts-empty"
                className="px-[16px] py-[26px] text-center"
              >
                <p className="text-[13px] font-medium text-[#e2e8f0]">
                  No unacknowledged risks
                </p>
                <p className="mt-[4px] text-[12px] leading-[17px] text-[#8b95a5]">
                  New risks will appear here as they are detected.
                </p>
              </div>
            ) : (
              <ul className="m-0 list-none p-0">
                {recentOpenAlerts.map((alert) => (
                  <li
                    key={alert.id}
                    data-testid="header-alert-item"
                    className="border-b border-[#252b3b] last:border-b-0"
                  >
                    <Link
                      href="/risks-alerts"
                      className="flex flex-col gap-[8px] px-[16px] py-[14px] transition-colors hover:bg-white/[0.03] focus-visible:bg-white/[0.03] focus-visible:outline-none"
                    >
                      <span className="flex items-center gap-[10px]">
                        <RiskSeverityTag severity={alert.severity} />
                        <span className="truncate text-[13px] font-semibold text-[#f1f5f9]">
                          {formatRiskTypeLabel(alert.type)}
                        </span>
                      </span>
                      <span className="line-clamp-2 text-[12px] leading-[18px] text-[#aab2c3]">
                        {describeRiskType(
                          alert.type,
                          alert.subject_type,
                          alert.subject_id,
                        )}
                      </span>
                      <span className="flex items-center justify-between gap-[10px] font-mono text-[10.5px] text-[#8b95a5]">
                        <span className="truncate">
                          {alert.projectName ?? "Unknown project"} · Detected{" "}
                          {formatRelativeAgo(alert.created_at, nowMs) ??
                            "recently"}
                        </span>
                        <span className="inline-flex shrink-0 items-center font-sans text-[11.5px] text-[#cbd5e1]">
                          View Details
                          <ChevronRight
                            className="size-[12px]"
                            aria-hidden="true"
                          />
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex items-center justify-between border-t border-[#252b3b] px-[16px] py-[12px]">
            <Link
              href="/risks-alerts"
              data-testid="header-alerts-view-all"
              className="text-[12.5px] font-medium text-[#00e599] hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
            >
              View All {activeCount} Risks &amp; Alerts Feed →
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
