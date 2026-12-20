"use client";

import { CONTRIBUTORS_API_MAX_RESULTS } from "@/lib/contributors-api";
import type { ContributorDirectoryKpis } from "@/types/contributors";
import { Pill, type PillTone } from "./privacy-primitives";

interface KpiCardProps {
  label: string;
  badge: string;
  badgeTone: PillTone;
  value: string;
  valueColor: string;
  description: string;
  testId: string;
}

function KpiCard({
  label,
  badge,
  badgeTone,
  value,
  valueColor,
  description,
  testId,
}: KpiCardProps) {
  return (
    <div
      data-testid={testId}
      className="flex min-w-0 flex-col rounded-xl border border-[#262d3d] bg-[#1a1f2b] px-4 pb-4 pt-4"
    >
      <div className="flex items-start justify-between gap-3">
        <span className="min-w-0 text-[0.75rem] font-medium uppercase leading-4 tracking-[0.06em] text-[#94a3b8]">
          {label}
        </span>
        <Pill tone={badgeTone}>{badge}</Pill>
      </div>
      <span
        data-testid={`${testId}-value`}
        className="mt-4 text-[1.625rem] font-semibold leading-none tracking-tight"
        style={{ color: valueColor }}
      >
        {value}
      </span>
      <p className="mt-4 text-[0.78125rem] leading-[1.125rem] text-[#8a94a8]">
        {description}
      </p>
    </div>
  );
}

export function PrivacyErasureKpiSkeleton() {
  return (
    <section
      aria-label="Loading privacy metrics"
      aria-busy="true"
      className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
    >
      {[0, 1, 2, 3].map((idx) => (
        <div
          key={idx}
          className="h-[112px] rounded-xl border border-[#262d3d] bg-[#1a1f2b] p-4"
        >
          <div className="flex justify-between">
            <div className="h-3 w-24 animate-pulse rounded bg-[#262d3d]" />
            <div className="h-4 w-12 animate-pulse rounded bg-[#262d3d]" />
          </div>
          <div className="mt-4 h-7 w-12 animate-pulse rounded bg-[#262d3d]" />
          <div className="mt-4 h-3 w-36 animate-pulse rounded bg-[#262d3d]" />
        </div>
      ))}
    </section>
  );
}

interface PrivacyErasureKpiProps {
  kpis: ContributorDirectoryKpis;
  /** Erasures run in this browser session whose receipt has queued or incomplete steps. */
  sessionAttentionCount: number;
}

/**
 * KPI strip derived transparently from the loaded directory records.
 * "Requires attention" is not exposed by the contributors API, so it only counts
 * receipts returned to this session.
 */
export function PrivacyErasureKpi({
  kpis,
  sessionAttentionCount,
}: PrivacyErasureKpiProps) {
  const isEmpty = kpis.total === 0;
  return (
    <section
      aria-label="Contributor privacy summary"
      data-testid="privacy-kpi-strip"
      className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
    >
      <KpiCard
        testId="privacy-kpi-total"
        label="Total Contributors"
        badge={isEmpty ? "Empty" : kpis.possiblyTruncated ? "Capped" : "Loaded"}
        badgeTone={isEmpty ? "slate" : "amber"}
        value={String(kpis.total)}
        valueColor="#e2e8f0"
        description={
          kpis.possiblyTruncated
            ? `API returns at most ${CONTRIBUTORS_API_MAX_RESULTS} records; more may exist.`
            : "All tenant erasure requests."
        }
      />
      <KpiCard
        testId="privacy-kpi-active"
        label="Active Identities"
        badge="Active"
        badgeTone="cyan"
        value={String(kpis.active)}
        valueColor={kpis.active > 0 ? "#fbbf24" : "#e2e8f0"}
        description="Awaiting processing."
      />
      <KpiCard
        testId="privacy-kpi-erased"
        label="Erased Contributors"
        badge="Erased"
        badgeTone="mint"
        value={String(kpis.erased)}
        valueColor={kpis.erased > 0 ? "#00e599" : "#e2e8f0"}
        description="Personal data erased and identity
linkage severed."
      />
      <KpiCard
        testId="privacy-kpi-attention"
        label="Requires Attention"
        badge="Action"
        badgeTone="red"
        value={String(sessionAttentionCount)}
        valueColor={sessionAttentionCount > 0 ? "#f87171" : "#e2e8f0"}
        description="KMS or processing recovery
required."
      />
    </section>
  );
}
