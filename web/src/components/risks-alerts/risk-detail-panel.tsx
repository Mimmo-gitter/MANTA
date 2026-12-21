"use client";

import Link from "next/link";
import { useEffect, useId, useRef } from "react";
import {
  Activity,
  BadgeCheck,
  CodeXml,
  ExternalLink,
  GitPullRequest,
  Loader2,
  Settings2,
  Webhook,
  X,
} from "lucide-react";

import { cn } from "@/lib/utils";
import {
  formatRiskTimestamp,
  formatRiskTypeLabel,
  formatShortRiskId,
  formatStatusLabel,
  humanizeToken,
  normalizeStatus,
} from "@/lib/risks-alerts";
import {
  buildGithubAction,
  buildIngestionSource,
  buildRiskExplanationRich,
  buildRiskMetrics,
  buildRiskTitle,
  buildTimelineEvents,
  findRiskRepository,
  formatElapsedSince,
  formatHoursCompact,
  formatTimelineTimestamp,
  type RichSegment,
  type TimelineTone,
} from "@/lib/risks-alerts-presentation";
import type { ProjectItem } from "@/types/project";
import type { RiskAlert, RiskEventDetail } from "@/types/risks-alerts";
import {
  RiskSeverityTag,
  getSeverityTheme,
} from "@/components/risks-alerts/risk-severity-badge";

interface RiskDetailPanelProps {
  alert: RiskAlert | null;
  /** The alert's project (name, linked repositories, stale threshold). */
  project?: ProjectItem | null;
  /** Live `risk.detected` payload details, only for risks seen this session. */
  detail?: RiskEventDetail | null;
  /** True only while the real WebSocket is connected and not resynchronizing. */
  isLive?: boolean;
  open: boolean;
  nowMs: number;
  onClose: () => void;
  /** Settings route for the alert's project, or null when not permitted. */
  settingsHref: string | null;
  /** Whether the user may acknowledge (same permission the backend enforces). */
  canAcknowledge?: boolean;
  isAcknowledging?: boolean;
  acknowledgeError?: string | null;
  onAcknowledge?: (alert: RiskAlert) => void;
}

const NO_PERMISSION_HINT = "You don't have permission to acknowledge risks.";

const TIMELINE_DOT: Record<TimelineTone, { ring: string; inner: string }> = {
  neutral: {
    ring: "border-[#2a3145] bg-[#1d2332]",
    inner: "bg-[#6b7280]",
  },
  alert: {
    ring: "border-[rgba(239,68,68,0.5)] bg-[rgba(127,29,29,0.45)]",
    inner: "bg-[#ef4444]",
  },
  info: {
    ring: "border-[rgba(34,211,238,0.4)] bg-[rgba(14,116,144,0.25)]",
    inner: "bg-[#22d3ee]",
  },
};

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="font-mono text-[0.6875rem] font-medium uppercase leading-[1rem] tracking-[1.3px] text-[#8b95a5]">
      {children}
    </h3>
  );
}

/** Artifact row: a real link only when a verified URL exists. */
function ArtifactShell({
  url,
  children,
}: {
  url: string | null;
  children: React.ReactNode;
}) {
  const className =
    "flex items-center gap-[12px] rounded-[8px] bg-[#171c28] p-[12px]";
  return url ? (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="risk-drawer-artifact-link"
      className={cn(
        className,
        "transition-colors hover:bg-[#1b2130] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
      )}
    >
      {children}
    </a>
  ) : (
    <div className={className}>{children}</div>
  );
}

function RichText({ line }: { line: RichSegment[] }) {
  return (
    <>
      {line.map((segment, index) => {
        if (segment.tone === "ref") {
          return (
            <span
              key={index}
              className="rounded-[3px] bg-[rgba(34,211,238,0.1)] px-[4px] font-mono text-[0.75rem] text-[#22d3ee]"
            >
              {segment.text}
            </span>
          );
        }
        if (segment.tone === "value") {
          return (
            <span
              key={index}
              className="font-mono text-[0.78125rem] font-semibold text-[#fdba74]"
            >
              {segment.text}
            </span>
          );
        }
        return <span key={index}>{segment.text}</span>;
      })}
    </>
  );
}

function MetaRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-[10px]">
      <dt className="font-mono text-[0.6875rem] uppercase tracking-[0.8px] text-[#8b95a5]">
        {label}
      </dt>
      <dd className="m-0 break-all font-mono text-[0.71875rem] leading-[1rem] text-[#c3cad8]">
        {children}
      </dd>
    </div>
  );
}

export function RiskDetailPanel({
  alert,
  project = null,
  detail = null,
  isLive = false,
  open,
  nowMs,
  onClose,
  settingsHref,
  canAcknowledge = false,
  isAcknowledging = false,
  acknowledgeError = null,
  onAcknowledge,
}: RiskDetailPanelProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && alert && !dialog.open) {
      dialog.showModal();
    } else if ((!open || !alert) && dialog.open) {
      dialog.close();
    }
  }, [open, alert]);

  // Light-dismiss fallback for browsers without native `closedby` support.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;

    const handleBackdropClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) onClose();
    };

    dialog.addEventListener("click", handleBackdropClick);
    return () => dialog.removeEventListener("click", handleBackdropClick);
  }, [onClose, open, alert]);

  if (!open || !alert) return null;

  const theme = getSeverityTheme(alert.severity);
  const elapsed = formatElapsedSince(alert.created_at, nowMs);
  const acknowledged = normalizeStatus(alert.status) === "ACKNOWLEDGED";
  const staleThresholdHours = project?.pr_stale_threshold_hours ?? null;
  const typeLabel = formatRiskTypeLabel(alert.type);

  const title = buildRiskTitle({
    type: alert.type,
    subjectId: alert.subject_id,
    detail,
    fallback: typeLabel,
  });
  const explanation = buildRiskExplanationRich({
    type: alert.type,
    subjectType: alert.subject_type,
    subjectId: alert.subject_id,
    detail,
    staleThresholdHours,
    createdAt: alert.created_at,
    nowMs,
  });
  // "Since detection" is already shown in the timeline header.
  const metrics = buildRiskMetrics({
    type: alert.type,
    subjectType: alert.subject_type,
    subjectId: alert.subject_id,
    detail,
    staleThresholdHours,
    createdAt: alert.created_at,
    nowMs,
  }).filter((metric) => metric.key !== "elapsed");
  const events = buildTimelineEvents({
    type: alert.type,
    detail,
    createdAt: alert.created_at,
    acknowledgedAt: alert.acknowledged_at ?? null,
    acknowledgedByName: alert.acknowledged_by_name ?? null,
  });
  const ingestion = buildIngestionSource(alert.subject_type);

  // The repository is known when the live payload names it, or when the
  // project has exactly one linked repository (all are GitHub repositories).
  const repositories = project?.repositories ?? [];
  const riskRepository =
    findRiskRepository(detail, repositories) ??
    (repositories.length === 1 ? repositories[0] : null);
  const repositoryLine = riskRepository
    ? `github.com/${riskRepository.full_name}`
    : repositories.length > 1
      ? `${repositories.length} linked repositories`
      : null;
  // Exact PR page when verified (live payload), else the repository's PR list.
  const githubAction = buildGithubAction(
    alert.type,
    alert.subject_type,
    detail,
    repositories,
  );

  // Human-readable PR reference: number and title come only from the live
  // payload; the internal id is never used as a title (see Metadata).
  const stalePr = detail?.kind === "stale_pr" ? detail : null;
  const isPullRequestSubject =
    alert.subject_type.trim().toLowerCase() === "pull_request";
  const artifactTitle = isPullRequestSubject
    ? [
        stalePr && stalePr.prNumber !== null
          ? `PR #${stalePr.prNumber}`
          : "Pull request",
        stalePr?.prTitle ? `(${stalePr.prTitle})` : null,
      ]
        .filter(Boolean)
        .join(" ")
    : null;
  const artifactSubtitle = [
    riskRepository?.full_name ?? null,
    stalePr && stalePr.idleHours !== null
      ? `idle ${formatHoursCompact(stalePr.idleHours)} at detection`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const hasLiveEvents = events.length > 1;

  return (
    <dialog
      ref={dialogRef}
      closedby="any"
      aria-labelledby={titleId}
      data-testid="risk-detail-drawer"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (open) onClose();
      }}
      className="fixed inset-y-0 right-0 left-auto m-0 flex h-[100dvh] max-h-none w-full max-w-[540px] flex-col overflow-hidden border-y-0 border-r-0 border-l border-[#262d3d] border-solid bg-[#131722] p-0 text-[#f8fafc] shadow-[-12px_0px_36px_0px_rgba(3,5,10,0.65)] backdrop:bg-[rgba(6,9,17,0.72)] backdrop:backdrop-blur-[3px] focus:outline-none"
    >
      {/* Header */}
      <div className="flex shrink-0 flex-col gap-[12px] px-[24px] pb-[24px] pt-[24px]">
        <div className="flex items-center justify-between gap-[12px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <span
              data-testid="risk-drawer-short-id"
              title={alert.id}
              className="inline-flex h-[22px] items-center rounded-[3px] bg-[rgba(0,229,153,0.1)] px-[10px] font-mono text-[0.6875rem] font-medium uppercase tracking-[0.8px] text-[#00e599]"
            >
              {formatShortRiskId(alert.id)}
              {isLive && (
                <span data-testid="risk-drawer-live" className="ml-[6px]">
                  {"// LIVE"}
                </span>
              )}
            </span>
            <span data-testid="risk-drawer-severity" className="inline-flex">
              <RiskSeverityTag severity={alert.severity} withDot size="lg" />
            </span>
          </div>

          <div className="flex items-center gap-[10px]">
            <span className="font-mono text-[0.6875rem] uppercase tracking-[0.6px] text-[#64748b]">
              Esc
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close risk details"
              data-testid="risk-drawer-close"
              className="flex size-[32px] shrink-0 items-center justify-center rounded-[6px] bg-[#1b2130] text-[#cbd5e1] transition-colors hover:text-[#f8fafc] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
            >
              <X className="size-[16px]" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-[10px] gap-y-[6px]">
          <span
            data-testid="risk-drawer-type-chip"
            className={cn(
              "inline-flex h-[20px] items-center rounded-[3px] border border-solid px-[8px] font-mono text-[0.6875rem] font-medium uppercase tracking-[0.8px]",
              theme.chip,
            )}
          >
            {typeLabel}
          </span>
          <span className="font-mono text-[0.6875rem] uppercase tracking-[0.6px] text-[#8b95a5]">
            {humanizeToken(alert.subject_type)}
          </span>
        </div>

        <h2
          id={titleId}
          className="text-[1.25rem] font-medium leading-[1.625rem] tracking-[-0.02em] text-[#f1f5f9]"
        >
          {title}
        </h2>

        <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2">
          <div
            data-testid="risk-drawer-project"
            className="flex min-w-0 flex-col gap-[3px] rounded-[6px] bg-[#171c28] px-[12px] py-[10px]"
          >
            <span className="font-mono text-[0.6875rem] uppercase leading-[1rem] tracking-[0.8px] text-[#8b95a5]">
              Project
            </span>
            <span className="break-words text-[0.78125rem] font-medium leading-[1.0625rem] text-[#f1f5f9]">
              {alert.projectName ?? "Unknown project"}
            </span>
            {repositoryLine && (
              <span
                data-testid="risk-drawer-repository"
                className="break-all font-mono text-[0.71875rem] leading-[1.0625rem] text-[#c3cad8]"
              >
                {repositoryLine}
              </span>
            )}
          </div>

          {ingestion ? (
            <div
              data-testid="risk-drawer-ingestion"
              className="flex min-w-0 flex-col gap-[3px] rounded-[6px] bg-[#171c28] px-[12px] py-[10px]"
            >
              <span className="font-mono text-[0.6875rem] uppercase leading-[1rem] tracking-[0.8px] text-[#8b95a5]">
                Ingestion source
              </span>
              <span className="inline-flex items-center gap-[7px] text-[0.78125rem] font-medium leading-[1.0625rem] text-[#f1f5f9]">
                <Webhook
                  className="size-[14px] shrink-0 text-[#22d3ee]"
                  aria-hidden="true"
                />
                {ingestion.label}
              </span>
              <span className="font-mono text-[0.71875rem] leading-[1.0625rem] text-[#c3cad8]">
                {ingestion.note}
              </span>
            </div>
          ) : (
            <div
              data-testid="risk-drawer-detector"
              className="flex min-w-0 flex-col gap-[3px] rounded-[6px] bg-[#171c28] px-[12px] py-[10px]"
            >
              <span className="font-mono text-[0.6875rem] uppercase leading-[1rem] tracking-[0.8px] text-[#8b95a5]">
                Detector
              </span>
              <span className="inline-flex items-center gap-[7px] text-[0.78125rem] font-medium leading-[1.0625rem] text-[#f1f5f9]">
                <Activity
                  className="size-[13px] shrink-0 text-[#22d3ee]"
                  aria-hidden="true"
                />
                {typeLabel}
              </span>
              <span className="font-mono text-[0.71875rem] leading-[1.0625rem] text-[#c3cad8]">
                {humanizeToken(alert.subject_type)}
              </span>
            </div>
          )}
        </div>
      </div>

      <div className="h-px w-full shrink-0 bg-[#1e2636]" />

      {/* Body */}
      <div className="flex min-h-0 flex-1 flex-col gap-[24px] overflow-y-auto px-[24px] py-[22px]">
        <section
          aria-label="Detection timeline"
          data-testid="risk-drawer-timeline"
          className="flex flex-col gap-[12px]"
        >
          <div className="flex items-center justify-between gap-[12px]">
            <SectionTitle>Detection timeline</SectionTitle>
            {elapsed && (
              <span
                data-testid="risk-drawer-elapsed"
                className={cn("font-mono text-[0.6875rem] font-bold", theme.text)}
              >
                {elapsed}
              </span>
            )}
          </div>
          <ol className="m-0 list-none rounded-[8px] bg-[#171c28] p-[12px]">
            {events.map((event, index) => {
              const dot = TIMELINE_DOT[event.tone];
              const last = index === events.length - 1;
              const alertTone = event.tone === "alert";
              return (
                <li
                  key={event.key}
                  data-testid="risk-drawer-timeline-event"
                  data-event={event.key}
                  className={cn(
                    "relative flex items-start gap-[12px]",
                    !last && "pb-[16px]",
                  )}
                >
                  {!last && (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-[-2px] left-[10px] top-[26px] w-px bg-[#2a3145]"
                    />
                  )}
                  <span
                    aria-hidden="true"
                    className={cn(
                      "relative mt-[2px] flex size-[22px] shrink-0 items-center justify-center rounded-full border border-solid",
                      dot.ring,
                    )}
                  >
                    <span
                      className={cn("size-[8px] rounded-full", dot.inner)}
                    />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-[12px]">
                      <span
                        className={cn(
                          "text-[0.78125rem] font-medium leading-[1.125rem]",
                          alertTone ? "text-[#fda4af]" : "text-[#f1f5f9]",
                        )}
                      >
                        {event.title}
                      </span>
                      <time
                        dateTime={event.at}
                        title={formatRiskTimestamp(event.at)}
                        className={cn(
                          "font-mono text-[0.6875rem]",
                          alertTone ? "text-[#fda4af]" : "text-[#8b95a5]",
                        )}
                      >
                        {formatTimelineTimestamp(event.at, nowMs) ??
                          formatRiskTimestamp(event.at)}
                      </time>
                    </div>
                    <p className="font-mono text-[0.6875rem] leading-[0.9375rem] text-[#aab2c3]">
                      {event.description}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>

        <section
          aria-label="Detailed risk explanation"
          data-testid="risk-drawer-explanation"
          className="flex flex-col gap-[12px]"
        >
          <SectionTitle>Detailed risk explanation</SectionTitle>
          <div className="flex flex-col gap-[14px] rounded-[8px] bg-[#171c28] p-[12px]">
            <div className="flex flex-col gap-[6px]">
              {explanation.map((line, index) => (
                <p
                  key={index}
                  className={cn(
                    "text-[0.8125rem] leading-[1.3125rem]",
                    index === 0 ? "text-[#dbe2ee]" : "text-[#aab2c3]",
                  )}
                >
                  <RichText line={line} />
                </p>
              ))}
            </div>

            {metrics.length > 0 && (
              <div
                data-testid="risk-drawer-metrics"
                className="grid grid-cols-1 gap-[8px] sm:grid-cols-2"
              >
                {metrics.map((metric) => (
                  <div
                    key={metric.key}
                    data-testid={`risk-drawer-metric-${metric.key}`}
                    className="flex flex-col gap-[6px] rounded-[6px] bg-[#1b2130] px-[12px] py-[10px]"
                  >
                    <span className="font-mono text-[0.6875rem] leading-[0.875rem] text-[#8b95a5]">
                      {metric.label}
                    </span>
                    <span className="font-mono text-[1.25rem] font-semibold leading-[1.5rem] text-[#fdba74]">
                      {metric.value}
                    </span>
                    {metric.hint && (
                      <span className="font-mono text-[0.6875rem] leading-[0.875rem] text-[#8b95a5]">
                        {metric.hint}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Assigned reviewers, SLA stalled cap and complexity score: the
                backend exposes none of them (reviews are pseudonymised and no
                endpoint returns them), so they are not rendered. */}
          </div>
        </section>

        {artifactTitle && (
          <section
            aria-label="Related artifacts"
            data-testid="risk-drawer-artifacts"
            className="flex flex-col gap-[12px]"
          >
            <SectionTitle>Related artifacts</SectionTitle>
            <ArtifactShell url={githubAction?.url ?? null}>
              <span className="flex size-[32px] shrink-0 items-center justify-center rounded-[4px] bg-[#0e121b] text-[#00e599]">
                <GitPullRequest className="size-[16px]" aria-hidden="true" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-[1px]">
                <span
                  data-testid="risk-drawer-pull-request"
                  className="truncate text-[0.78125rem] font-medium leading-[1.125rem] text-[#f1f5f9]"
                >
                  {artifactTitle}
                </span>
                {artifactSubtitle && (
                  <span className="truncate font-mono text-[0.6875rem] leading-[0.9375rem] text-[#8b95a5]">
                    {artifactSubtitle}
                  </span>
                )}
              </span>
              {githubAction && (
                <ExternalLink
                  data-testid="risk-drawer-artifact-external"
                  className="size-[16px] shrink-0 text-[#8b95a5]"
                  aria-hidden="true"
                />
              )}
            </ArtifactShell>
          </section>
        )}

        <div
          data-testid="risk-drawer-lifecycle"
          className="mt-auto flex flex-wrap items-center justify-between gap-[10px] rounded-[8px] bg-[#171c28] px-[12px] py-[11px]"
        >
          <span className="inline-flex items-center gap-[10px] font-mono text-[0.6875rem] uppercase tracking-[0.8px] text-[#8b95a5]">
            Lifecycle state:
            <span
              data-testid="risk-drawer-lifecycle-chip"
              data-status={normalizeStatus(alert.status)}
              className={cn(
                "inline-flex h-[18px] items-center rounded-[3px] px-[8px] text-[0.6875rem] font-medium tracking-[0.6px]",
                acknowledged
                  ? "bg-[rgba(0,229,153,0.12)] text-[#00e599]"
                  : "bg-[rgba(239,68,68,0.14)] text-[#fda4af]",
              )}
            >
              {formatStatusLabel(alert.status)}
            </span>
          </span>
          <span className="inline-flex items-center gap-[8px] font-mono text-[0.71875rem] text-[#c3cad8]">
            <span
              aria-hidden="true"
              className={cn(
                "size-[7px] rounded-full",
                acknowledged ? "bg-[#00e599]" : "bg-[#fb7185]",
              )}
            />
            {acknowledged ? "Not resolved" : "Awaiting acknowledgement"}
          </span>
        </div>
      </div>

      {/* Footer */}
      <div className="flex shrink-0 flex-col gap-[12px] border-t border-[#1e2636] px-[16px] pb-[14px] pt-[16px]">
        {acknowledgeError && (
          <p
            role="alert"
            data-testid="risk-drawer-ack-error"
            className="rounded-[4px] border border-solid border-[rgba(255,107,122,0.4)] bg-[rgba(127,29,29,0.25)] px-[12px] py-[8px] text-[0.75rem] leading-[1.0625rem] text-[#fda4af]"
          >
            {acknowledgeError}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-[12px]">
          {acknowledged ? (
            <span
              data-testid="risk-drawer-acknowledged"
              className="inline-flex h-[42px] min-w-[140px] flex-1 items-center justify-center gap-[10px] rounded-[4px] border border-solid border-[rgba(0,229,153,0.35)] bg-[rgba(0,229,153,0.08)] px-[12px] text-[0.9375rem] font-medium text-[#00e599]"
            >
              <BadgeCheck className="size-[18px] shrink-0" aria-hidden="true" />
              Acknowledged
            </span>
          ) : (
            <button
              type="button"
              disabled={!canAcknowledge || isAcknowledging}
              aria-disabled={!canAcknowledge || isAcknowledging}
              aria-busy={isAcknowledging}
              title={canAcknowledge ? undefined : NO_PERMISSION_HINT}
              data-testid="risk-drawer-acknowledge"
              onClick={() => {
                if (canAcknowledge && !isAcknowledging) onAcknowledge?.(alert);
              }}
              className="inline-flex h-[42px] min-w-[160px] flex-1 items-center justify-center gap-[10px] rounded-[4px] bg-[#00e599] px-[12px] text-[0.9375rem] font-medium text-[#04281d] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f131d] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isAcknowledging ? (
                <Loader2
                  className="size-[18px] shrink-0 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <BadgeCheck className="size-[18px] shrink-0" aria-hidden="true" />
              )}
              {isAcknowledging ? "Acknowledging…" : "Acknowledge Risk"}
            </button>
          )}
          {githubAction && (
            <a
              href={githubAction.url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="risk-drawer-open-github"
              data-target={githubAction.kind}
              title={
                githubAction.kind === "pull_request"
                  ? "Open this pull request on GitHub"
                  : "Open the repository's pull requests on GitHub"
              }
              className="inline-flex h-[42px] max-w-full shrink-0 items-center justify-center gap-[8px] whitespace-nowrap rounded-[4px] border border-solid border-[#2a3145] bg-[#1b2130] px-[16px] text-[0.84375rem] font-medium text-[#22d3ee] transition-colors hover:bg-[#222a3c] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
            >
              <CodeXml className="size-[16px] shrink-0" aria-hidden="true" />
              Open in GitHub
            </a>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-[12px] gap-y-[4px] px-[2px] font-mono text-[0.6875rem] text-[#8b95a5]">
          {acknowledged ? (
            <span data-testid="risk-drawer-ack-identity">
              {alert.acknowledged_by_name
                ? `Acknowledged by ${alert.acknowledged_by_name}`
                : alert.acknowledged_by
                  ? "Acknowledged by a workspace user"
                  : "Acknowledged"}
              {alert.acknowledged_at && (
                <>
                  {" · "}
                  <time
                    dateTime={alert.acknowledged_at}
                    title={formatRiskTimestamp(alert.acknowledged_at)}
                  >
                    {formatTimelineTimestamp(alert.acknowledged_at, nowMs) ??
                      formatRiskTimestamp(alert.acknowledged_at)}
                  </time>
                </>
              )}
            </span>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}
