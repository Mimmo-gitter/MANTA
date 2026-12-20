"use client";

import { useEffect, useId, useRef, useState } from "react";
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

import {
  MonoTag,
  ReviewBadge,
  SeverityBadge,
  type BadgeTone,
} from "@/components/scope-creep/scope-badges";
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

/*
 * Palette — calm, low-contrast dark theme.
 *   surface   #14181d   (drawer)
 *   section   #181d23   (cards)
 *   inset     #111519   (code / text wells)
 *   line      #232a32   (borders)   line-soft #1e242b
 *   text      #e6e9ed / body #c3c9d0 / dim #8a939d / muted #5f6873
 *   green     #3ecf8e   red #f07178   amber #e5b567   blue #7aa2f7
 */

const SECTION = "rounded-[12px] border border-[#232a32] bg-[#181d23]";
const OUTLINE_BUTTON =
  "inline-flex h-[34px] items-center justify-center gap-[8px] rounded-[8px] border px-[13px] text-[0.78125rem] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#3ecf8e]/60 disabled:cursor-not-allowed disabled:opacity-40";
const GHOST_BUTTON =
  "border-[#232a32] bg-transparent text-[#c3c9d0] hover:border-[#2e3641] hover:bg-white/[0.03] hover:text-[#e6e9ed]";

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

function Meta({
  label,
  children,
  mono = false,
  tone,
}: {
  label: string;
  children: React.ReactNode;
  mono?: boolean;
  tone?: "muted" | "green";
}) {
  return (
    <div className="flex min-w-0 flex-col gap-[3px]">
      <dt className="text-[0.78125rem] leading-[1.0625rem] text-[#5f6873]">{label}</dt>
      <dd
        className={cn(
          "m-0 truncate leading-[1.125rem]",
          mono ? "font-mono text-[0.71875rem]" : "text-[0.78125rem]",
          tone === "muted"
            ? "text-[#8a939d]"
            : tone === "green"
              ? "text-[#3ecf8e]"
              : "text-[#e6e9ed]",
        )}
      >
        {children}
      </dd>
    </div>
  );
}

function Segments({
  segments,
  side,
}: {
  segments: DiffSegment[];
  side: "original" | "modified" | "inline";
}) {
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
        if (
          (side === "original" && !removed) ||
          (side === "modified" && removed)
        )
          return null;
        return (
          <mark
            key={index}
            data-op={segment.op}
            className={cn(
              "rounded-[3px] px-[4px] py-[1px] font-mono",
              side === "inline" ? "border-0" : "border",
              removed
                ? "border-[rgba(240,113,120,0.22)] bg-[rgba(240,113,120,0.10)] text-[#f4a3a8]"
                : "border-[rgba(62,207,142,0.22)] bg-[rgba(62,207,142,0.10)] text-[#7fe0b3]",
            )}
          >
            <span aria-hidden="true" className="font-mono opacity-50">
              {removed ? "[- " : "[+ "}
            </span>
            <span className="sr-only">{removed ? "removed: " : "added: "}</span>
            {segment.text}
            <span aria-hidden="true" className="font-mono opacity-50">
              ]
            </span>
          </mark>
        );
      })}
    </>
  );
}

type DiffMode = "split" | "unified";

