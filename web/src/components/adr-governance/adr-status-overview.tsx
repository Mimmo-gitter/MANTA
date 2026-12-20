import { ArrowRight } from "lucide-react";

import type { ADRStatusCounts } from "@/types/adr-governance";

interface ADRStatusOverviewProps {
  counts: ADRStatusCounts;
  onViewQuarantined: () => void;
  onViewApproved: () => void;
}

const statusCards = [
  {
    key: "pending_review",
    label: "PENDING REVIEW",
    badge: "ACTION REQ",
    description: "Awaiting Solution Architect approval",
    accent: "#f59e0b",
    badgeBackground: "rgba(245, 158, 11, 0.12)",
    cardBackground:
      "linear-gradient(135deg, #211f27 0%, #29232a 55%, #302329 100%)",
  },
  {
    key: "approved",
    label: "APPROVED",
    badge: "VERIFIED",
    description: "Indexed in private vector store",
    accent: "#00e599",
    badgeBackground: "rgba(0, 229, 153, 0.12)",
    cardBackground: "linear-gradient(135deg, #191f29 0%, #17252a 100%)",
  },
  {
    key: "rejected",
    label: "REJECTED",
    badge: "DISMISSED",
    description: "Excluded from search indexing",
    accent: "#9ca3af",
    badgeBackground: "rgba(156, 163, 175, 0.12)",
    cardBackground: "linear-gradient(135deg, #191d28 0%, #1b202b 100%)",
  },
  {
    key: "quarantined",
    label: "QUARANTINED",
    badge: "PII SCAN FAILED",
    description: "Processing halted",
    accent: "#f87171",
    badgeBackground: "rgba(248, 113, 113, 0.12)",
    cardBackground: "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
  },
] as const;

export function ADRStatusOverview({
  counts,
  onViewQuarantined,
  onViewApproved,
}: ADRStatusOverviewProps) {
  return (
    <section
      aria-label="ADR status overview"
      className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
    >
      {statusCards.map((card) => {
        const count = counts[card.key];

        return (
          <div
            key={card.key}
            className="min-w-0 rounded-lg border p-4 transition-colors"
            style={{ background: card.cardBackground }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[0.6875rem] font-semibold tracking-[0.12em] text-[#9ba3b5]">
                {card.label}
              </span>

              <span
                className="shrink-0 rounded px-2 py-1 text-[0.6875rem] font-bold tracking-wide"
                style={{
                  color: card.accent,
                  backgroundColor: card.badgeBackground,
                }}
              >
                {card.badge}
              </span>
            </div>

            <div className="mt-3 flex items-baseline gap-2">
              <span
                className="text-[2rem] font-semibold leading-none tracking-tight"
                style={{
                  color:
                    card.key === "quarantined" && count > 0
                      ? card.accent
                      : "#e2e8f0",
                }}
              >
                {count}
              </span>

              <span className="text-xs text-[#9ba3b5]">
                {count === 1 ? "record" : "records"}
              </span>
            </div>

            <div className="mt-2 flex min-h-[28px] items-center justify-between gap-2">
              <p className="min-w-0 truncate text-[0.6875rem] text-[#9ba3b5]">
                {card.description}
              </p>

              {card.key === "quarantined" && count > 0 && (
                <button
                  type="button"
                  onClick={onViewQuarantined}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[#fca5a5] px-3 py-1.5 text-[0.6875rem] font-semibold text-[#35191d] transition-colors hover:bg-[#fecaca] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f87171] focus-visible:ring-offset-2 focus-visible:ring-offset-[#211d27]"
                >
                  Details
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}

              {card.key === "approved" && count > 0 && (
                <button
                  type="button"
                  onClick={onViewApproved}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[#00e599] px-3 py-1.5 text-[0.6875rem] font-semibold text-[#10251f] transition-colors hover:bg-[#5fffc1] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#191f29]"
                >
                  Details
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
