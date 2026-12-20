"use client";

import {
  Activity,
  Boxes,
  CheckCircle2,
  ChevronRight,
  Clock,
  GitPullRequest,
  Loader2,
  Terminal,
} from "lucide-react";

import { cn } from "@/lib/utils";
import {
  formatRiskTimestamp,
  formatRiskTypeLabel,
  formatShortRiskId,
  humanizeToken,
  normalizeStatus,
} from "@/lib/risks-alerts";
import {
  buildIngestionSource,
  buildRiskTitle,
  describeRiskType,
  formatRelativeAgo,
} from "@/lib/risks-alerts-presentation";
import type { RiskAlert, RiskEventDetail } from "@/types/risks-alerts";
import {
  RiskSeverityTag,
  RiskStatusPill,
} from "@/components/risks-alerts/risk-severity-badge";

interface RiskAlertCardProps {
  alert: RiskAlert;
  isNew: boolean;
  isSelected: boolean;
  nowMs: number;
  onOpen: (alert: RiskAlert) => void;
  canAcknowledge?: boolean;
  isAcknowledging?: boolean;
  acknowledgeError?: string | null;
  onAcknowledge?: (alert: RiskAlert) => void;
  /** Live detection facts for this risk, when this session received them. */
  detail?: RiskEventDetail | null;
}

const NO_PERMISSION_HINT = "You don't have permission to acknowledge risks.";

