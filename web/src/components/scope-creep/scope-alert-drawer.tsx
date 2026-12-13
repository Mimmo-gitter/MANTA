"use client";

import { useEffect, useId, useRef } from "react";
import {
  ArrowLeft,
  CircleAlert,
  CircleCheck,
  Clock,
  ExternalLink,
  FileText,
  History,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
  X,
} from "lucide-react";

import { MonoTag, ReviewBadge, SeverityBadge, type BadgeTone } from "@/components/scope-creep/scope-badges";
import {
  describeStage2,
  formatUtcTime,
  formatUtcTimestamp,
  highlightReason,
  llmLabel,
  SEVERITY_PRIORITY,
  shortHash,
  verdictHeadline,
  type Stage2Tone,
} from "@/lib/scope-creep";
import { cn } from "@/lib/utils";
import type {
  DiffSegment,
  ScopeAlertDetail,
  ScopeAlertHistoryResponse,
  ScopeHistoryEvent,
} from "@/types/scope-creep";

const SECTION = "rounded-[12px] border border-[#262f3b] bg-[#171e26]";
const OUTLINE_BUTTON =
  "inline-flex h-[34px] items-center justify-center gap-[8px] rounded-[8px] border px-[13px] text-[12.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-45";

export type DrawerView = "details" | "history";
export type ScopeReviewDecision = "CONFIRMED" | "DISMISSED";

interface ScopeAlertDrawerProps {
  open: boolean;
  view: DrawerView;
  onViewChange: (view: DrawerView) => void;
  onClose: () => void;
  detail: ScopeAlertDetail | undefined;
  isLoading: boolean;
  error: string | null;
  onRetry: () => void;
  history: ScopeAlertHistoryResponse | undefined;
  historyLoading: boolean;
  historyError: string | null;
  onRetryHistory: () => void;
  onRequestReview: (decision: ScopeReviewDecision) => void;
  reviewError: string | null;
}

// --------------------------------------------------------------------------- small parts

function Meta({ label, children, mono = false, tone }: { label: string; children: React.ReactNode; mono?: boolean; tone?: "muted" | "green" }) {
  return (
    <div className="flex min-w-0 flex-col gap-[3px]">
      <dt className="text-[12.5px] leading-[17px] text-[#8b949e]">{label}</dt>
      <dd
        className={cn(
          "m-0 truncate leading-[18px]",
          mono ? "font-mono text-[11.5px]" : "text-[12.5px]",
          tone === "muted" ? "text-[#8b949e]" : tone === "green" ? "text-[#00e599]" : "text-[#e6edf3]",
        )}
      >
        {children}
      </dd>
    </div>
  );
}

function Segments({ segments, side }: { segments: DiffSegment[]; side: "original" | "modified" | "inline" }) {
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.op === "equal") {
          return (
            <span key={index} className="font-mono">
              {segment.text}
            </span>
          );
        }
        const removed = segment.op === "removed";
        if ((side === "original" && !removed) || (side === "modified" && removed)) return null;
        return (
          <mark
            key={index}
            data-op={segment.op}
            className={cn(
              "rounded-[3px] px-[4px] py-[1px] font-mono",
              side === "inline" ? "border-0" : "border",
              removed
                ? "border-[rgba(255,77,77,0.65)] bg-[rgba(255,77,77,0.12)] text-[#ff6b6b]"
                : "border-[rgba(0,229,153,0.6)] bg-[rgba(0,229,153,0.12)] text-[#00e599]",
            )}
          >
            <span aria-hidden="true" className="font-mono">
              {removed ? "[- " : "[+ "}
            </span>
            <span className="sr-only">{removed ? "removed: " : "added: "}</span>
            {segment.text}
            <span aria-hidden="true" className="font-mono">
              ]
            </span>
          </mark>
        );
      })}
    </>
  );
}

