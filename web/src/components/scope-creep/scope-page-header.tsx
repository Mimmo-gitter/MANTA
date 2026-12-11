import { cn } from "@/lib/utils";
import { STAGE2_VIEW_TABS } from "../../lib/scope-creep";
import type { Stage2Status } from "@/types/scope-creep";

export function ScopePageHeader() {
  return (
    <header className="flex flex-col gap-[6px]">
      <p className="font-mono text-[11px] font-medium uppercase leading-[16px] tracking-[1px] text-[#8b949e]">
        Engineering <span className="px-[4px]">/</span>{" "}
        <span className="text-[#00e599]">Scope Creep</span>
      </p>
      <div className="flex flex-col gap-[4px]">
        <h1 className="text-[24px] font-semibold leading-[32px] tracking-[-0.3px] text-[#e6edf3]">
          Scope Creep Analysis
        </h1>
        <p className="text-[14px] leading-[20px] text-[#8b949e]">
          Review changes to Jira acceptance criteria and identify potential
          scope expansion during active sprints.
        </p>
      </div>
    </header>
  );
}

/**
 * "Stage 2 / View" segmented filter. Clicking the active segment clears it so that
 * unverified (timed-out, failed...) alerts are never hidden by default.
 */
export function Stage2ViewTabs({
  value,
  counts,
  onChange,
  disabled = false,
}: {
  value: Stage2Status | "ALL";
  counts?: Partial<Record<Stage2Status, number>>;
  onChange: (next: Stage2Status | "ALL") => void;
  disabled?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label="Stage 2 verification view"
      data-testid="scope-stage2-tabs"
      className="inline-flex h-[34px] max-w-full items-center gap-[4px] self-start overflow-x-auto rounded-[8px] border border-[#2a3441] bg-[#171e26] px-[12px]"
    >
      <span className="mr-[6px] whitespace-nowrap font-mono text-[11px] text-[#8b949e]">
        Stage 2 / View:
      </span>
      {STAGE2_VIEW_TABS.map((tab) => {
        const active = value === tab.value;
        const count = counts?.[tab.value];
        return (
          <button
            key={tab.value}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            title={typeof count === "number" ? `${count} in scope` : undefined}
            onClick={() => onChange(active ? "ALL" : tab.value)}
            className={cn(
              "inline-flex h-[24px] items-center whitespace-nowrap rounded-[6px] px-[10px] text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-50",
              active
                ? "bg-[#13382e] font-semibold text-[#00e599]"
                : "text-[#8b949e] hover:bg-[rgba(248,250,252,0.05)] hover:text-[#c9d1d9]",
            )}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}
