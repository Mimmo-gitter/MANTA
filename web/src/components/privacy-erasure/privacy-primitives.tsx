"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { ContributorStatus, ErasureStepState } from "@/types/contributors";

/* ------------------------------------------------------------------------ */
/* Tokens (shared M.A.N.T.A. governance palette)                             */
/* ------------------------------------------------------------------------ */

export const PRIVACY_FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f131d]";

export const SECONDARY_BUTTON_CLASS = cn(
  "inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-[#2b3344] bg-[#161b27] px-4 text-[0.8125rem] font-medium text-[#cbd5e1] transition-colors hover:border-[#475569] hover:text-white disabled:cursor-not-allowed disabled:opacity-50",
  PRIVACY_FOCUS_RING,
);

export const PRIMARY_BUTTON_CLASS = cn(
  "inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-[#00e599] px-4 text-[0.8125rem] font-semibold text-[#06231a] transition-colors hover:bg-[#2aebb0] disabled:cursor-not-allowed disabled:opacity-50",
  PRIVACY_FOCUS_RING,
);

export const DESTRUCTIVE_BUTTON_CLASS = cn(
  "inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-[#ef4444]/60 bg-[#c81e1e] px-4 text-[0.8125rem] font-semibold text-white shadow-[0_0_0_1px_rgba(239,68,68,0.15)] transition-colors hover:bg-[#dc2626] disabled:cursor-not-allowed disabled:opacity-50",
  PRIVACY_FOCUS_RING,
);

export const SECTION_LABEL_CLASS =
  "text-[0.6875rem] font-medium uppercase tracking-[0.08em] text-[#94a3b8]";

/* ------------------------------------------------------------------------ */
/* Badges                                                                    */
/* ------------------------------------------------------------------------ */

const CONTRIBUTOR_STATUS_STYLES: Record<ContributorStatus, string> = {
  ACTIVE: "bg-[#0e2a3a] text-[#38bdf8]",
  ERASED: "bg-[#0f3327] text-[#00e599]",
};

export function ContributorStatusBadge({
  status,
  className,
}: {
  status: ContributorStatus;
  className?: string;
}) {
  return (
    <span
      data-testid="contributor-status-badge"
      data-status={status}
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-[3px] text-[0.6875rem] font-semibold uppercase tracking-[0.04em]",
        CONTRIBUTOR_STATUS_STYLES[status],
        className,
      )}
    >
      {status}
    </span>
  );
}

export type PillTone = "cyan" | "amber" | "mint" | "red" | "slate";

const PILL_TONES: Record<PillTone, string> = {
  cyan: "bg-[#0e2a3a] text-[#38bdf8]",
  amber: "bg-[#3a2c0d] text-[#fbbf24]",
  mint: "bg-[#0f3327] text-[#00e599]",
  red: "bg-[#3b1418] text-[#f87171]",
  slate: "border border-[#334155] bg-[#1a202c] text-[#94a3b8]",
};

export function Pill({
  tone,
  children,
  className,
  mono = false,
}: {
  tone: PillTone;
  children: ReactNode;
  className?: string;
  mono?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded px-2 py-[3px] text-[0.6875rem] font-semibold uppercase tracking-[0.04em]",
        mono && "font-mono normal-case tracking-normal",
        PILL_TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

const STEP_STATE_META: Record<ErasureStepState, { label: string; tone: PillTone }> = {
  completed: { label: "Completed", tone: "mint" },
  queued: { label: "Queued", tone: "amber" },
  not_completed: { label: "Not completed", tone: "red" },
  none_found: { label: "None found", tone: "slate" },
  failed: { label: "Failed", tone: "red" },
};

export function StepStateBadge({
  state,
  label,
}: {
  state: ErasureStepState;
  label?: string;
}) {
  const meta = STEP_STATE_META[state];
  return (
    <Pill tone={meta.tone} className="normal-case tracking-normal">
      {label ?? meta.label}
    </Pill>
  );
}

/* ------------------------------------------------------------------------ */
/* Layout pieces                                                             */
/* ------------------------------------------------------------------------ */

export function PanelCard({
  title,
  trailing,
  children,
  className,
  testId,
}: {
  title?: ReactNode;
  trailing?: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <section
      data-testid={testId}
      className={cn(
        "overflow-hidden rounded-xl border border-[#262d3d] bg-[#1a1f2b]",
        className,
      )}
    >
      {title && (
        <div className="flex items-center justify-between gap-3 border-b border-[#262d3d] px-4 py-3">
          <h3 className={SECTION_LABEL_CLASS}>{title}</h3>
          {trailing}
        </div>
      )}
      {children}
    </section>
  );
}

export function MetaField({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className={SECTION_LABEL_CLASS}>{label}</dt>
      <dd className="mt-1 min-w-0 break-words text-[0.8125rem] text-[#e2e8f0]">
        {children}
      </dd>
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* Native modal dialog shell                                                 */
/* ------------------------------------------------------------------------ */

interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  /** While locked (e.g. a destructive request is in flight) Escape/backdrop cannot close it. */
  locked?: boolean;
  labelledBy: string;
  describedBy?: string;
  variant: "modal" | "drawer";
  testId?: string;
  panelClassName?: string;
  children: ReactNode;
}

/**
 * Accessible wrapper around <dialog>.showModal(): native focus trap and inert
 * background, explicit role/aria-modal, Escape handling that is suppressed while
 * locked, and focus restoration to the element that opened it.
 */
export function ModalDialog({
  open,
  onClose,
  locked = false,
  labelledBy,
  describedBy,
  variant,
  testId,
  panelClassName,
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const lockedRef = useRef(locked);
  const openRef = useRef(open);

  useEffect(() => {
    lockedRef.current = locked;
  }, [locked]);

  useEffect(() => {
    openRef.current = open;
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      restoreFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
      const target = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (target && target.isConnected) {
        window.requestAnimationFrame(() => target.focus());
      }
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      data-testid={testId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && lockedRef.current) {
          // Prevents the browser close request while a destructive call is pending.
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!lockedRef.current) onClose();
      }}
      onClose={() => {
        // A close we did not request (e.g. browser close watcher) while locked: reopen.
        const dialog = dialogRef.current;
        if (openRef.current && lockedRef.current && dialog && !dialog.open) {
          dialog.showModal();
          return;
        }
        if (openRef.current) onClose();
      }}
      onMouseDown={(event) => {
        if (variant !== "drawer" || lockedRef.current) return;
        if (event.target === dialogRef.current) onClose();
      }}
      className={cn(
        "fixed inset-0 !m-0 h-dvh max-h-dvh w-screen max-w-none overflow-hidden border-0 bg-transparent p-0 text-[#e2e8f0] outline-none backdrop:bg-[#05070d]/75 backdrop:backdrop-blur-[2px]",
        variant === "drawer"
          ? "open:flex open:justify-end"
          : "open:flex open:items-center open:justify-center open:p-4",
      )}
    >
      {open && (
        <div
          className={cn(
            variant === "drawer"
              ? "flex h-full w-full max-w-[640px] flex-col overflow-hidden border-l border-[#262d3d] bg-[#151a24] shadow-2xl"
              : "flex max-h-[calc(100dvh-2rem)] w-full max-w-[540px] flex-col overflow-hidden rounded-2xl border border-[#2b3344] bg-[#181d29] shadow-[0_24px_64px_rgba(0,0,0,0.6)]",
            panelClassName,
          )}
        >
          {children}
        </div>
      )}
    </dialog>
  );
}
