import { cn } from "@/lib/utils";
import { REVIEW_STATUS_LABELS } from "@/lib/scope-creep";
import type {
  ScopeReviewStatus,
  ScopeSeverity,
  ScopeVerdict,
} from "@/types/scope-creep";

export type BadgeTone = "red" | "yellow" | "green" | "cyan" | "neutral";

// Fills sampled from the Figma frames.
const TONE: Record<BadgeTone, string> = {
  red: "bg-[#3d1214] text-[#ff6b6b]",
  yellow: "bg-[#2d220b] text-[#fcd34d]",
  green: "bg-[#13382e] text-[#00e599]",
  cyan: "bg-[#0f293a] text-[#38bdf8]",
  neutral: "bg-[rgba(139,148,158,0.12)] text-[#8b949e]",
};

/** Small uppercase status tag (e.g. COMPLETED, ERROR, AUDIT TIMELINE). */
export function MonoTag({
  tone,
  children,
  outlined = false,
  className,
  testId,
}: {
  tone: BadgeTone;
  children: React.ReactNode;
  outlined?: boolean;
  className?: string;
  testId?: string;
}) {
  return (
    <span
      data-testid={testId}
      className={cn(
        "inline-flex h-[20px] shrink-0 items-center whitespace-nowrap rounded-[4px] px-[7px] font-mono text-[11px] font-medium uppercase leading-none tracking-[0.4px]",
        TONE[tone],
        outlined && "border border-current bg-transparent",
        className,
      )}
    >
      {children}
    </span>
  );
}

/** Rounded sans badge used by the KPI cards (POSSIBLE, P1 RISK, PENDING, CLEAR...). */
export function KpiTag({
  tone,
  children,
  mono = false,
}: {
  tone: BadgeTone;
  children: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-[22px] shrink-0 items-center whitespace-nowrap rounded-[6px] px-[8px] text-[11.5px] font-semibold uppercase leading-none tracking-[0.3px]",
        mono && "font-mono font-medium",
        TONE[tone],
      )}
    >
      {children}
    </span>
  );
}

export function SeverityBadge({
  severity,
  className,
}: {
  severity: ScopeSeverity;
  className?: string;
}) {
  if (severity === "NONE") {
    return (
      <span
        data-testid="scope-severity-badge"
        data-severity={severity}
        className={cn(
          "inline-flex h-[20px] items-center rounded-full border border-[#2a3441] bg-[#171e26] px-[8px] text-[12px] font-semibold uppercase leading-none text-[#c9d1d9]",
          className,
        )}
      >
        NONE
      </span>
    );
  }
  return (
    <span
      data-testid="scope-severity-badge"
      data-severity={severity}
      className={cn(
        "inline-flex h-[20px] items-center rounded-full px-[8px] text-[12px] font-semibold uppercase leading-none",
        severity === "CRITICAL" ? TONE.red : TONE.yellow,
        className,
      )}
    >
      {severity}
    </span>
  );
}

export function VerdictBadge({ verdict }: { verdict: ScopeVerdict }) {
  const tone: BadgeTone =
    verdict === "POSSIBLE_SCOPE_CHANGE"
      ? "yellow"
      : verdict === "NO_SCOPE_CHANGE"
        ? "green"
        : "neutral";
  return (
    <span
      data-testid="scope-verdict-badge"
      className={cn(
        "inline-flex h-[20px] items-center whitespace-nowrap rounded-[4px] px-[6px] font-mono text-[11px] font-semibold leading-none",
        TONE[tone],
      )}
    >
      {verdict}
    </span>
  );
}

export function ReviewBadge({
  status,
  className,
}: {
  status: ScopeReviewStatus;
  className?: string;
}) {
  const tone: BadgeTone =
    status === "PENDING_REVIEW"
      ? "yellow"
      : status === "REVIEWED"
        ? "green"
        : "neutral";
  return (
    <span
      data-testid="scope-review-badge"
      data-status={status}
      className={cn(
        "inline-flex h-[20px] items-center whitespace-nowrap rounded-full px-[8px] text-[12px] font-semibold leading-none",
        TONE[tone],
        className,
      )}
    >
      {REVIEW_STATUS_LABELS[status]}
    </span>
  );
}