const CALLOUT: Record<Stage2Tone, { box: string; title: string; icon: React.ComponentType<{ className?: string }> }> = {
  info: { box: "border-[rgba(56,189,248,0.55)] bg-[rgba(56,189,248,0.06)]", title: "text-[#38bdf8]", icon: Info },
  warning: { box: "border-[rgba(245,158,11,0.6)] bg-[rgba(245,158,11,0.07)]", title: "text-[#fcd34d]", icon: TriangleAlert },
  danger: { box: "border-[rgba(255,77,77,0.6)] bg-[rgba(255,77,77,0.08)]", title: "text-[#ff6b6b]", icon: CircleAlert },
  neutral: { box: "border-[#2a3441] bg-[#1d2630]", title: "text-[#e6edf3]", icon: FileText },
  progress: { box: "border-[rgba(56,189,248,0.4)] bg-[rgba(56,189,248,0.05)]", title: "text-[#38bdf8]", icon: Loader2 },
  success: { box: "border-[#2a3441] bg-[#1d2630]", title: "text-[#00e599]", icon: CircleCheck },
};

const BADGE_TONE: Record<Stage2Tone, BadgeTone> = {
  success: "green",
  info: "cyan",
  warning: "yellow",
  danger: "red",
  neutral: "neutral",
  progress: "cyan",
};

