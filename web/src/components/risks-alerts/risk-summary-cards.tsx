"use client";

import {
  AlertCircle,
  AlertTriangle,
  Info,
  Shield,
  type LucideIcon,
} from "lucide-react";

import { cn } from "@/lib/utils";
import {
  STREAM_TONE_DOT,
  STREAM_TONE_TEXT,
  type StreamPresentation,
} from "@/lib/risks-alerts-presentation";
import type { RiskCounts, SeverityFilter } from "@/types/risks-alerts";
import { SEVERITY_THEME } from "@/components/risks-alerts/risk-severity-badge";

interface RiskSummaryCardsProps {
  counts: RiskCounts;
  /** Unacknowledged (OPEN) alerts per severity, from the same loaded data. */
  openCounts: Pick<RiskCounts, "CRITICAL" | "HIGH" | "MEDIUM">;
  activeSeverity: SeverityFilter;
  stream: StreamPresentation;
  isLoading: boolean;
  onSelectSeverity: (severity: SeverityFilter) => void;
}

interface CardSpec {
  id: "active" | "critical" | "high" | "medium";
  label: string;
  icon: LucideIcon;
  iconClass: string;
  numberClass: string;
  barClass: string;
  dotClass: string;
  chipClass: string;
  severity: SeverityFilter;
  value: number;
  chipText: string;
}

function barWidth(value: number, total: number): string {
  if (value <= 0 || total <= 0) return "0%";
  return `${Math.max(6, Math.round((value / total) * 100))}%`;
}

export function RiskSummaryCards({
  counts,
  openCounts,
  activeSeverity,
  stream,
  isLoading,
  onSelectSeverity,
}: RiskSummaryCardsProps) {
  const cards: CardSpec[] = [
    {
      id: "active",
      label: "Active Risks",
      icon: Shield,
      iconClass: "text-[#00e599]",
      numberClass: "text-[#00e599]",
      barClass: "bg-[#00e599]",
      dotClass: "",
      chipClass: "",
      severity: "ALL",
      value: counts.active,
      chipText: stream.label,
    },
    {
      id: "critical",
      label: "Critical",
      icon: AlertCircle,
      iconClass: SEVERITY_THEME.CRITICAL.text,
      numberClass: SEVERITY_THEME.CRITICAL.number,
      barClass: SEVERITY_THEME.CRITICAL.bar,
      dotClass: SEVERITY_THEME.CRITICAL.dot,
      chipClass: "text-[#fca5a5]",
      severity: "CRITICAL",
      value: counts.CRITICAL,
      chipText: `${openCounts.CRITICAL} UNACKNOWLEDGED`,
    },
    {
      id: "high",
      label: "High",
      icon: AlertTriangle,
      iconClass: SEVERITY_THEME.HIGH.text,
      numberClass: SEVERITY_THEME.HIGH.number,
      barClass: SEVERITY_THEME.HIGH.bar,
      dotClass: SEVERITY_THEME.HIGH.dot,
      chipClass: "text-[#fbbf24]",
      severity: "HIGH",
      value: counts.HIGH,
      chipText: `${openCounts.HIGH} UNACKNOWLEDGED`,
    },
    {
      id: "medium",
      label: "Medium",
      icon: Info,
      iconClass: SEVERITY_THEME.MEDIUM.text,
      numberClass: SEVERITY_THEME.MEDIUM.number,
      barClass: SEVERITY_THEME.MEDIUM.bar,
      dotClass: SEVERITY_THEME.MEDIUM.dot,
      chipClass: "text-[#22d3ee]",
      severity: "MEDIUM",
      value: counts.MEDIUM,
      chipText: `${openCounts.MEDIUM} UNACKNOWLEDGED`,
    },
  ];

  return (
    <section
      data-testid="risk-summary-cards"
      aria-label="Active risks by severity"
      className="grid w-full grid-cols-1 gap-[12px] sm:grid-cols-2 xl:grid-cols-4"
    >
      {cards.map((card) => {
        const Icon = card.icon;
        const isActiveCard = card.id === "active";
        const selected = !isActiveCard && activeSeverity === card.severity;

        const content = (
          <>
            <span className="flex items-start justify-between gap-[8px]">
              <span className="font-mono text-[0.6875rem] uppercase leading-[1rem] tracking-[1.6px] text-[#c3cad8]">
                {card.label}
              </span>
              <Icon
                className={cn("size-[18px] shrink-0", card.iconClass)}
                aria-hidden="true"
              />
            </span>

            <span className="mt-[10px] flex flex-wrap items-end justify-between gap-[8px]">
              {isLoading ? (
                <span
                  aria-hidden="true"
                  className="h-[38px] w-[44px] animate-pulse rounded-[4px] bg-[#1f2433]"
                />
              ) : (
                <span
                  data-testid={`risk-summary-${card.id}-count`}
                  className={cn(
                    "text-[2.25rem] font-medium leading-[2.5rem]",
                    card.numberClass,
                  )}
                >
                  {card.value}
                </span>
              )}

              <span
                data-testid={
                  isActiveCard
                    ? "risk-summary-stream-chip"
                    : `risk-summary-${card.id}-chip`
                }
                className={cn(
                  "mb-[4px] inline-flex items-center gap-[6px] rounded-[3px] bg-[#0d111a] px-[8px] py-[3px] font-mono text-[0.6875rem] font-semibold uppercase leading-[0.875rem] tracking-[0.8px]",
                  isActiveCard ? STREAM_TONE_TEXT[stream.tone] : card.chipClass,
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-[5px] rounded-full",
                    isActiveCard ? STREAM_TONE_DOT[stream.tone] : card.dotClass,
                  )}
                />
                {card.chipText}
              </span>
            </span>

            <span
              aria-hidden="true"
              className="mt-[14px] block h-[3px] w-full overflow-hidden rounded-full bg-[#222838]"
            >
              <span
                className={cn("block h-full rounded-full", card.barClass)}
                style={{
                  width: isActiveCard
                    ? counts.active > 0
                      ? "100%"
                      : "0%"
                    : barWidth(card.value, counts.active),
                }}
              />
            </span>
          </>
        );

        const cardClass = cn(
          "flex flex-col rounded-[8px] border border-solid bg-[#161b26] px-[12px] pb-[12px] pt-[14px] text-left",
          selected ? "border-[#8a6a2c]" : "border-[#222838]",
          selected && card.id === "critical" && "border-[#a14a4a]",
          selected && card.id === "medium" && "border-[#2b7a8a]",
        );

        if (isActiveCard) {
          return (
            <div
              key={card.id}
              data-testid="risk-summary-active"
              className={cardClass}
            >
              {content}
            </div>
          );
        }

        return (
          <button
            key={card.id}
            type="button"
            data-testid={`risk-summary-${card.id}`}
            aria-pressed={selected}
            aria-label={`${card.label}: ${card.value} active ${card.value === 1 ? "risk" : "risks"}. ${selected ? "Clear severity filter" : "Filter by this severity"}`}
            onClick={() => onSelectSeverity(selected ? "ALL" : card.severity)}
            className={cn(
              cardClass,
              "transition-colors hover:border-[#323a50] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
            )}
          >
            {content}
          </button>
        );
      })}
    </section>
  );
}
