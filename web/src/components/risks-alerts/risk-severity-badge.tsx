import { cn } from "@/lib/utils";
import {
  SEVERITY_LABELS,
  formatStatusLabel,
  normalizeSeverity,
  normalizeStatus,
} from "@/lib/risks-alerts";
import type { RiskSeverityLevel } from "@/types/risks-alerts";

export interface SeverityTheme {
  /** Solid severity tag (alert card, drawer). */
  tag: string;
  /** Accent text colour. */
  text: string;
  /** Large summary-card number. */
  number: string;
  /** Underline bar of the summary card and the toast countdown. */
  bar: string;
  dot: string;
  /** Border + glow of the live toast. */
  toast: string;
  /** Tinted chip (active-filter chip). */
  chip: string;
  /** Text colour of the status pill on an unacknowledged card. */
  pillText: string;
}

export const SEVERITY_THEME: Record<RiskSeverityLevel, SeverityTheme> = {
  CRITICAL: {
    tag: "border-[#b91c1c] bg-[#991b1b] text-[#fee2e2]",
    text: "text-[#f87171]",
    number: "text-[#fca5a5]",
    bar: "bg-[#f87171]",
    dot: "bg-[#ef4444]",
    toast:
      "border-[rgba(239,68,68,0.55)] shadow-[0px_12px_36px_rgba(239,68,68,0.15)]",
    chip: "border-[rgba(239,68,68,0.35)] bg-[rgba(239,68,68,0.12)] text-[#f87171]",
    pillText: "text-[#fda4af]",
  },
  HIGH: {
    tag: "border-[#2a2f3b] bg-[#171b25] text-[#fbbf24]",
    text: "text-[#fbbf24]",
    number: "text-[#fdba74]",
    bar: "bg-[#f59e0b]",
    dot: "bg-[#f59e0b]",
    toast:
      "border-[rgba(245,158,11,0.55)] shadow-[0px_12px_36px_rgba(245,158,11,0.12)]",
    chip: "border-[rgba(245,158,11,0.35)] bg-[rgba(245,158,11,0.12)] text-[#fbbf24]",
    pillText: "text-[#fbbf24]",
  },
  MEDIUM: {
    tag: "border-[#2a2f3b] bg-[#171b25] text-[#22d3ee]",
    text: "text-[#22d3ee]",
    number: "text-[#67e8f9]",
    bar: "bg-[#22d3ee]",
    dot: "bg-[#22d3ee]",
    toast:
      "border-[rgba(34,211,238,0.5)] shadow-[0px_12px_36px_rgba(34,211,238,0.12)]",
    chip: "border-[rgba(34,211,238,0.35)] bg-[rgba(34,211,238,0.12)] text-[#22d3ee]",
    pillText: "text-[#22d3ee]",
  },
  LOW: {
    tag: "border-[#1e3a8a] bg-[#0f1c3d] text-[#60a5fa]",
    text: "text-[#60a5fa]",
    number: "text-[#93c5fd]",
    bar: "bg-[#3b82f6]",
    dot: "bg-[#3b82f6]",
    toast:
      "border-[rgba(59,130,246,0.5)] shadow-[0px_12px_36px_rgba(59,130,246,0.12)]",
    chip: "border-[rgba(59,130,246,0.35)] bg-[rgba(59,130,246,0.12)] text-[#60a5fa]",
    pillText: "text-[#60a5fa]",
  },
};

const UNKNOWN_THEME: SeverityTheme = {
  tag: "border-[#252b3b] bg-[#1a2030] text-[#cbd5e1]",
  text: "text-[#94a3b8]",
  number: "text-[#cbd5e1]",
  bar: "bg-[#64748b]",
  dot: "bg-[#64748b]",
  toast: "border-[#252b3b] shadow-[0px_12px_36px_rgba(0,0,0,0.5)]",
  chip: "border-[#252b3b] bg-[#1a2030] text-[#cbd5e1]",
  pillText: "text-[#cbd5e1]",
};

export function getSeverityTheme(severity: string): SeverityTheme {
  const level = normalizeSeverity(severity);
  return level ? SEVERITY_THEME[level] : UNKNOWN_THEME;
}

export function getSeverityLabel(severity: string): string {
  const level = normalizeSeverity(severity);
  return level ? SEVERITY_LABELS[level] : severity.trim() || "Unknown";
}

/** Solid severity block used at the left of every alert card (Figma). */
export function RiskSeverityTag({
  severity,
  withDot = false,
  size = "md",
}: {
  severity: string;
  withDot?: boolean;
  /** "lg" is the taller block of the feed card. */
  size?: "md" | "lg";
}) {
  const theme = getSeverityTheme(severity);

  return (
    <span
      data-testid="risk-severity-tag"
      className={cn(
        "inline-flex shrink-0 items-center gap-[6px] rounded-[3px] border border-solid font-mono font-semibold uppercase tracking-[0.8px]",
        size === "lg"
          ? "min-h-[24px] px-[8px] text-[0.6875rem] leading-[0.875rem] tracking-[1px]"
          : "px-[8px] py-[3px] text-[0.6875rem] leading-[0.875rem]",
        theme.tag,
      )}
    >
      {withDot && (
        <span
          aria-hidden="true"
          className={cn("size-[6px] rounded-full", theme.dot)}
        />
      )}
      {getSeverityLabel(severity)}
    </span>
  );
}

/**
 * Status pill with a leading dot. An unacknowledged risk takes its colour from
 * the risk's severity (as in the Figma feed); an acknowledged one is green.
 * Only the backend status is shown: who acknowledged it and when is not
 * available, so it is never displayed.
 */
export function RiskStatusPill({
  status,
  severity,
}: {
  status: string;
  severity?: string;
}) {
  const acknowledged = normalizeStatus(status) === "ACKNOWLEDGED";
  const theme = severity ? getSeverityTheme(severity) : null;

  return (
    <span
      data-testid="risk-status-pill"
      data-status={normalizeStatus(status)}
      className={cn(
        "inline-flex shrink-0 items-center gap-[7px] rounded-full border border-solid px-[9px] py-[1px] font-mono text-[0.6875rem] font-semibold uppercase leading-[1rem] tracking-[0.6px]",
        acknowledged
          ? "border-[rgba(0,229,153,0.35)] bg-[rgba(0,229,153,0.08)] text-[#00e599]"
          : cn(
              "border-[#262d3d] bg-[#1a1f2c]",
              theme?.pillText ?? "text-[#fda4af]",
            ),
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-[7px] rounded-full",
          acknowledged ? "bg-[#00e599]" : (theme?.dot ?? "bg-[#fb7185]"),
        )}
      />
      {formatStatusLabel(status)}
    </span>
  );
}