export function RiskAlertCard({
  alert,
  isNew,
  isSelected,
  nowMs,
  onOpen,
  canAcknowledge = false,
  isAcknowledging = false,
  acknowledgeError = null,
  onAcknowledge,
  detail = null,
}: RiskAlertCardProps) {
  const ago = formatRelativeAgo(alert.created_at, nowMs);
  // Only where the backend guarantees it (pull requests come from the GitHub integration).
  const ingestionSource = buildIngestionSource(alert.subject_type);
  const acknowledged = normalizeStatus(alert.status) === "ACKNOWLEDGED";
  const acknowledgedAgo = alert.acknowledged_at
    ? formatRelativeAgo(alert.acknowledged_at, nowMs)
    : null;
  const SubjectIcon =
    alert.subject_type.trim().toLowerCase() === "pull_request"
      ? GitPullRequest
      : Activity;

  return (
    <li>
      <article
        data-testid="risk-alert-card"
        data-risk-id={alert.id}
        data-severity={alert.severity}
        data-status={normalizeStatus(alert.status)}
        aria-label={`${formatRiskTypeLabel(alert.type)}, ${alert.severity} severity, ${alert.status.toLowerCase()}`}
        onClick={() => onOpen(alert)}
        className={cn(
          "flex w-full cursor-pointer flex-wrap items-start gap-x-[12px] gap-y-[12px] rounded-[8px] border border-solid bg-[#161b26] p-[16px] text-left transition-colors hover:border-[#323a50]",
          isSelected ? "border-[rgba(0,229,153,0.5)]" : "border-[#222838]",
        )}
      >
        <div className="shrink-0 pt-[1px]">
          <RiskSeverityTag severity={alert.severity} size="lg" />
        </div>

        <div className="flex min-w-0 flex-1 basis-[260px] flex-col">
          <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[8px]">
            <h3 className="text-[1.125rem] font-medium leading-[1.75rem] tracking-[-0.02em] text-[#f1f5f9]">
              {buildRiskTitle({
                type: alert.type,
                subjectId: alert.subject_id,
                detail,
                fallback: formatRiskTypeLabel(alert.type),
              })}
            </h3>
            {alert.projectName && (
              <span
                data-testid="risk-project-tag"
                className="inline-flex max-w-[260px] items-center gap-[6px] rounded-[3px] border border-solid border-[#2a3145] bg-[#1b2130] px-[8px] py-[2px] font-mono text-[0.6875rem] leading-[1rem] text-[#e2e8f0]"
              >
                <Boxes
                  className="size-[12px] shrink-0 text-[#c3cad8]"
                  aria-hidden="true"
                />
                <span className="truncate">{alert.projectName}</span>
              </span>
            )}
            {ingestionSource && (
              <span
                data-testid="risk-source-tag"
                title={ingestionSource.note}
                className="inline-flex items-center gap-[6px] rounded-[3px] border border-solid border-[#2a3145] bg-[#1b2130] px-[8px] py-[2px] font-mono text-[0.6875rem] leading-[1rem] text-[#e2e8f0]"
              >
                <Terminal
                  className="size-[12px] shrink-0 text-[#c3cad8]"
                  aria-hidden="true"
                />
                {ingestionSource.label.replace(/ Webhook$/, "")}
              </span>
            )}
            {isNew && (
              <span
                data-testid="risk-new-badge"
                className="rounded-[3px] bg-[rgba(0,229,153,0.15)] px-[6px] py-[1px] font-mono text-[0.6875rem] font-bold uppercase tracking-[0.6px] text-[#00e599]"
              >
                New
              </span>
            )}
          </div>

          <p className="mt-[6px] max-w-[700px] text-[0.75rem] leading-[1.25rem] text-[#aab2c3]">
            {describeRiskType(alert.type, alert.subject_type, alert.subject_id)}
          </p>

          <div className="mt-[10px] flex flex-wrap items-center gap-x-[16px] gap-y-[6px] font-mono text-[0.6875rem] leading-[1rem] text-[#8b95a5]">
            <span className="inline-flex items-center gap-[6px]">
              <Clock className="size-[13px]" aria-hidden="true" />
              <time
                dateTime={alert.created_at}
                title={formatRiskTimestamp(alert.created_at)}
              >
                Detected {ago ?? formatRiskTimestamp(alert.created_at)}
              </time>
            </span>
            <RiskStatusPill status={alert.status} severity={alert.severity} />
            <span
              data-testid="risk-card-context"
              className="inline-flex min-w-0 max-w-full items-center gap-[6px]"
              title={`${humanizeToken(alert.subject_type)} ${alert.subject_id}`}
            >
              <SubjectIcon
                className="size-[13px] shrink-0"
                aria-hidden="true"
              />
              <span className="truncate">
                {formatShortRiskId(alert.id)} ·{" "}
                {humanizeToken(alert.subject_type)}
              </span>
            </span>
          </div>
        </div>

        <div className="flex w-full shrink-0 flex-col items-stretch gap-[16px] md:w-[132px]">
          {acknowledged ? (
            <div className="flex flex-col items-stretch gap-[6px]">
              <span
                data-testid="risk-card-acknowledged"
                className="inline-flex h-[36px] items-center justify-center gap-[8px] rounded-[4px] border border-solid border-[rgba(0,229,153,0.35)] bg-[rgba(0,229,153,0.08)] px-[12px] text-[0.84375rem] font-medium text-[#00e599]"
              >
                <CheckCircle2 className="size-[16px]" aria-hidden="true" />
                Acknowledged
              </span>
              <span className="text-center font-mono text-[0.6875rem] uppercase tracking-[0.6px] text-[#8b95a5]">
                Risk not resolved
              </span>
              {(alert.acknowledged_by_name || acknowledgedAgo) && (
                <span
                  data-testid="risk-card-acknowledged-by"
                  className="break-words text-center font-mono text-[0.6875rem] leading-[0.875rem] text-[#8b95a5]"
                  title={
                    alert.acknowledged_at
                      ? formatRiskTimestamp(alert.acknowledged_at)
                      : undefined
                  }
                >
                  {alert.acknowledged_by_name
                    ? `by ${alert.acknowledged_by_name}`
                    : "Acknowledged"}
                  {acknowledgedAgo ? ` · ${acknowledgedAgo}` : ""}
                </span>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-stretch gap-[6px]">
              <button
                type="button"
                disabled={!canAcknowledge || isAcknowledging}
                aria-disabled={!canAcknowledge || isAcknowledging}
                aria-busy={isAcknowledging}
                title={canAcknowledge ? undefined : NO_PERMISSION_HINT}
                data-testid="risk-card-acknowledge"
                onClick={(event) => {
                  event.stopPropagation();
                  if (canAcknowledge && !isAcknowledging)
                    onAcknowledge?.(alert);
                }}
                className="inline-flex h-[36px] w-full items-center justify-center gap-[8px] rounded-[4px] bg-[#0a0e18] px-[12px] text-[0.8125rem] font-medium text-[#6dffba] transition-colors hover:bg-[#10151f] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#6dffba] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isAcknowledging ? (
                  <Loader2
                    className="size-[16px] shrink-0 animate-spin text-[#6dffba]"
                    aria-hidden="true"
                  />
                ) : (
                  <CheckCircle2
                    className="size-[16px] shrink-0 text-[#6dffba]"
                    aria-hidden="true"
                  />
                )}
                {isAcknowledging ? "Acknowledging…" : "Acknowledge"}
              </button>
              {acknowledgeError && (
                <span
                  role="alert"
                  data-testid="risk-card-acknowledge-error"
                  className="text-center text-[0.6875rem] leading-[0.875rem] text-[#fda4af]"
                >
                  {acknowledgeError}
                </span>
              )}
            </div>
          )}

          <button
            type="button"
            data-testid="risk-card-view-details"
            onClick={(event) => {
              event.stopPropagation();
              onOpen(alert);
            }}
            className="group inline-flex items-center justify-center gap-[2px] text-[0.8125rem] font-medium text-[#43dde6] hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#43dde6]"
          >
            View Details
            <ChevronRight
              className="size-[14px] shrink-0 transition-transform group-hover:translate-x-[2px]"
              aria-hidden="true"
            />
          </button>
        </div>
      </article>
    </li>
  );
}
