"use client";

import Link from "next/link";
import { HelpCircle } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";

export type GovernanceTone = "amber" | "mint" | "slate" | "red";

export interface GovernanceToneStyle {
  cardBackground: string;
  accent: string;
  badgeBackground: string;
}

export const GOVERNANCE_TONE_STYLES: Record<
  GovernanceTone,
  GovernanceToneStyle
> = {
  amber: {
    cardBackground:
      "linear-gradient(135deg, #211f27 0%, #29232a 55%, #302329 100%)",
    accent: "#f59e0b",
    badgeBackground: "rgba(245, 158, 11, 0.12)",
  },
  mint: {
    cardBackground: "linear-gradient(135deg, #191f29 0%, #17252a 100%)",
    accent: "#00e599",
    badgeBackground: "rgba(0, 229, 153, 0.12)",
  },
  slate: {
    cardBackground: "linear-gradient(135deg, #191d28 0%, #1b202b 100%)",
    accent: "#9ca3af",
    badgeBackground: "rgba(156, 163, 175, 0.12)",
  },
  red: {
    cardBackground: "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
    accent: "#f87171",
    badgeBackground: "rgba(248, 113, 113, 0.12)",
  },
};

export interface GovernanceBreadcrumbItem {
  label: string;
  href?: string;
}

export interface GovernancePageHelp {
  summary: string;
  points?: Array<{ label: string; detail: string }>;
  triggerLabel?: string;
}