function DiffViewer({ detail }: { detail: ScopeAlertDetail }) {
  const [mode, setMode] = useState<DiffMode>("split");

  const renderSegments = (
    segments: DiffSegment[],
    side: "original" | "modified" | "inline",
  ) => <Segments segments={segments} side={side} />;

  const modes = [
    { value: "split" as const, label: "Side by side" },
    { value: "unified" as const, label: "Unified" },
  ];

  return (
    <section
      aria-labelledby="scope-diff-title"
      className="flex flex-col gap-[12px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-[10px]">
        <h3
          id="scope-diff-title"
          className="text-[0.71875rem] font-medium uppercase tracking-[0.4px] text-[#5f6873]"
        >
          Acceptance Criteria Diff
        </h3>

        <div
          role="group"
          aria-label="Diff display mode"
          className="inline-flex rounded-[8px] border border-[#232a32] bg-[#111519] p-[3px]"
        >
          {modes.map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={mode === item.value}
              onClick={() => setMode(item.value)}
              className={cn(
                "rounded-[6px] px-[10px] py-[6px] text-[0.71875rem] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#3ecf8e]/60",
                mode === item.value
                  ? "bg-[#222932] text-[#e6e9ed] shadow-[0_1px_2px_rgba(0,0,0,0.25)]"
                  : "text-[#5f6873] hover:text-[#c3c9d0]",
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-[12px] text-[0.6875rem] text-[#5f6873]">
        <span className="inline-flex items-center gap-[5px]">
          <span className="size-[7px] rounded-full bg-[#3ecf8e]/80" />
          Added
        </span>
        <span className="inline-flex items-center gap-[5px]">
          <span className="size-[7px] rounded-full bg-[#f07178]/80" />
          Removed
        </span>
        <span className="inline-flex items-center gap-[5px]">
          <span className="size-[7px] rounded-full bg-[#4a525c]" />
          Unchanged
        </span>
      </div>

      {mode === "split" ? (
        <div className="grid grid-cols-1 gap-[12px] lg:grid-cols-2">
          {(["original", "modified"] as const).map((side) => {
            const data = detail[side];
            const original = side === "original";

            return (
              <article
                key={side}
                data-testid={`scope-diff-${side}`}
                className="flex min-w-0 flex-col overflow-hidden rounded-[12px] border border-[#232a32] bg-[#181d23]"
              >
                <header className="flex items-center justify-between gap-[8px] border-b border-[#1e242b] px-[14px] py-[11px]">
                  <h4 className="text-[0.75rem] font-medium text-[#c3c9d0]">
                    {original ? "Original" : "Modified"} criteria
                    {data.version !== null && (
                      <span className="text-[#5f6873]">{` · v${data.version}`}</span>
                    )}
                  </h4>
                  <span
                    className={cn(
                      "rounded-[5px] px-[8px] py-[3px] font-mono text-[0.6875rem]",
                      original
                        ? "bg-[rgba(240,113,120,0.08)] text-[#f07178]"
                        : "bg-[rgba(62,207,142,0.08)] text-[#3ecf8e]",
                    )}
                  >
                    {original ? "−" : "+"}
                    {data.changed_tokens}
                  </span>
                </header>

                <div className="max-h-[380px] min-h-[100px] overflow-auto bg-[#111519] p-[14px]">
                  <p className="whitespace-pre-wrap break-words font-mono text-[0.75rem] leading-[1.375rem] text-[#aab2bb]">
                    {data.text ? (
                      renderSegments(data.segments, side)
                    ) : (
                      <span className="text-[#4a525c]">No content</span>
                    )}
                  </p>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div
          data-testid="scope-diff-unified"
          className="max-h-[460px] overflow-auto rounded-[12px] border border-[#232a32] bg-[#111519]"
        >
          <div className="sticky top-0 z-[1] flex items-center justify-between border-b border-[#1e242b] bg-[#181d23]/95 px-[14px] py-[10px] backdrop-blur-sm">
            <span className="font-mono text-[0.71875rem] font-medium text-[#c3c9d0]">
              v{detail.original.version ?? "?"} → v{detail.modified.version}
            </span>
            <span className="text-[0.6875rem] text-[#5f6873]">
              Unified comparison
            </span>
          </div>

          <p className="whitespace-pre-wrap break-words px-[14px] py-[14px] font-mono text-[0.75rem] leading-[1.4375rem] text-[#aab2bb]">
            {detail.original.segments.length > 0
              ? renderSegments(detail.original.segments, "inline")
              : detail.original.text}
          </p>
        </div>
      )}
    </section>
  );
}

const CALLOUT: Record<
  Stage2Tone,
  {
    box: string;
    title: string;
    icon: React.ComponentType<{ className?: string }>;
  }
> = {
  info: {
    box: "border-[rgba(122,162,247,0.22)] bg-[rgba(122,162,247,0.06)]",
    title: "text-[#7aa2f7]",
    icon: Info,
  },
  warning: {
    box: "border-[rgba(229,181,103,0.24)] bg-[rgba(229,181,103,0.06)]",
    title: "text-[#e5b567]",
    icon: TriangleAlert,
  },
  danger: {
    box: "border-[rgba(240,113,120,0.24)] bg-[rgba(240,113,120,0.06)]",
    title: "text-[#f07178]",
    icon: CircleAlert,
  },
  neutral: {
    box: "border-[#232a32] bg-[#111519]",
    title: "text-[#e6e9ed]",
    icon: FileText,
  },
  progress: {
    box: "border-[rgba(122,162,247,0.18)] bg-[rgba(122,162,247,0.04)]",
    title: "text-[#7aa2f7]",
    icon: Loader2,
  },
  success: {
    box: "border-[rgba(62,207,142,0.2)] bg-[rgba(62,207,142,0.05)]",
    title: "text-[#3ecf8e]",
    icon: CircleCheck,
  },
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
    <section
      data-testid="scope-stage1"
      className={cn(SECTION, "p-[14px]")}
      aria-labelledby="stage1-title"
    >
      <div className="flex flex-wrap items-center justify-between gap-[12px] border-b border-[#1e242b] pb-[12px]">
        <h3
          id="stage1-title"
          className="text-[0.9375rem] font-semibold leading-[1.3125rem] text-[#e6e9ed]"
        >
          Stage 1 <span className="font-normal text-[#5f6873]">—</span>{" "}
          <span className="font-medium text-[#c3c9d0]">
            Deterministic Lexical Analysis
          </span>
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
                "flex min-h-[34px] items-center justify-between gap-[10px] rounded-[8px] border px-[10px] py-[5px] transition-colors",
                check.changed
                  ? "border-[rgba(229,181,103,0.28)] bg-[rgba(229,181,103,0.05)]"
                  : "border-[#1e242b] bg-[#111519]",
              )}
            >
              <dt className="text-[0.75rem] text-[#8a939d]">{check.label}</dt>
              <dd
                className={cn(
                  "m-0 text-right font-mono text-[0.6875rem]",
                  check.changed
                    ? "text-[#e5b567]"
                    : neutral || check.key === "volume"
                      ? "text-[#c3c9d0]"
                      : "text-[#3ecf8e]/90",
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
  const presentation = describeStage2(
    detail.stage2.status,
    detail.stage2.reason_code,
  );
  const reviewed = detail.review_status === "REVIEWED";
  const reviewer = detail.review.reviewer_handle ?? detail.review.reviewer_name;
  const completed = detail.stage2.status === "COMPLETED";
  const callout = CALLOUT[presentation.tone];
  const CalloutIcon =
    detail.stage2.status === "TIMED_OUT" ? Clock : callout.icon;

  return (
    <section
      data-testid="scope-stage2"
      data-status={detail.stage2.status}
      className={cn(SECTION, "p-[14px]")}
      aria-labelledby="stage2-title"
    >
      <div className="flex flex-wrap items-center justify-between gap-[12px] border-b border-[#1e242b] pb-[14px]">
        <h3
          id="stage2-title"
          className="text-[0.9375rem] font-semibold leading-[1.3125rem] text-[#e6e9ed]"
        >
          Stage 2 <span className="font-normal text-[#5f6873]">—</span>{" "}
          <span className="font-medium text-[#c3c9d0]">
            Semantic Evaluation
          </span>{" "}
          <span className="font-normal text-[#5f6873]">
            ({llmLabel(detail.stage2.ai_mode)})
          </span>
        </h3>
        <MonoTag
          tone={BADGE_TONE[presentation.tone]}
          testId="scope-stage2-badge"
        >
          {presentation.badge}
        </MonoTag>
      </div>

      {completed ? (
        <>
          <p className="mt-[14px] flex flex-wrap items-baseline gap-x-[18px] gap-y-[4px] text-[0.75rem] text-[#5f6873]">
            <span>
              Scope expansion:{" "}
              <span
                className={cn(
                  "font-mono font-medium",
                  detail.stage2.scope_expanded
                    ? "text-[#e5b567]"
                    : "text-[#3ecf8e]",
                )}
              >
                {detail.stage2.scope_expanded
                  ? "Yes (POSSIBLE_SCOPE_CHANGE)"
                  : "No (NO_SCOPE_CHANGE)"}
              </span>
            </span>
            <span>
              Severity:{" "}
              <span
                className={cn(
                  "font-mono font-medium",
                  detail.stage2.semantic_severity === "P1"
                    ? "text-[#f07178]"
                    : detail.stage2.semantic_severity === "P2"
                      ? "text-[#e5b567]"
                      : "text-[#8a939d]",
                )}
              >
                {detail.stage2.semantic_severity ?? "NONE"}
              </span>
            </span>
          </p>
          {detail.stage2.reason && (
            <p
              data-testid="scope-stage2-reason"
              className="mt-[10px] rounded-[8px] border border-[#1e242b] bg-[#111519] px-[12px] py-[10px] text-[0.75rem] leading-[1.125rem] text-[#aab2bb]"
            >
              {highlightReason(
                detail.stage2.reason,
                detail.original.segments,
                detail.modified.segments,
              ).map((part, index) =>
                part.tone === "plain" ? (
                  <span key={index}>{part.text}</span>
                ) : (
                  <span
                    key={index}
                    className={cn(
                      "font-mono",
                      part.tone === "removed"
                        ? "text-[#f07178]"
                        : "text-[#3ecf8e]",
                    )}
                  >
                    {part.text}
                  </span>
                ),
              )}
            </p>
          )}
          <div className="mt-[12px] flex flex-wrap items-center justify-between gap-[8px]">
            <span className="inline-flex items-center gap-[6px] text-[0.78125rem] font-medium text-[#8a939d]">
              {reviewed ? (
                <Bot />
              ) : (
                <CircleCheck
                  className="size-[14px] text-[#3ecf8e]"
                  aria-hidden="true"
                />
              )}
              Automated {llmLabel(detail.stage2.ai_mode)} assessment
              {reviewed ? (
                <span className="text-[#5f6873]"> (preserved)</span>
              ) : (
                ""
              )}
            </span>
            {reviewed ? (
              <span className="inline-flex items-center gap-[6px] font-mono text-[0.71875rem] text-[#3ecf8e]">
                <ShieldCheck className="size-[13px]" aria-hidden="true" />
                Human decision: REVIEWED by {reviewer ?? "reviewer"}
              </span>
            ) : (
              <span className="font-mono text-[0.71875rem] text-[#5f6873]">
                {detail.review_status === "PENDING_REVIEW"
                  ? "Awaiting human review"
                  : "No human action required"}
              </span>
            )}
          </div>
        </>
      ) : (
        <>
          <div
            role="status"
            className={cn(
              "mt-[14px] flex gap-[12px] rounded-[8px] border px-[14px] py-[12px]",
              callout.box,
            )}
          >
            <CalloutIcon
              className={cn(
                "mt-[2px] size-[15px] shrink-0",
                callout.title,
                presentation.tone === "progress" && "animate-spin",
              )}
              aria-hidden="true"
            />
            <div className="flex flex-col gap-[4px]">
              <p
                className={cn(
                  "text-[0.75rem] font-semibold leading-[1.0625rem]",
                  callout.title,
                )}
              >
                {presentation.title}
              </p>
              <p className="text-[0.78125rem] leading-[1.125rem] text-[#aab2bb]">
                {presentation.body}
              </p>
            </div>
          </div>
          {detail.stage2.status === "MALFORMED_AC" && (
            <p className="mt-[12px] font-mono text-[0.71875rem] text-[#5f6873]">
              Valid source text preserved in diff above • No semantic result
              produced
            </p>
          )}
        </>
      )}
    </section>
  );
}

function Bot() {
  return (
    <svg
      viewBox="0 0 16 16"
      className="size-[14px] text-[#3ecf8e]"
      fill="none"
      aria-hidden="true"
    >
      <rect
        x="2.5"
        y="5"
        width="11"
        height="8"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M8 2.5V5M6 9h.01M10 9h.01M1 9v1.5M15 9v1.5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

function DetailsBody({
  detail,
  reviewError,
}: {
  detail: ScopeAlertDetail;
  reviewError: string | null;
}) {
  const reviewed = detail.review_status === "REVIEWED";
  const reviewer =
    detail.review.reviewer_handle ?? detail.review.reviewer_name ?? "reviewer";
  const priority = SEVERITY_PRIORITY[detail.severity];
  const bannerTone =
    detail.verdict === "POSSIBLE_SCOPE_CHANGE"
      ? "warning"
      : detail.verdict === "NO_SCOPE_CHANGE"
        ? "success"
        : "neutral";

  return (
    <div className="flex flex-col gap-[14px]">
      {reviewed && (
        <div
          data-testid="scope-review-success"
          role="status"
          className="flex flex-wrap items-start gap-[12px] rounded-[12px] border border-[rgba(62,207,142,0.22)] bg-[rgba(62,207,142,0.05)] px-[16px] py-[14px]"
        >
          <CircleCheck
            className="mt-[2px] size-[16px] shrink-0 text-[#3ecf8e]"
            aria-hidden="true"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <p className="text-[0.875rem] font-semibold text-[#e6e9ed]">
              Issue successfully marked as reviewed.
            </p>
            <p className="text-[0.78125rem] text-[#8a939d]">
              Reviewer:{" "}
              <span className="font-mono text-[#c3c9d0]">{reviewer}</span>
              <span className="text-[#4a525c]"> • </span>
              Reviewed at{" "}
              <span className="font-mono text-[#c3c9d0]">
                {formatUtcTimestamp(detail.review.reviewed_at)}
              </span>
            </p>
          </div>
          <MonoTag tone="green">Human verified</MonoTag>
        </div>
      )}

      <dl
        className={cn(
          SECTION,
          "m-0 grid grid-cols-2 gap-x-[20px] gap-y-[10px] px-[16px] py-[14px] sm:grid-cols-3",
        )}
      >
        <Meta label="Project">{detail.project_name}</Meta>
        <Meta label="Sprint" mono>
          {detail.sprint_name ?? "—"}
        </Meta>
        <Meta label="Modified" mono>
          {formatUtcTimestamp(detail.changed_at)}
        </Meta>

        <Meta label="Versions" mono>
          {detail.from_version !== null
            ? `v${detail.from_version} → v${detail.to_version}`
            : `v${detail.to_version}`}
        </Meta>
        {reviewed ? (
          <Meta label="Reviewer" mono tone="green">
            {reviewer} ({formatUtcTime(detail.review.reviewed_at)} UTC)
          </Meta>
        ) : (
          <Meta label="Hash" mono tone="muted">
            <span
              className="font-mono"
              title={detail.content_hash ?? undefined}
            >
              {shortHash(detail.content_hash)}
            </span>
          </Meta>
        )}
      </dl>

      <div
        data-testid="scope-verdict-banner"
        className={cn(
          "flex items-start gap-[12px] rounded-[12px] border px-[16px] py-[14px]",
          bannerTone === "warning" &&
            "border-[rgba(229,181,103,0.24)] bg-[rgba(229,181,103,0.05)]",
          bannerTone === "success" &&
            "border-[rgba(62,207,142,0.2)] bg-[rgba(62,207,142,0.05)]",
          bannerTone === "neutral" && "border-[#232a32] bg-[#181d23]",
        )}
      >
        {bannerTone === "warning" ? (
          <TriangleAlert
            className="mt-[2px] size-[16px] shrink-0 text-[#e5b567]"
            aria-hidden="true"
          />
        ) : bannerTone === "success" ? (
          <CircleCheck
            className="mt-[2px] size-[16px] shrink-0 text-[#3ecf8e]"
            aria-hidden="true"
          />
        ) : (
          <Info
            className="mt-[2px] size-[16px] shrink-0 text-[#5f6873]"
            aria-hidden="true"
          />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <div className="flex flex-wrap items-start justify-between gap-[12px]">
            <p
              className={cn(
                "text-[0.84375rem] font-semibold leading-[1.1875rem]",
                bannerTone === "warning"
                  ? "text-[#e5b567]"
                  : bannerTone === "success"
                    ? "text-[#3ecf8e]"
                    : "text-[#e6e9ed]",
              )}
            >
              {verdictHeadline(detail.verdict, reviewed)}
            </p>
            {detail.severity !== "NONE" && (
              <MonoTag
                tone={detail.severity === "CRITICAL" ? "red" : "yellow"}
                className="normal-case"
              >
                {detail.severity} ({priority})
              </MonoTag>
            )}
          </div>
          <p className="text-[0.75rem] leading-[1.125rem] text-[#aab2bb]">
            {detail.stage1.summary}
            <br />
            <span className="text-[#8a939d]">
              {reviewed
                ? `Human review confirmed on ${formatUtcTimestamp(detail.review.reviewed_at)}.`
                : detail.verdict === "POSSIBLE_SCOPE_CHANGE"
                  ? "Confirm whether this changes the agreed sprint scope."
                  : detail.verdict === "NO_SCOPE_CHANGE"
                    ? "Semantic verification found no scope expansion; a human review is optional."
                    : "The change happened outside an active sprint and is not treated as scope creep."}
            </span>
          </p>
        </div>
      </div>

      <DiffViewer detail={detail} />

      <Stage1Card detail={detail} />
      <Stage2Card detail={detail} />

      {reviewError && (
        <p
          role="alert"
          className="rounded-[8px] border border-[rgba(240,113,120,0.24)] bg-[rgba(240,113,120,0.06)] px-[12px] py-[10px] text-[0.8125rem] text-[#f07178]"
        >
          {reviewError}
        </p>
      )}
    </div>
  );
}

const DOT: Record<ScopeHistoryEvent["kind"], string> = {
  original: "border-[#8a939d] bg-[#14181d]",
  modified: "border-[#e5b567] bg-[#14181d]",
  stage1: "border-[#7aa2f7] bg-[#14181d]",
  stage2: "border-[#3ecf8e] bg-[#14181d]",
  review:
    "border-[#3ecf8e] bg-[#3ecf8e] shadow-[0_0_0_3px_rgba(62,207,142,0.15)]",
};

function versionTitle(title: string) {
  const match = title.match(/^(.*)\((v\d+)\)$/);
  if (!match) return title;
  return (
    <>
      {match[1]}
      <span className="text-[#5f6873]">(</span>
      <span className="font-mono text-[#7aa2f7]">{match[2]}</span>
      <span className="text-[#5f6873]">)</span>
    </>
  );
}

/** "Changed modal verb: must → may" -> highlight the verbs like the design. */
function describeEvent(description: string) {
  const labels: Record<string, string> = {
    requirement_added: "New requirement added",
    requirement_removed: "Requirement removed",
    volume_expansion: "Scope expanded",
    polarity: "Requirement condition changed",
    modal_shift: "Requirement strength changed",
    numeric: "Numeric value changed",
  };

  const label = labels[description];

  if (label) return label;

  const prefix = "Changed modal verb: ";

  if (description.startsWith(prefix)) {
    return (
      <>
        {prefix}
        <span className="font-mono text-[#e5b567]">
          {description.slice(prefix.length)}
        </span>
      </>
    );
  }

  return description.replace(/_/g, " ");
}

function HistoryBody({ history }: { history: ScopeAlertHistoryResponse }) {
  const range =
    history.from_version !== null
      ? `V${history.from_version} → V${history.to_version}`
      : `V${history.to_version}`;
  return (
    <div className="flex flex-col gap-[16px]">
      <div className="flex flex-wrap items-center justify-between gap-[8px]">
        <h3 className="text-[0.75rem] font-medium uppercase tracking-[0.4px] text-[#5f6873]">
          Chronological Events{" "}
          <span className="font-mono normal-case text-[#8a939d]">
            ({range})
          </span>
        </h3>
        <span className="font-mono text-[0.71875rem] text-[#5f6873]">
          {history.events.length} events recorded
        </span>
      </div>
      <ol
        data-testid="scope-history"
        className="relative m-0 flex list-none flex-col gap-[16px] p-0 pl-[34px]"
      >
        <span
          aria-hidden="true"
          className="absolute bottom-[8px] left-[9px] top-[8px] w-px bg-gradient-to-b from-[#2a323b] via-[#232a32] to-transparent"
        />
        {history.events.map((event, index) => (
          <li
            key={`${event.kind}-${index}`}
            data-kind={event.kind}
            className="relative"
          >
            <span
              aria-hidden="true"
              className={cn(
                "absolute -left-[31px] top-[4px] size-[12px] rounded-full border-2",
                DOT[event.kind],
              )}
            />
            <article
              className={cn(
                "flex flex-col gap-[8px] rounded-[12px] border p-[14px]",
                event.kind === "modified" &&
                  "border-[rgba(229,181,103,0.24)] bg-[#181d23]",
                event.kind === "review" &&
                  "border-[rgba(62,207,142,0.2)] bg-[rgba(62,207,142,0.04)]",
                event.kind !== "modified" &&
                  event.kind !== "review" &&
                  "border-[#232a32] bg-[#181d23]",
              )}
            >
              <header className="flex flex-wrap items-baseline justify-between gap-[8px]">
                <h4 className="text-[0.875rem] font-semibold text-[#e6e9ed]">
                  {versionTitle(event.title)}
                </h4>
                <time
                  className="font-mono text-[0.71875rem] text-[#5f6873]"
                  dateTime={event.occurred_at ?? undefined}
                >
                  {formatUtcTimestamp(event.occurred_at)}
                </time>
              </header>
              {(event.kind === "original" || event.kind === "modified") &&
                event.description && (
                  <p className="text-[0.78125rem] text-[#8a939d]">
                    {describeEvent(event.description)}
                  </p>
                )}
              {(event.kind === "stage1" ||
                event.kind === "stage2" ||
                event.kind === "review") && (
                <div className="flex flex-wrap items-center gap-[8px]">
                  {event.status && (
                    <MonoTag
                      tone={
                        event.status === "COMPLETED" ||
                        event.status === "REVIEWED"
                          ? "green"
                          : event.status === "FAILED"
                            ? "red"
                            : "yellow"
                      }
                    >
                      {event.status}
                    </MonoTag>
                  )}
                  {event.kind === "review" && event.actor && (
                    <span className="font-mono text-[0.75rem] text-[#c3c9d0]">
                      <span className="text-[#5f6873]">Reviewer: </span>
                      {event.actor}
                    </span>
                  )}
                  {event.tags.map((tag) => (
                    <span
                      key={tag}
                      className={cn(
                        "font-mono text-[0.71875rem]",
                        /^Severity: P1/.test(tag)
                          ? "text-[#f07178]"
                          : /POSSIBLE|Modal|Negation|Numerical|Removed/.test(
                                tag,
                              )
                            ? "text-[#e5b567]"
                            : "text-[#5f6873]",
                      )}
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              )}
              {(event.kind === "stage2" || event.kind === "review") &&
                event.description && (
                  <p className="text-[0.8125rem] leading-[1.125rem] text-[#aab2bb]">
                    {event.description}
                  </p>
                )}
              {event.kind === "original" && event.text !== null && (
                <p className="whitespace-pre-wrap break-words rounded-[8px] border border-[#1e242b] bg-[#111519] px-[12px] py-[9px] font-mono text-[0.75rem] leading-[1.125rem] text-[#aab2bb]">
                  {event.text || (
                    <span className="text-[#4a525c]">(empty)</span>
                  )}
                </p>
              )}
              {event.kind === "modified" && event.segments.length > 0 && (
                <p className="whitespace-pre-wrap break-words rounded-[8px] border border-[#1e242b] bg-[#111519] px-[12px] py-[9px] font-mono text-[0.75rem] leading-[1.25rem] text-[#aab2bb]">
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
    <div
      role="status"
      className="flex min-h-[240px] flex-col items-center justify-center gap-[10px] text-[0.8125rem] text-[#5f6873]"
    >
      <Loader2
        className="size-[20px] animate-spin text-[#7aa2f7]/80"
        aria-hidden="true"
      />
      Loading analysis...
    </div>
  );
}

function ErrorBody({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex min-h-[240px] flex-col items-center justify-center gap-[10px] text-center"
    >
      <CircleAlert className="size-[22px] text-[#f07178]" aria-hidden="true" />
      <p className="text-[0.875rem] font-semibold text-[#e6e9ed]">
        Unable to load this alert
      </p>
      <p className="max-w-[420px] font-mono text-[0.75rem] text-[#f07178]/80">
        {message}
      </p>
      <button
        type="button"
        onClick={onRetry}
        className={cn(OUTLINE_BUTTON, GHOST_BUTTON)}
      >
        <RefreshCw className="size-[14px]" aria-hidden="true" />
        Retry
      </button>
    </div>
  );
}

// --------------------------------------------------------------------------- drawer

export function ScopeAlertDrawer(props: ScopeAlertDrawerProps) {
  const {
    open,
    view,
    onViewChange,
    onClose,
    detail,
    isLoading,
    error,
    onRetry,
    history,
    historyLoading,
    historyError,
    onRetryHistory,
    onRequestReview,
    reviewError,
  } = props;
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
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      if (!inside) onClose();
    };
    dialog.addEventListener("click", handleBackdrop);
    return () => dialog.removeEventListener("click", handleBackdrop);
  }, [onClose, open]);

  if (!open) return null;

  const reviewed = detail?.review_status === "REVIEWED";
  const reviewer =
    detail?.review.reviewer_handle ??
    detail?.review.reviewer_name ??
    "reviewer";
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
    body = isLoading ? (
      <LoadingBody />
    ) : error ? (
      <ErrorBody message={error} onRetry={onRetry} />
    ) : detail ? (
      <DetailsBody detail={detail} reviewError={reviewError} />
    ) : null;
  }

  const jiraButton = detail?.jira_url ? (
    <a
      href={detail.jira_url}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="scope-open-jira"
      className={cn(
        OUTLINE_BUTTON,
        "border-[#232a32] bg-transparent text-[#7aa2f7] hover:border-[rgba(122,162,247,0.35)] hover:bg-[rgba(122,162,247,0.06)]",
      )}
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
      className={cn(
        OUTLINE_BUTTON,
        "border-[#232a32] bg-transparent text-[#7aa2f7]",
      )}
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
      className="fixed inset-y-0 left-auto right-0 m-0 flex h-[100dvh] max-h-none w-full max-w-[720px] flex-col overflow-hidden border-y-0 border-l border-r-0 border-solid border-[#232a32] bg-[#14181d] p-0 text-[#e6e9ed] antialiased shadow-[-24px_0_60px_rgba(0,0,0,0.35)] backdrop:bg-[rgba(6,8,11,0.6)] backdrop:backdrop-blur-[3px] focus:outline-none"
    >
      <header className="flex shrink-0 items-start justify-between gap-[16px] border-b border-[#1e242b] px-[20px] pb-[14px] pt-[16px]">
        <div className="flex min-w-0 flex-col gap-[8px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <span className="font-mono text-[0.78125rem] font-medium text-[#7aa2f7]">
              {detail?.issue_key ?? history?.issue_key ?? "…"}
            </span>
            {isHistory ? (
              <MonoTag
                tone="neutral"
                outlined
                className="border-[#2a323b] text-[#8a939d]"
              >
                Audit Timeline
              </MonoTag>
            ) : (
              detail && (
                <>
                  <SeverityBadge
                    severity={detail.severity}
                    className="rounded-[4px]"
                  />
                  <ReviewBadge
                    status={detail.review_status}
                    className={cn("rounded-[4px]", reviewed && "uppercase")}
                  />
                </>
              )
            )}
          </div>
          <h2
            id={titleId}
            className="text-[1.125rem] font-semibold leading-[1.5rem] tracking-[-0.01em] text-[#e6e9ed]"
          >
            {isHistory ? (
              <>
                <span className="font-medium text-[#8a939d]">
                  Change History —{" "}
                </span>
                {detail?.issue_title ?? history?.issue_title ?? ""}
              </>
            ) : (
              (detail?.issue_title ?? "Scope creep alert")
            )}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          data-testid="scope-drawer-close"
          className="flex size-[34px] shrink-0 items-center justify-center rounded-[8px] border border-transparent bg-transparent text-[#8a939d] transition-colors duration-150 hover:border-[#232a32] hover:bg-white/[0.04] hover:text-[#e6e9ed] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#3ecf8e]/60"
        >
          <X className="size-[16px]" aria-hidden="true" />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[18px] [scrollbar-color:#2a323b_transparent] [scrollbar-width:thin]">
        {body}
      </div>

      <footer className="flex shrink-0 flex-col gap-[10px] border-t border-[#1e242b] bg-[#14181d] px-[20px] py-[12px]">
        {isHistory ? (
          <div className="flex flex-wrap items-center justify-between gap-[10px]">
            <button
              type="button"
              onClick={() => onViewChange("details")}
              className={cn(OUTLINE_BUTTON, GHOST_BUTTON)}
              data-testid="scope-back-to-details"
            >
              <ArrowLeft className="size-[14px]" aria-hidden="true" />
              Back to Issue Details
            </button>
            <button
              type="button"
              onClick={onClose}
              className={cn(OUTLINE_BUTTON, GHOST_BUTTON)}
            >
              Close
            </button>
          </div>
        ) : (
          <>
            {reviewed && detail && (
              <p className="inline-flex items-center gap-[6px] text-[0.78125rem] text-[#8a939d]">
                <CircleCheck
                  className="size-[14px] text-[#3ecf8e]"
                  aria-hidden="true"
                />
                Reviewed by{" "}
                <span className="font-mono text-[#c3c9d0]">{reviewer}</span>
                <span className="text-[#4a525c]">•</span>{" "}
                <span className="font-mono text-[#c3c9d0]">
                  {formatUtcTimestamp(detail.review.reviewed_at)}
                </span>
              </p>
            )}
            <div
              className={cn(
                "flex flex-wrap items-center gap-[10px]",
                reviewed ? "justify-start" : "justify-between",
              )}
            >
              {!reviewed && (
                <button
                  type="button"
                  data-testid="scope-mark-reviewed"
                  onClick={() => onRequestReview("CONFIRMED")}
                  disabled={!detail || !detail.can_review}
                  className="inline-flex h-[34px] items-center gap-[8px] rounded-[8px] bg-[#3ecf8e] px-[16px] text-[0.84375rem] font-semibold text-[#0b2419] shadow-[0_1px_0_rgba(255,255,255,0.15)_inset] transition-colors duration-150 hover:bg-[#52d99c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3ecf8e]/60 focus-visible:ring-offset-2 focus-visible:ring-offset-[#14181d] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <CircleCheck className="size-[16px]" aria-hidden="true" />
                  Mark as Reviewed
                </button>
              )}
              <div className="flex flex-wrap items-center gap-[10px]">
                {jiraButton}
                <button
                  type="button"
                  data-testid="scope-view-history"
                  onClick={() => onViewChange("history")}
                  disabled={!detail}
                  className={cn(OUTLINE_BUTTON, GHOST_BUTTON)}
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
