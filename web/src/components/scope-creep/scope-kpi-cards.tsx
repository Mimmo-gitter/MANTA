import { KpiTag, type BadgeTone } from "@/components/scope-creep/scope-badges";
import { kpiBadges } from "@/lib/scope-creep";
import { cn } from "@/lib/utils";
import type { ScopeAlertSummary } from "@/types/scope-creep";

const CARD =
  "flex min-h-[150px] flex-col rounded-[12px] border border-[#262f3b] bg-[#1d2630] px-[16px] pb-[16px] pt-[18px]";

interface CardSpec {
  key: string;
  label: string;
  value: number;
  unit: string;
  description: string;
  valueClass: string;
  tag: { label: string; tone: BadgeTone; mono?: boolean };
}

function KpiCard({ spec }: { spec: CardSpec }) {
  return (
    <section data-testid={`scope-kpi-${spec.key}`} aria-label={spec.label} className={CARD}>
      <div className="flex items-start justify-between gap-[12px]">
        <h2 className="max-w-[140px] text-[12px] font-medium uppercase leading-[16px] tracking-[0.4px] text-[#8b949e]">
          {spec.label}
        </h2>
        <KpiTag tone={spec.tag.tone} mono={spec.tag.mono}>
          {spec.tag.label}
        </KpiTag>
      </div>
      <p className="mt-[12px] flex items-baseline gap-[10px]">
        <span
          data-testid={`scope-kpi-${spec.key}-value`}
          className={cn("text-[26px] font-semibold leading-[32px]", spec.valueClass)}
        >
          {spec.value}
        </span>
        <span className="text-[13px] text-[#8b949e]">{spec.unit}</span>
      </p>
      <p className="mt-auto pt-[8px] text-[12px] leading-[18px] text-[#8b949e]">{spec.description}</p>
    </section>
  );
}

export function ScopeKpiCards({ summary, isLive }: { summary: ScopeAlertSummary; isLive: boolean }) {
  const tags = kpiBadges(summary, isLive);
  const cards: CardSpec[] = [
    {
      key: "total",
      label: "Total Changes",
      value: summary.total_changes,
      unit: "revisions",
      description: "AC edits detected since sprint start",
      valueClass: "text-[#e6edf3]",
      tag: { ...tags.total, mono: true },
    },
    {
      key: "potential",
      label: "Potential Scope Changes",
      value: summary.potential_scope_changes,
      unit: "flagged",
      description: "Requires PM lexical & semantic review",
      valueClass: summary.potential_scope_changes > 0 ? "text-[#fcd34d]" : "text-[#e6edf3]",
      tag: tags.potential,
    },
    {
      key: "critical",
      label: "Critical Changes",
      value: summary.critical_changes,
      unit: "alerts",
      description: "Safety or modal constraints weakened",
      valueClass: summary.critical_changes > 0 ? "text-[#ff4d4d]" : "text-[#e6edf3]",
      tag: tags.critical,
    },
    {
      key: "awaiting",
      label: "Awaiting Review",
      value: summary.awaiting_review,
      unit: "unresolved",
      description: "Awaiting human review decision",
      valueClass: "text-[#e6edf3]",
      tag: tags.awaiting,
    },
  ];
  return (
    <div data-testid="scope-kpi-cards" className="grid grid-cols-1 gap-[16px] sm:grid-cols-2 xl:grid-cols-4">
      {cards.map((card) => (
        <KpiCard key={card.key} spec={card} />
      ))}
    </div>
  );
}

const ERROR_LABELS = ["Total Changes", "Potential Scope Changes", "Critical Changes", "Awaiting Review"];

export function ScopeKpiCardsError() {
  return (
    <div data-testid="scope-kpi-cards-error" className="grid grid-cols-1 gap-[16px] sm:grid-cols-2 xl:grid-cols-4">
      {ERROR_LABELS.map((label) => (
        <section key={label} aria-label={label} className={cn(CARD, "min-h-[132px]")}>
          <div className="flex items-start justify-between gap-[12px]">
            <h2 className="max-w-[140px] text-[12px] font-medium uppercase leading-[16px] tracking-[0.4px] text-[#8b949e]">
              {label}
            </h2>
            <KpiTag tone="red" mono>
              Error
            </KpiTag>
          </div>
          <span aria-hidden="true" className="mt-[22px] block h-[3px] w-[20px] rounded bg-[#5b6470]" />
          <p className="mt-auto pt-[10px] text-[12px] leading-[18px] text-[#8b949e]">Data retrieval failed</p>
        </section>
      ))}
    </div>
  );
}

function Bar({ className }: { className: string }) {
  return <span aria-hidden="true" className={cn("block animate-pulse rounded-[6px] bg-[#262f3b]", className)} />;
}

export function ScopeKpiCardsSkeleton() {
  return (
    <div
      data-testid="scope-kpi-cards-skeleton"
      aria-busy="true"
      className="grid grid-cols-1 gap-[16px] sm:grid-cols-2 xl:grid-cols-4"
    >
      {ERROR_LABELS.map((label) => (
        <div key={label} className={cn(CARD, "min-h-[114px] gap-[14px]")}>
          <div className="flex items-center justify-between">
            <Bar className="h-[12px] w-[96px]" />
            <Bar className="h-[14px] w-[46px]" />
          </div>
          <Bar className="h-[28px] w-[80px]" />
          <Bar className="h-[10px] w-[160px]" />
        </div>
      ))}
    </div>
  );
}