function GovernanceHelpTooltip({
  help,
  labelTitle,
}: {
  help: GovernancePageHelp;
  labelTitle: string;
}) {
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const [isOpen, setIsOpen] = useState(false);
  const [clickPinned, setClickPinned] = useState(false);
  const clickPinnedRef = useRef(false);
  const suppressFocusOpenRef = useRef(false);
  const suppressHoverUntilLeaveRef = useRef(false);
  useEffect(() => {
    clickPinnedRef.current = clickPinned;
  }, [clickPinned]);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;

    const rect = trigger.getBoundingClientRect();
    const maxW = Math.min(360, window.innerWidth - 32);
    const panelW = panel.offsetWidth > 0 ? panel.offsetWidth : maxW;
    const panelH = panel.offsetHeight > 0 ? panel.offsetHeight : 220;

    const left = Math.max(
      16,
      Math.min(rect.left, window.innerWidth - panelW - 16),
    );
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;

    const top =
      spaceBelow >= panelH || spaceBelow >= spaceAbove
        ? Math.min(
            rect.bottom + 8,
            Math.max(16, window.innerHeight - panelH - 16),
          )
        : Math.max(16, rect.top - panelH - 8);

    panel.style.position = "fixed";
    panel.style.inset = "auto";
    panel.style.margin = "0";
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }, []);

  const openPopover = useCallback(
    (pinned?: boolean) => {
      clearTimers();
      if (pinned !== undefined) {
        clickPinnedRef.current = pinned;
        setClickPinned(pinned);
      }

      const panel = panelRef.current;
      if (!panel) return;

      updatePosition();
      if (typeof panel.showPopover === "function") {
        try {
          if (!panel.matches(":popover-open")) {
            panel.showPopover();
          }
        } catch {
          // Fallback state still renders visibility below
        }
      }
      setIsOpen(true);
      window.requestAnimationFrame(() => updatePosition());
    },
    [clearTimers, updatePosition],
  );

  const closePopover = useCallback(() => {
    clearTimers();
    clickPinnedRef.current = false;
    setClickPinned(false);

    const panel = panelRef.current;
    if (panel && typeof panel.hidePopover === "function") {
      try {
        if (panel.matches(":popover-open")) {
          panel.hidePopover();
        }
      } catch {
        // Ignore if already closed
      }
    }
    setIsOpen(false);
  }, [clearTimers]);

  const scheduleClose = useCallback(() => {
    if (clickPinnedRef.current) return;
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      if (!clickPinnedRef.current) {
        closePopover();
      }
    }, 180);
  }, [closePopover]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;

    const handleToggle = (event: Event) => {
      const toggleEvent = event as Event & { newState?: string };
      const nextOpen = toggleEvent.newState === "open";
      setIsOpen(nextOpen);
      if (nextOpen) {
        updatePosition();
      } else {
        clickPinnedRef.current = false;
        setClickPinned(false);
      }
    };

    panel.addEventListener("toggle", handleToggle);

    return () => {
      panel.removeEventListener("toggle", handleToggle);
    };
  }, [updatePosition]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        suppressFocusOpenRef.current = true;
        closePopover();
        triggerRef.current?.focus();
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        triggerRef.current?.contains(target) ||
        panelRef.current?.contains(target)
      ) {
        return;
      }
      closePopover();
    };

    const handleReposition = () => updatePosition();

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);

    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [closePopover, isOpen, updatePosition]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  return (
    <div className="relative inline-flex shrink-0 items-center">
      <button
        ref={triggerRef}
        type="button"
        data-testid="page-help-trigger"
        aria-label={help.triggerLabel ?? `About ${labelTitle}`}
        aria-expanded={isOpen}
        aria-controls={popoverId}
        onMouseEnter={() => {
          if (suppressHoverUntilLeaveRef.current) return;
          if (closeTimerRef.current !== null) {
            window.clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
          }
          if (!isOpen && openTimerRef.current === null) {
            openTimerRef.current = window.setTimeout(() => {
              openTimerRef.current = null;
              openPopover();
            }, 80);
          }
        }}
        onMouseLeave={() => {
          suppressHoverUntilLeaveRef.current = false;
          scheduleClose();
        }}
        onFocus={(event) => {
          if (suppressFocusOpenRef.current) {
            suppressFocusOpenRef.current = false;
            return;
          }
          try {
            if (!event.currentTarget.matches(":focus-visible")) {
              return;
            }
          } catch {
            // Fallback for environments without :focus-visible selector support
          }
          openPopover();
        }}
        onBlur={(event) => {
          suppressFocusOpenRef.current = false;
          const related = event.relatedTarget as Node | null;
          if (
            related &&
            (panelRef.current?.contains(related) ||
              triggerRef.current?.contains(related))
          ) {
            return;
          }
          scheduleClose();
        }}
        onClick={(event) => {
          event.preventDefault();
          if (isOpen && clickPinnedRef.current) {
            suppressHoverUntilLeaveRef.current = true;
            closePopover();
          } else {
            openPopover(true);
          }
        }}
        className={cn(
          "inline-flex size-7 cursor-pointer items-center justify-center rounded-full border transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f131d]",
          isOpen
            ? "border-[#00e599]/55 bg-[#103c32]/70 text-[#00e599] shadow-[0_0_16px_rgba(0,229,153,0.18)]"
            : "border-[#292e3d] bg-[#191e2b] text-[#929bad] hover:border-[#00e599]/55 hover:bg-[#103c32]/70 hover:text-[#00e599] hover:shadow-[0_0_16px_rgba(0,229,153,0.18)]",
        )}
      >
        <HelpCircle className="size-3.5" aria-hidden="true" />
      </button>

      <div
        ref={panelRef}
        id={popoverId}
        role="tooltip"
        data-testid="page-help-popover"
        {...({ popover: "manual" } as Record<string, string>)}
        onMouseEnter={() => {
          if (closeTimerRef.current !== null) {
            window.clearTimeout(closeTimerRef.current);
            closeTimerRef.current = null;
          }
        }}
        onMouseLeave={scheduleClose}
        onBlurCapture={(event) => {
          const related = event.relatedTarget as Node | null;
          if (
            related &&
            (panelRef.current?.contains(related) ||
              triggerRef.current?.contains(related))
          ) {
            return;
          }
          scheduleClose();
        }}
        className={cn(
          "z-50 w-[min(360px,calc(100vw-32px))] overflow-hidden rounded-xl border border-[#2d3548] bg-[#141926]/95 p-0 text-left text-[#e2e8f0] shadow-[0_20px_50px_rgba(0,0,0,0.72),0_0_0_1px_rgba(0,229,153,0.08)] backdrop-blur-md",
          !isOpen && "hidden",
        )}
      >
        <div
          aria-hidden="true"
          className="h-[2px] w-full bg-gradient-to-r from-[#00e599]/80 via-[#39d5e0]/60 to-transparent"
        />
        <div className="space-y-3 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.12em] text-[#00e599]">
              <span
                className="size-1.5 rounded-full bg-[#00e599]"
                aria-hidden="true"
              />
              PAGE GUIDE
            </span>
            <kbd className="rounded border border-[#252d3d] bg-[#0e121e] px-1.5 py-0.5 font-mono text-[0.6875rem] text-[#69778f]">
              ESC
            </kbd>
          </div>

          <p className="text-[0.78125rem] leading-[1.1875rem] text-[#cbd5e1]">
            {help.summary}
          </p>

          {help.points && help.points.length > 0 && (
            <ul className="space-y-2 border-t border-[#252d3d] pt-2.5">
              {help.points.map((point) => (
                <li key={point.label} className="flex items-start gap-2">
                  <span
                    className="mt-[6px] size-1.5 shrink-0 rounded-full bg-[#00e599]/80"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 text-[0.71875rem] leading-[1.0625rem]">
                    <span className="font-semibold text-[#e2e8f0]">
                      {point.label}:{" "}
                    </span>
                    <span className="text-[#929bad]">{point.detail}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

interface GovernancePageHeaderProps {
  breadcrumbs: GovernanceBreadcrumbItem[];
  breadcrumbLabel?: string;
  breadcrumbTestId?: string;
  title: ReactNode;
  titleId?: string;
  titleTestId?: string;
  subtitle?: ReactNode;
  help?: GovernancePageHelp;
  helpTitle?: string;
  action?: ReactNode;
}

export function GovernancePageHeader({
  breadcrumbs,
  breadcrumbLabel = "Breadcrumb",
  breadcrumbTestId,
  title,
  titleId,
  titleTestId,
  subtitle,
  help,
  helpTitle,
  action,
}: GovernancePageHeaderProps) {
  const resolvedHelpTitle =
    helpTitle ?? (typeof title === "string" ? title : "this page");

  return (
    <header className="w-full">
      <nav
        aria-label={breadcrumbLabel}
        data-testid={breadcrumbTestId}
        className="mb-4 flex flex-wrap items-center gap-3 text-[0.6875rem] font-medium uppercase tracking-[0.12em]"
      >
        {breadcrumbs.map((crumb, index) => {
          const isLast = index === breadcrumbs.length - 1;
          return (
            <span
              key={`${crumb.label}-${index}`}
              className="inline-flex items-center gap-3"
            >
              {crumb.href && !isLast ? (
                <Link
                  href={crumb.href}
                  className="text-[#8b978e] transition-colors hover:text-[#e2e4ef]"
                >
                  {crumb.label}
                </Link>
              ) : (
                <span className={isLast ? "text-[#00e599]" : "text-[#8b978e]"}>
                  {crumb.label}
                </span>
              )}
              {!isLast && (
                <span aria-hidden="true" className="text-[#566176]">
                  /
                </span>
              )}
            </span>
          );
        })}
      </nav>

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <h1
              id={titleId}
              data-testid={titleTestId}
              className="text-[1.75rem] font-semibold leading-tight tracking-tight text-[#e2e4ef]"
            >
              {title}
            </h1>
            {help && (
              <GovernanceHelpTooltip
                help={help}
                labelTitle={resolvedHelpTitle}
              />
            )}
          </div>
          {subtitle && (
            <div className="mt-1 max-w-[650px] text-sm leading-[1.3125rem] text-[#b0c1b6]">
              {subtitle}
            </div>
          )}
        </div>

        {action && (
          <div className="flex shrink-0 flex-wrap items-center gap-2.5 self-start lg:mt-1">
            {action}
          </div>
        )}
      </div>
    </header>
  );
}

interface GovernanceKpiCardProps {
  tone: GovernanceTone;
  label: string;
  badge: string;
  badgeTestId?: string;
  value: ReactNode;
  unit?: ReactNode;
  valueTestId?: string;
  valueWrapperTestId?: string;
  valueColor?: string;
  compactValue?: boolean;
  description?: ReactNode;
  trailingAction?: ReactNode;
  cardTestId?: string;
  titleAttr?: string;
}

export function GovernanceKpiCard({
  tone,
  label,
  badge,
  badgeTestId,
  value,
  unit,
  valueTestId,
  valueWrapperTestId,
  valueColor,
  compactValue = false,
  description,
  trailingAction,
  cardTestId,
  titleAttr,
}: GovernanceKpiCardProps) {
  const toneStyle = GOVERNANCE_TONE_STYLES[tone];

  return (
    <div
      data-testid={cardTestId}
      className="min-w-0 rounded-lg border border-[#1e293b] p-4 transition-colors"
      style={{ background: toneStyle.cardBackground }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[0.6875rem] font-semibold uppercase tracking-[0.12em] text-[#9ba3b5]">
          {label}
        </span>

        <span
          data-testid={badgeTestId}
          className="shrink-0 rounded px-2 py-1 text-[0.6875rem] font-bold uppercase tracking-wide"
          style={{
            color: toneStyle.accent,
            backgroundColor: toneStyle.badgeBackground,
          }}
        >
          {badge}
        </span>
      </div>

      <div
        data-testid={valueWrapperTestId}
        className="mt-3 flex min-w-0 items-baseline gap-2"
      >
        <span
          data-testid={valueTestId}
          title={titleAttr}
          className={cn(
            compactValue
              ? "min-w-0 truncate font-mono text-[1.0625rem] font-semibold leading-snug tracking-tight"
              : "text-[2rem] font-semibold leading-none tracking-tight",
          )}
          style={{ color: valueColor ?? "#e2e8f0" }}
        >
          {value}
        </span>
        {unit && (
          <>
            {" "}
            <span className="shrink-0 text-xs text-[#9ba3b5]">{unit}</span>
          </>
        )}
      </div>

      {(description || trailingAction) && (
        <div className="mt-2 flex min-h-[24px] items-center justify-between gap-2">
          {description ? (
            <p className="min-w-0 truncate text-[0.6875rem] text-[#9ba3b5]">
              {description}
            </p>
          ) : (
            <span />
          )}
          {trailingAction}
        </div>
      )}
    </div>
  );
}
