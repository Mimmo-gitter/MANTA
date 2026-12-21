
import { KpiTag, type BadgeTone } from "@/components/scope-creep/scope-badges";
import { kpiBadges } from "@/lib/scope-creep";
import { cn } from "@/lib/utils";
import type { ScopeAlertSummary } from "@/types/scope-creep";

const CARD =
  "flex min-h-[150px] flex-col rounded-[12px] border border-[#272B38] bg-[#151C28] px-[16px] pb-[16px] pt-[18px]";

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
    <section
      data-testid={`scope-kpi-${spec.key}`}
      aria-label={spec.label}
      className={CARD}
    >
      <div className="flex min-h-[32px] items-start justify-between gap-3">
        <h2 className="min-w-0 flex-1 text-[0.6875rem] font-medium uppercase leading-[1rem] tracking-[0.45px] text-[#8B93A7]">
          {spec.label}
        </h2>

        <KpiTag tone={spec.tag.tone} mono={spec.tag.mono}>
          {spec.tag.label}
        </KpiTag>
      </div>

      <p className="mt-[20px] flex items-baseline gap-[9px]">
        <span
          data-testid={`scope-kpi-${spec.key}-value`}
          className={cn(
            "text-[1.625rem] font-semibold leading-[1.875rem] tabular-nums",
            spec.valueClass,
          )}
        >
          {spec.value}
        </span>

        <span className="text-[0.75rem] text-[#8B93A7]">{spec.unit}</span>
      </p>

      <p className="mt-auto pt-[10px] text-[0.75rem] leading-[1.0625rem] text-[#8B93A7]">
        {spec.description}
      </p>
    </section>
  );
}

export function ScopeKpiCards({
  summary,
  isLive,
}: {
  summary: ScopeAlertSummary;
  isLive: boolean;
}) {
  const badges = kpiBadges(summary, isLive);
  const cards: CardSpec[] = [
    {
      key: "total",
      label: "Total Changes",
      value: summary.total_changes,
      unit: "revisions",
      description: "AC edits detected since sprint start",
      valueClass: "text-[#E5E7EB]",
      tag: { ...badges.total, mono: true },
    },
    {
      key: "potential",
      label: "Potential Scope Changes",
      value: summary.potential_scope_changes,
      unit: "flagged",
      description: "Requires PM lexical & semantic review",
      valueClass:
        summary.potential_scope_changes > 0
          ? "text-[#fcd34d]"
          : "text-[#E5E7EB]",
      tag: badges.potential,
    },
    {
      key: "critical",
      label: "Critical Changes",
      value: summary.critical_changes,
      unit: "alerts",
      description: "Safety or modal constraints weakened",
      valueClass:
        summary.critical_changes > 0
          ? "text-[#ff4d4d]"
          : "text-[#E5E7EB]",
      tag: badges.critical,
    },
    {
      key: "awaiting",
      label: "Awaiting Review",
      value: summary.awaiting_review,
      unit: "unresolved",
      description: "Awaiting human review decision",
      valueClass:
        summary.awaiting_review > 0 ? "text-[#fcd34d]" : "text-[#E5E7EB]",
      tag: badges.awaiting,
    },
  ];

  return (
    <div
      data-testid="scope-kpi-cards"
      className="grid grid-cols-1 gap-[14px] sm:grid-cols-2 xl:grid-cols-4"
    >
      {cards.map((card) => (
        <KpiCard key={card.key} spec={card} />
      ))}
    </div>
  );
}

const ERROR_LABELS = [
  "Total Changes",
  "Potential Scope Changes",
  "Critical Changes",
  "Awaiting Review",
];

export function ScopeKpiCardsError() {
  return (
    <div
      data-testid="scope-kpi-cards-error"
      className="grid grid-cols-1 gap-[14px] sm:grid-cols-2 xl:grid-cols-4"
    >
      {ERROR_LABELS.map((label) => (
        <section
          key={label}
          aria-label={label}
          className={cn(CARD, "min-h-[150px]")}
        >
          <div className="flex min-h-[32px] items-start justify-between gap-3">
            <h2 className="min-w-0 flex-1 text-[0.6875rem] font-medium uppercase leading-[1rem] tracking-[0.45px] text-[#8B93A7]">
              {label}
            </h2>

            <KpiTag tone="red" mono>
              Error
            </KpiTag>
          </div>

          <p className="mt-[20px] text-[1.625rem] font-semibold leading-[1.875rem] text-[#ff4d4d]">
            —
          </p>

          <p className="mt-auto pt-[10px] text-[0.75rem] leading-[1.0625rem] text-[#8B93A7]">
            Data retrieval failed
          </p>
        </section>
      ))}
    </div>
  );
}

function Bar({ className }: { className: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block animate-pulse rounded-[6px] bg-[#303647]",
        className,
      )}
    />
  );
}

export function ScopeKpiCardsSkeleton() {
  return (
    <div
      data-testid="scope-kpi-cards-skeleton"
      aria-busy="true"
      className="grid grid-cols-1 gap-[14px] sm:grid-cols-2 xl:grid-cols-4"
    >
      {ERROR_LABELS.map((label) => (
        <div key={label} className={cn(CARD, "min-h-[150px] gap-[14px]")}>
          <div className="flex items-center justify-between gap-3">
            <Bar className="h-[12px] w-[110px]" />
            <Bar className="h-[15px] w-[52px]" />
          </div>

          <Bar className="h-[28px] w-[75px]" />
          <Bar className="mt-auto h-[10px] w-[170px]" />
        </div>
      ))}
    </div>
  );
}
