"use client";

import Link from "next/link";
import {
  AlertCircle,
  Lock,
  RefreshCw,
  SearchX,
  ShieldCheck,
} from "lucide-react";

import type { RiskAlert, RiskEventDetail } from "@/types/risks-alerts";
import { RiskAlertCard } from "@/components/risks-alerts/risk-alert-card";

interface RiskAlertListProps {
  alerts: RiskAlert[];
  newRiskIds: ReadonlySet<string>;
  selectedRiskId: string | null;
  nowMs: number;
  onOpen: (alert: RiskAlert) => void;
  canAcknowledge?: boolean;
  acknowledgingRiskIds?: ReadonlySet<string>;
  acknowledgeErrors?: ReadonlyMap<string, string>;
  onAcknowledge?: (alert: RiskAlert) => void;
  /** Live `risk.detected` facts (PR number, idle hours…); used for richer titles. */
  riskDetails?: ReadonlyMap<string, RiskEventDetail>;
}

export function RiskAlertList({
  alerts,
  newRiskIds,
  selectedRiskId,
  nowMs,
  onOpen,
  canAcknowledge = false,
  acknowledgingRiskIds,
  acknowledgeErrors,
  onAcknowledge,
  riskDetails,
}: RiskAlertListProps) {
  return (
    <ul
      data-testid="risk-alert-list"
      aria-label="Active risks"
      className="m-0 flex w-full list-none flex-col gap-[12px] p-0"
    >
      {alerts.map((alert) => (
        <RiskAlertCard
          key={alert.id}
          alert={alert}
          isNew={newRiskIds.has(alert.id)}
          isSelected={selectedRiskId === alert.id}
          nowMs={nowMs}
          onOpen={onOpen}
          canAcknowledge={canAcknowledge}
          isAcknowledging={acknowledgingRiskIds?.has(alert.id) ?? false}
          acknowledgeError={acknowledgeErrors?.get(alert.id) ?? null}
          onAcknowledge={onAcknowledge}
          detail={riskDetails?.get(alert.id) ?? null}
        />
      ))}
    </ul>
  );
}

export function RiskAlertListSkeleton() {
  return (
    <div
      data-testid="risks-loading"
      role="status"
      aria-label="Loading risks"
      className="flex w-full flex-col gap-[10px]"
    >
      {[0, 1, 2].map((index) => (
        <div
          key={index}
          className="flex h-[78px] animate-pulse items-center gap-[14px] rounded-[8px] border border-[#1f2433] bg-[#161b26] px-[16px]"
        >
          <span className="h-[22px] w-[64px] rounded-[3px] bg-[#1f2433]" />
          <span className="flex flex-1 flex-col gap-[8px]">
            <span className="h-[12px] w-[40%] rounded bg-[#1f2433]" />
            <span className="h-[10px] w-[60%] rounded bg-[#1b2030]" />
          </span>
          <span className="h-[18px] w-[110px] rounded-full bg-[#1f2433]" />
        </div>
      ))}
    </div>
  );
}

interface StateShellProps {
  testId: string;
  icon: React.ReactNode;
  title: string;
  body: string;
  children?: React.ReactNode;
}

function StateShell({ testId, icon, title, body, children }: StateShellProps) {
  return (
    <div
      data-testid={testId}
      className="flex w-full flex-col items-center gap-[10px] rounded-[8px] border border-dashed border-[#252b3b] bg-[#131722] px-[20px] py-[44px] text-center"
    >
      <span className="flex size-[40px] items-center justify-center rounded-full border border-[#252b3b] bg-[#0f131d]">
        {icon}
      </span>
      <h2 className="text-[0.9375rem] font-semibold text-[#e2e8f0]">{title}</h2>
      <p className="max-w-[460px] text-[0.78125rem] leading-[1.1875rem] text-[#8b95a5]">
        {body}
      </p>
      {children}
    </div>
  );
}

const ACTION =
  "mt-[6px] inline-flex h-[32px] items-center gap-[6px] rounded-[6px] border border-solid border-[#252b3b] bg-[#161b26] px-[12px] text-[0.75rem] font-medium text-[#00e599] hover:border-[#00e599]/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]";

export function RiskEmptyState({ hasProjects }: { hasProjects: boolean }) {
  if (!hasProjects) {
    return (
      <StateShell
        testId="risks-no-projects"
        icon={
          <ShieldCheck
            className="size-[18px] text-[#64748b]"
            aria-hidden="true"
          />
        }
        title="No projects to monitor"
        body="Risks are detected per project. Create or get access to a project to start monitoring."
      >
        <Link href="/projects" className={ACTION}>
          Go to Projects
        </Link>
      </StateShell>
    );
  }

  return (
    <StateShell
      testId="risks-empty"
      icon={
        <ShieldCheck
          className="size-[18px] text-[#00e599]"
          aria-hidden="true"
        />
      }
      title="No Active Engineering Risks Detected"
      body="No stale pull requests or incident spikes are currently detected. New risks will appear here live."
    />
  );
}

export function RiskNoMatchState({ onClear }: { onClear: () => void }) {
  return (
    <StateShell
      testId="risks-no-match"
      icon={
        <SearchX className="size-[18px] text-[#94a3b8]" aria-hidden="true" />
      }
      title="No risks match your filters"
      body="Try a different search term or widen the severity, project or status filters."
    >
      <button
        type="button"
        data-testid="risks-no-match-clear"
        onClick={onClear}
        className={ACTION}
      >
        Clear Filters
      </button>
    </StateShell>
  );
}

export function RiskErrorState({
  message,
  onRetry,
  isRetrying,
}: {
  message: string | null;
  onRetry: () => void;
  isRetrying: boolean;
}) {
  return (
    <StateShell
      testId="risks-error"
      icon={
        <AlertCircle
          className="size-[18px] text-[#f87171]"
          aria-hidden="true"
        />
      }
      title="Risks could not be loaded"
      body={message ?? "Risk data could not be loaded. Please try again."}
    >
      <button
        type="button"
        data-testid="risks-retry"
        onClick={onRetry}
        disabled={isRetrying}
        className={ACTION}
      >
        <RefreshCw
          className={isRetrying ? "size-[13px] animate-spin" : "size-[13px]"}
          aria-hidden="true"
        />
        Retry
      </button>
    </StateShell>
  );
}

export function RiskNoAccessState() {
  return (
    <StateShell
      testId="risks-no-access"
      icon={<Lock className="size-[18px] text-[#94a3b8]" aria-hidden="true" />}
      title="You don't have access to Risks & Alerts"
      body="Viewing risks requires the project metrics permission. Ask a workspace administrator to update your role."
    />
  );
}