function Stage1Card({ detail }: { detail: ScopeAlertDetail }) {
  return (
    <section data-testid="scope-stage1" className={cn(SECTION, "p-[16px]")} aria-labelledby="stage1-title">
      <div className="flex items-center justify-between gap-[12px] border-b border-[#262f3b] pb-[12px]">
        <h3 id="stage1-title" className="text-[15px] font-semibold leading-[21px] text-[#e6edf3]">
          Stage 1 — Deterministic Lexical Analysis
        </h3>
        <MonoTag tone="green">{detail.stage1.status}</MonoTag>
      </div>
      <dl className="mt-[12px] grid grid-cols-1 gap-[8px] sm:grid-cols-2">
        {detail.stage1.checks.map((check) => {
          const neutral = check.key === "volume" && !check.changed;
          return (
            <div
              key={check.key}
              data-testid={`scope-stage1-${check.key}`}
              data-changed={check.changed}
              className={cn(
                "flex min-h-[34px] items-center justify-between gap-[10px] rounded-[8px] border px-[10px] py-[5px]",
                check.changed ? "border-[rgba(245,158,11,0.65)]" : "border-[#2a3441]",
              )}
            >
              <dt className="text-[12px] text-[#8b949e]">{check.label}</dt>
              <dd
                className={cn(
                  "m-0 text-right font-mono text-[11px]",
                  check.changed ? "text-[#fcd34d]" : neutral || check.key === "volume" ? "text-[#e6edf3]" : "text-[#00e599]",
                )}
              >
                {check.detail}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

function Stage2Card({ detail }: { detail: ScopeAlertDetail }) {
  const presentation = describeStage2(detail.stage2.status, detail.stage2.reason_code);
  const reviewed = detail.review_status === "REVIEWED";
  const reviewer = detail.review.reviewer_handle ?? detail.review.reviewer_name;
  const completed = detail.stage2.status === "COMPLETED";
  const callout = CALLOUT[presentation.tone];
  const CalloutIcon = detail.stage2.status === "TIMED_OUT" ? Clock : callout.icon;

  return (
    <section data-testid="scope-stage2" data-status={detail.stage2.status} className={cn(SECTION, "p-[16px]")} aria-labelledby="stage2-title">
      <div className="flex items-center justify-between gap-[12px] border-b border-[#262f3b] pb-[12px]">
        <h3 id="stage2-title" className="text-[15px] font-semibold leading-[21px] text-[#e6edf3]">
          Stage 2 — Semantic Evaluation ({llmLabel(detail.stage2.ai_mode)})
        </h3>
        <MonoTag tone={BADGE_TONE[presentation.tone]} testId="scope-stage2-badge">
          {presentation.badge}
        </MonoTag>
      </div>

      {completed ? (
        <>
          <p className="mt-[14px] flex flex-wrap items-baseline gap-x-[18px] gap-y-[4px] text-[12px] text-[#8b949e]">
            <span>
              Scope expansion:{" "}
              <span className={cn("font-mono font-semibold", detail.stage2.scope_expanded ? "text-[#fcd34d]" : "text-[#00e599]")}>
                {detail.stage2.scope_expanded ? "Yes (POSSIBLE_SCOPE_CHANGE)" : "No (NO_SCOPE_CHANGE)"}
              </span>
            </span>
            <span>
              Severity:{" "}
              <span
                className={cn(
                  "font-mono font-semibold",
                  detail.stage2.semantic_severity === "P1" ? "text-[#ff4d4d]" : detail.stage2.semantic_severity === "P2" ? "text-[#fcd34d]" : "text-[#8b949e]",
                )}
              >
                {detail.stage2.semantic_severity ?? "NONE"}
              </span>
            </span>
          </p>
          {detail.stage2.reason && (
            <p data-testid="scope-stage2-reason" className="mt-[10px] rounded-[8px] border border-[#2a3441] bg-[#1d2630] px-[12px] py-[10px] text-[12px] leading-[18px] text-[#c9d1d9]">
              {highlightReason(detail.stage2.reason, detail.original.segments, detail.modified.segments).map((part, index) =>
                part.tone === "plain" ? (
                  <span key={index}>{part.text}</span>
                ) : (
                  <span key={index} className={cn("font-mono", part.tone === "removed" ? "text-[#ff4d4d]" : "text-[#00e599]")}>
                    {part.text}
                  </span>
                ),
              )}
            </p>
          )}
          <div className="mt-[12px] flex flex-wrap items-center justify-between gap-[8px]">
            <span className="inline-flex items-center gap-[6px] text-[12.5px] font-medium text-[#00e599]">
              {reviewed ? <Bot /> : <CircleCheck className="size-[14px]" aria-hidden="true" />}
              Automated {llmLabel(detail.stage2.ai_mode)} assessment{reviewed ? " (preserved)" : ""}
            </span>
            {reviewed ? (
              <span className="inline-flex items-center gap-[6px] font-mono text-[11.5px] text-[#00e599]">
                <ShieldCheck className="size-[13px]" aria-hidden="true" />
                Human decision: REVIEWED by {reviewer ?? "reviewer"}
              </span>
            ) : (
              <span className="font-mono text-[11.5px] text-[#8b949e]">
                {detail.review_status === "PENDING_REVIEW" ? "Awaiting human review" : "No human action required"}
              </span>
            )}
          </div>
        </>
      ) : (
        <>
          <div role="status" className={cn("mt-[14px] flex gap-[12px] rounded-[8px] border px-[14px] py-[12px]", callout.box)}>
            <CalloutIcon className={cn("mt-[2px] size-[15px] shrink-0", callout.title, presentation.tone === "progress" && "animate-spin")} aria-hidden="true" />
            <div className="flex flex-col gap-[4px]">
              <p className={cn("text-[12px] font-semibold leading-[17px]", callout.title)}>{presentation.title}</p>
              <p
                className={cn(
                  "text-[12.5px] leading-[18px]",
                  presentation.tone === "warning"
                    ? "text-[#fcd34d]/85"
                    : presentation.tone === "danger"
                      ? "text-[#ff6b6b]/85"
                      : "text-[#c9d1d9]",
                )}
              >
                {presentation.body}
              </p>
            </div>
          </div>
          {detail.stage2.status === "MALFORMED_AC" && (
            <p className="mt-[12px] font-mono text-[11.5px] text-[#8b949e]">Valid source text preserved in diff above • No semantic result produced</p>
          )}
        </>
      )}
    </section>
  );
}

function Bot() {
  return (
    <svg viewBox="0 0 16 16" className="size-[14px]" fill="none" aria-hidden="true">
      <rect x="2.5" y="5" width="11" height="8" rx="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 2.5V5M6 9h.01M10 9h.01M1 9v1.5M15 9v1.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

function DetailsBody({ detail, reviewError }: { detail: ScopeAlertDetail; reviewError: string | null }) {
  const reviewed = detail.review_status === "REVIEWED";
  const reviewer = detail.review.reviewer_handle ?? detail.review.reviewer_name ?? "reviewer";
  const priority = SEVERITY_PRIORITY[detail.severity];
  const bannerTone =
    detail.verdict === "POSSIBLE_SCOPE_CHANGE" ? "warning" : detail.verdict === "NO_SCOPE_CHANGE" ? "success" : "neutral";

  return (
    <div className="flex flex-col gap-[20px]">
      {reviewed && (
        <div data-testid="scope-review-success" role="status" className="flex items-start gap-[12px] rounded-[12px] border border-[rgba(0,229,153,0.55)] bg-[rgba(0,229,153,0.07)] px-[16px] py-[14px]">
          <CircleCheck className="mt-[2px] size-[16px] shrink-0 text-[#00e599]" aria-hidden="true" />
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <p className="text-[14px] font-semibold text-[#00e599]">Issue successfully marked as reviewed.</p>
            <p className="text-[12.5px] text-[#8b949e]">
              Reviewer: <span className="font-mono text-[#e6edf3]">{reviewer}</span> • Reviewed at{" "}
              <span className="font-mono text-[#e6edf3]">{formatUtcTimestamp(detail.review.reviewed_at)}</span>
            </p>
          </div>
          <MonoTag tone="green">Human verified</MonoTag>
        </div>
      )}

      <dl className={cn(SECTION, "m-0 grid grid-cols-2 gap-x-[16px] gap-y-[12px] px-[14px] py-[14px] sm:grid-cols-3")}>
        <Meta label="Project">{detail.project_name}</Meta>
        <Meta label="Sprint" mono>
          {detail.sprint_name ?? "—"}
        </Meta>
        <Meta label="Modified" mono>
          {formatUtcTimestamp(detail.changed_at)}
        </Meta>
        <Meta label="Actor" mono>
          <span className="font-mono" title={detail.actor.pseudonymous ? "Pseudonymized contributor" : undefined}>
            {detail.actor.display ?? "—"}
          </span>
        </Meta>
        <Meta label="Versions" mono>
          {detail.from_version !== null ? `v${detail.from_version} → v${detail.to_version}` : `v${detail.to_version}`}
        </Meta>
        {reviewed ? (
          <Meta label="Reviewer" mono tone="green">
            {reviewer} ({formatUtcTime(detail.review.reviewed_at)} UTC)
          </Meta>
        ) : (
          <Meta label="Hash" mono tone="muted">
            <span className="font-mono" title={detail.content_hash ?? undefined}>
              {shortHash(detail.content_hash)}
            </span>
          </Meta>
        )}
      </dl>

      <div
        data-testid="scope-verdict-banner"
        className={cn(
          "flex items-start gap-[12px] rounded-[12px] border px-[16px] py-[12px]",
          bannerTone === "warning" && "border-[rgba(245,158,11,0.55)] bg-[rgba(245,158,11,0.07)]",
          bannerTone === "success" && "border-[rgba(0,229,153,0.45)] bg-[rgba(0,229,153,0.06)]",
          bannerTone === "neutral" && "border-[#2a3441] bg-[#171e26]",
        )}
      >
        {bannerTone === "warning" ? (
          <TriangleAlert className="mt-[2px] size-[16px] shrink-0 text-[#fcd34d]" aria-hidden="true" />
        ) : bannerTone === "success" ? (
          <CircleCheck className="mt-[2px] size-[16px] shrink-0 text-[#00e599]" aria-hidden="true" />
        ) : (
          <Info className="mt-[2px] size-[16px] shrink-0 text-[#8b949e]" aria-hidden="true" />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <div className="flex items-start justify-between gap-[12px]">
            <p
              className={cn(
                "text-[13.5px] font-semibold leading-[19px]",
                bannerTone === "warning" ? "text-[#fcd34d]" : bannerTone === "success" ? "text-[#00e599]" : "text-[#e6edf3]",
              )}
            >
              {verdictHeadline(detail.verdict, reviewed)}
            </p>
            {detail.severity !== "NONE" && (
              <MonoTag tone={detail.severity === "CRITICAL" ? "red" : "yellow"} className="normal-case">
                {detail.severity} ({priority})
              </MonoTag>
            )}
          </div>
          <p className="text-[12px] leading-[18px] text-[#c9d1d9]">
            {detail.stage1.summary}
            <br />
            {reviewed
              ? `Human review confirmed on ${formatUtcTimestamp(detail.review.reviewed_at)}.`
              : detail.verdict === "POSSIBLE_SCOPE_CHANGE"
                ? "Confirm whether this changes the agreed sprint scope."
                : detail.verdict === "NO_SCOPE_CHANGE"
                  ? "Semantic verification found no scope expansion; a human review is optional."
                  : "The change happened outside an active sprint and is not treated as scope creep."}
          </p>
        </div>
      </div>

      <section aria-labelledby="scope-diff-title" className="flex flex-col gap-[12px]">
        <h3 id="scope-diff-title" className="text-[11.5px] font-medium uppercase tracking-[0.4px] text-[#8b949e]">
          Acceptance Criteria Diff
        </h3>
        <div className="grid grid-cols-1 gap-[12px] sm:grid-cols-2">
          {(["original", "modified"] as const).map((side) => {
            const data = detail[side];
            const removed = side === "original";
            return (
              <div key={side} data-testid={`scope-diff-${side}`} className={cn(SECTION, "flex flex-col gap-[12px] p-[14px]")}>
                <div className="flex items-center justify-between gap-[8px]">
                  <h4 className="text-[12.5px] text-[#c9d1d9]">
                    {removed ? "Original" : "Modified"} Acceptance Criteria{data.version !== null ? ` (v${data.version})` : ""}
                  </h4>
                  <MonoTag tone={removed ? "red" : "green"}>
                    {removed ? "-" : "+"}
                    {data.changed_tokens}
                  </MonoTag>
                </div>
                <p className="min-h-[60px] whitespace-pre-wrap break-words rounded-[8px] border border-[#262f3b] bg-[#141b23] p-[12px] font-mono text-[11px] leading-[18px] text-[#e6edf3]">
                  {data.text ? <Segments segments={data.segments} side={side} /> : <span className="text-[#6e7681]">(empty)</span>}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      <Stage1Card detail={detail} />
      <Stage2Card detail={detail} />

      {reviewError && (
        <p role="alert" className="rounded-[8px] border border-[rgba(255,77,77,0.55)] bg-[rgba(255,77,77,0.08)] px-[12px] py-[10px] text-[13px] text-[#ff6b6b]">
          {reviewError}
        </p>
      )}
    </div>
  );
}

const DOT: Record<ScopeHistoryEvent["kind"], string> = {
  original: "border-[#e6edf3] bg-[#171e26]",
  modified: "border-[#f59e0b] bg-[#171e26]",
  stage1: "border-[#38bdf8] bg-[#171e26]",
  stage2: "border-[#00e599] bg-[#171e26]",
  review: "border-[#00e599] bg-[#00e599]",
};

function versionTitle(title: string) {
  const match = title.match(/^(.*)\((v\d+)\)$/);
  if (!match) return title;
  return (
    <>
      {match[1]}(<span className="text-[#38bdf8]">{match[2]}</span>)
    </>
  );
}

/** "Changed modal verb: must → may" -> highlight the verbs like the design. */
function describeEvent(description: string) {
  const prefix = "Changed modal verb: ";
  if (!description.startsWith(prefix)) return description;
  return (
    <>
      {prefix}
      <span className="font-mono text-[#fcd34d]">{description.slice(prefix.length)}</span>
    </>
  );
}

function HistoryBody({ history }: { history: ScopeAlertHistoryResponse }) {
  const range = history.from_version !== null ? `V${history.from_version} → V${history.to_version}` : `V${history.to_version}`;
  return (
    <div className="flex flex-col gap-[16px]">
      <div className="flex items-center justify-between gap-[8px]">
        <h3 className="text-[12px] font-medium uppercase tracking-[0.4px] text-[#8b949e]">Chronological Events ({range})</h3>
        <span className="font-mono text-[11.5px] text-[#8b949e]">{history.events.length} events recorded</span>
      </div>
      <ol data-testid="scope-history" className="relative m-0 flex list-none flex-col gap-[16px] p-0 pl-[34px]">
        <span aria-hidden="true" className="absolute bottom-[8px] left-[9px] top-[8px] w-px bg-[#2a3441]" />
        {history.events.map((event, index) => (
          <li key={`${event.kind}-${index}`} data-kind={event.kind} className="relative">
            <span aria-hidden="true" className={cn("absolute -left-[31px] top-[4px] size-[12px] rounded-full border-2", DOT[event.kind])} />
            <article
              className={cn(
                "flex flex-col gap-[8px] rounded-[12px] border p-[14px]",
                event.kind === "modified" && "border-[rgba(245,158,11,0.6)] bg-[#171e26]",
                event.kind === "review" && "border-[rgba(0,229,153,0.5)] bg-[rgba(0,229,153,0.06)]",
                event.kind !== "modified" && event.kind !== "review" && "border-[#262f3b] bg-[#171e26]",
              )}
            >
              <header className="flex flex-wrap items-baseline justify-between gap-[8px]">
                <h4 className="text-[14px] font-semibold text-[#e6edf3]">{versionTitle(event.title)}</h4>
                <time className="font-mono text-[11.5px] text-[#8b949e]" dateTime={event.occurred_at ?? undefined}>
                  {formatUtcTimestamp(event.occurred_at)}
                </time>
              </header>
              {(event.kind === "original" || event.kind === "modified") && (
                <p className="text-[12.5px] text-[#8b949e]">
                  Actor: <span className="font-mono text-[#e6edf3]">{event.actor ?? "—"}</span>
                  {event.description ? <> • {describeEvent(event.description)}</> : null}
                </p>
              )}
              {(event.kind === "stage1" || event.kind === "stage2" || event.kind === "review") && (
                <div className="flex flex-wrap items-center gap-[8px]">
                  {event.status && (
                    <MonoTag tone={event.status === "COMPLETED" || event.status === "REVIEWED" ? "green" : event.status === "FAILED" ? "red" : "yellow"}>
                      {event.status}
                    </MonoTag>
                  )}
                  {event.kind === "review" && event.actor && (
                    <span className="font-mono text-[12px] text-[#e6edf3]">Reviewer: {event.actor}</span>
                  )}
                  {event.tags.map((tag) => (
                    <span key={tag} className={cn("font-mono text-[11.5px]", /^Severity: P1/.test(tag) ? "text-[#ff4d4d]" : /POSSIBLE|Modal|Negation|Numerical|Removed/.test(tag) ? "text-[#fcd34d]" : "text-[#8b949e]")}>
                      {tag}
                    </span>
                  ))}
                </div>
              )}
              {(event.kind === "stage2" || event.kind === "review") && event.description && (
                <p className="text-[13px] leading-[18px] text-[#c9d1d9]">{event.description}</p>
              )}
              {event.kind === "original" && event.text !== null && (
                <p className="whitespace-pre-wrap break-words rounded-[8px] border border-[#262f3b] bg-[#141b23] px-[12px] py-[9px] font-mono text-[12px] leading-[18px] text-[#e6edf3]">
                  {event.text || "(empty)"}
                </p>
              )}
              {event.kind === "modified" && event.segments.length > 0 && (
                <p className="whitespace-pre-wrap break-words rounded-[8px] border border-[#262f3b] bg-[#141b23] px-[12px] py-[9px] font-mono text-[12px] leading-[20px] text-[#e6edf3]">
                  <Segments segments={event.segments} side="inline" />
                </p>
              )}
            </article>
          </li>
        ))}
      </ol>
    </div>
  );
}

function LoadingBody() {
  return (
    <div role="status" className="flex min-h-[240px] flex-col items-center justify-center gap-[10px] text-[13px] text-[#8b949e]">
      <Loader2 className="size-[20px] animate-spin text-[#38bdf8]" aria-hidden="true" />
      Loading analysis...
    </div>
  );
}

function ErrorBody({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex min-h-[240px] flex-col items-center justify-center gap-[10px] text-center">
      <CircleAlert className="size-[22px] text-[#ff4d4d]" aria-hidden="true" />
      <p className="text-[14px] font-semibold text-[#e6edf3]">Unable to load this alert</p>
      <p className="max-w-[420px] font-mono text-[12px] text-[#ff6b6b]">{message}</p>
      <button type="button" onClick={onRetry} className={cn(OUTLINE_BUTTON, "border-[#323a46] text-[#c9d1d9] hover:border-[#4a5563]")}>
        <RefreshCw className="size-[14px]" aria-hidden="true" />
        Retry
      </button>
    </div>
  );
}

// --------------------------------------------------------------------------- drawer

export function ScopeAlertDrawer(props: ScopeAlertDrawerProps) {
  const { open, view, onViewChange, onClose, detail, isLoading, error, onRetry, history, historyLoading, historyError, onRetryHistory, onRequestReview, reviewError } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    const handleBackdrop = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside = event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
      if (!inside) onClose();
    };
    dialog.addEventListener("click", handleBackdrop);
    return () => dialog.removeEventListener("click", handleBackdrop);
  }, [onClose, open]);

  if (!open) return null;

  const reviewed = detail?.review_status === "REVIEWED";
  const reviewer = detail?.review.reviewer_handle ?? detail?.review.reviewer_name ?? "reviewer";
  const isHistory = view === "history";

  let body: React.ReactNode;
  if (isHistory) {
    body = historyLoading ? (
      <LoadingBody />
    ) : historyError ? (
      <ErrorBody message={historyError} onRetry={onRetryHistory} />
    ) : history ? (
      <HistoryBody history={history} />
    ) : null;
  } else {
    body = isLoading ? <LoadingBody /> : error ? <ErrorBody message={error} onRetry={onRetry} /> : detail ? <DetailsBody detail={detail} reviewError={reviewError} /> : null;
  }

  const jiraButton = detail?.jira_url ? (
    <a
      href={detail.jira_url}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="scope-open-jira"
      className={cn(OUTLINE_BUTTON, "border-[rgba(56,189,248,0.6)] bg-[rgba(56,189,248,0.06)] text-[#38bdf8] hover:bg-[rgba(56,189,248,0.12)]")}
    >
      <ExternalLink className="size-[14px]" aria-hidden="true" />
      Open in Jira
    </a>
  ) : (
    <button
      type="button"
      disabled
      data-testid="scope-open-jira"
      title="No Jira site URL is configured for this project's integration."
      className={cn(OUTLINE_BUTTON, "border-[rgba(56,189,248,0.35)] text-[#38bdf8]")}
    >
      <ExternalLink className="size-[14px]" aria-hidden="true" />
      Open in Jira
    </button>
  );

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-testid="scope-alert-drawer"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="fixed inset-y-0 left-auto right-0 m-0 flex h-[100dvh] max-h-none w-full max-w-[640px] flex-col overflow-hidden border-y-0 border-l border-r-0 border-solid border-[#262f3b] bg-[#1d2630] p-0 text-[#e6edf3] shadow-[-16px_0_40px_rgba(3,5,10,0.6)] backdrop:bg-[rgba(8,11,16,0.72)] focus:outline-none"
    >
      <header className="flex shrink-0 items-start justify-between gap-[16px] border-b border-[#262f3b] px-[24px] pb-[16px] pt-[18px]">
        <div className="flex min-w-0 flex-col gap-[8px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <span className="font-mono text-[12.5px] font-medium text-[#38bdf8]">{detail?.issue_key ?? history?.issue_key ?? "…"}</span>
            {isHistory ? (
              <MonoTag tone="neutral" outlined className="border-[#3a4450] text-[#8b949e]">
                Audit Timeline
              </MonoTag>
            ) : (
              detail && (
                <>
                  <SeverityBadge severity={detail.severity} className="rounded-[4px]" />
                  <ReviewBadge status={detail.review_status} className={cn("rounded-[4px]", reviewed && "uppercase")} />
                </>
              )
            )}
          </div>
          <h2 id={titleId} className="text-[18px] font-semibold leading-[24px] text-[#e6edf3]">
            {isHistory ? `Change History — ${detail?.issue_title ?? history?.issue_title ?? ""}` : (detail?.issue_title ?? "Scope creep alert")}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          data-testid="scope-drawer-close"
          className="flex size-[34px] shrink-0 items-center justify-center rounded-[8px] border border-[#323a46] bg-[#171e26] text-[#c9d1d9] transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
        >
          <X className="size-[16px]" aria-hidden="true" />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-[24px] py-[24px]">{body}</div>

      <footer className="flex shrink-0 flex-col gap-[10px] border-t border-[#262f3b] bg-[#171e26] px-[24px] py-[16px]">
        {isHistory ? (
          <div className="flex items-center justify-between gap-[10px]">
            <button type="button" onClick={() => onViewChange("details")} className={cn(OUTLINE_BUTTON, "border-[#323a46] text-[#c9d1d9] hover:border-[#4a5563]")} data-testid="scope-back-to-details">
              <ArrowLeft className="size-[14px]" aria-hidden="true" />
              Back to Issue Details
            </button>
            <button type="button" onClick={onClose} className={cn(OUTLINE_BUTTON, "border-[#323a46] text-[#e6edf3] hover:border-[#4a5563]")}>
              Close
            </button>
          </div>
        ) : (
          <>
            {reviewed && detail && (
              <p className="inline-flex items-center gap-[6px] text-[12.5px] text-[#00e599]">
                <CircleCheck className="size-[14px]" aria-hidden="true" />
                Reviewed by <span className="font-mono">{reviewer}</span> • <span className="font-mono">{formatUtcTimestamp(detail.review.reviewed_at)}</span>
              </p>
            )}
            <div className={cn("flex flex-wrap items-center gap-[10px]", reviewed ? "justify-start" : "justify-between")}>
              {!reviewed && (
                <button
                  type="button"
                  data-testid="scope-mark-reviewed"
                  onClick={() => onRequestReview("CONFIRMED")}
                  disabled={!detail || !detail.can_review}
                  className="inline-flex h-[34px] items-center gap-[8px] rounded-[8px] bg-[#00e599] px-[16px] text-[13.5px] font-semibold text-[#04130d] transition-colors hover:bg-[#2bf0b0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#171e26] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <CircleCheck className="size-[16px]" aria-hidden="true" />
                  Mark as Reviewed
                </button>
              )}
              {!reviewed && detail?.can_review && (
                <button
                  type="button"
                  data-testid="scope-dismiss-alert"
                  onClick={() => onRequestReview("DISMISSED")}
                  className={cn(OUTLINE_BUTTON, "border-[rgba(255,77,77,0.45)] text-[#ff8585] hover:border-[#ff4d4d] hover:text-[#ffb3b3]")}
                >
                  Dismiss Alert
                </button>
              )}
              <div className="flex flex-wrap items-center gap-[10px]">
                {jiraButton}
                <button
                  type="button"
                  data-testid="scope-view-history"
                  onClick={() => onViewChange("history")}
                  disabled={!detail}
                  className={cn(OUTLINE_BUTTON, "border-[#323a46] text-[#8b949e] hover:border-[#4a5563] hover:text-[#e6edf3]")}
                >
                  <History className="size-[14px]" aria-hidden="true" />
                  View Change History
                </button>
              </div>
            </div>
          </>
        )}
      </footer>
    </dialog>
  );
}
