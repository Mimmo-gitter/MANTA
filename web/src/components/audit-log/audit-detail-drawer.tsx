"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Check,
  Code2,
  Copy,
  GitCompareArrows,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  computeAuditPayloadDiff,
  formatAuditJsonValue,
  formatAuditUtcTimestamp,
} from "@/lib/audit-log-api";
import { cn } from "@/lib/utils";
import type { AuditDiffStatus, AuditLogEntry } from "@/types/audit-log";
import { AuditOutcomeBadge, AuditSeverityBadge } from "./audit-outcome-badge";

type InspectorTab = "diff" | "raw";

interface AuditDetailDrawerProps {
  entry: AuditLogEntry | null;
  open: boolean;
  onClose: () => void;
}

const DIFF_STATUS_STYLES: Record<
  AuditDiffStatus,
  { label: string; badgeClass: string; borderClass: string }
> = {
  added: {
    label: "ADDED",
    badgeClass: "border-[#103c32] bg-[#103c32]/80 text-[#00e599]",
    borderClass: "border-[#00e599]/30",
  },
  changed: {
    label: "CHANGED",
    badgeClass: "border-[#f4bd58]/40 bg-[#382d20] text-[#f4bd58]",
    borderClass: "border-[#f4bd58]/30",
  },
  removed: {
    label: "REMOVED",
    badgeClass: "border-[#f87171]/40 bg-[#f87171]/15 text-[#f87171]",
    borderClass: "border-[#f87171]/30",
  },
  unchanged: {
    label: "UNCHANGED",
    badgeClass: "border-[#293651] bg-[#182033] text-[#8998b0]",
    borderClass: "border-[#1e293b]",
  },
};

function renderJsonHighlighted(jsonText: string) {
  return jsonText.split("\n").map((line, idx) => {
    const keyValMatch = /^(\s*)"([^"]+)"(\s*:\s*)(.+)$/.exec(line);
    if (!keyValMatch) {
      const strOnlyMatch = /^(\s*)"([^"]*)"(,?)$/.exec(line);
      if (strOnlyMatch) {
        const [, indent, strVal, comma] = strOnlyMatch;
        return (
          <div key={idx} className="leading-[1.1875rem]">
            <span>{indent}</span>
            <span className="text-[#00e599]">&quot;{strVal}&quot;</span>
            <span className="text-[#94a3b8]">{comma}</span>
          </div>
        );
      }
      return (
        <div key={idx} className="leading-[1.1875rem] text-[#cbd5e1]">
          {line}
        </div>
      );
    }

    const [, indent, key, colon, rawVal] = keyValMatch;
    const trimmedVal = rawVal.trimEnd();
    const hasComma = trimmedVal.endsWith(",");
    const coreVal = hasComma ? trimmedVal.slice(0, -1) : trimmedVal;

    let valClass = "text-[#cbd5e1]";
    if (coreVal.startsWith('"')) {
      valClass = "text-[#00e599]";
    } else if (/^-?\d+(?:\.\d+)?$/.test(coreVal)) {
      valClass = "text-[#fde047]";
    } else if (coreVal === "true" || coreVal === "false" || coreVal === "null") {
      valClass = "text-[#38bdf8]";
    }

    return (
      <div key={idx} className="leading-[1.1875rem]">
        <span>{indent}</span>
        <span className="text-[#93c5fd]">&quot;{key}&quot;</span>
        <span className="text-[#94a3b8]">{colon}</span>
        <span className={valClass}>{coreVal}</span>
        {hasComma && <span className="text-[#94a3b8]">,</span>}
      </div>
    );
  });
}

function JsonSnapshotPanel({
  title,
  tone,
  payload,
  emptyLabel,
  testId,
}: {
  title: string;
  tone: "before" | "after";
  payload: Record<string, unknown> | null;
  emptyLabel: string;
  testId: string;
}) {
  const formatted = useMemo(
    () => (payload ? JSON.stringify(payload, null, 2) : null),
    [payload],
  );

  return (
    <section
      data-testid={testId}
      className={cn(
        "overflow-hidden rounded-lg border bg-[#0c111b]",
        tone === "before" ? "border-[#f87171]/25" : "border-[#00e599]/25",
      )}
    >
      <div className="flex items-center justify-between border-b border-[#1e293b] bg-[#151a28] px-3.5 py-2">
        <span
          className={cn(
            "font-mono text-[0.6875rem] font-bold uppercase tracking-[0.08em]",
            tone === "before" ? "text-[#f87171]" : "text-[#00e599]",
          )}
        >
          {title}
        </span>
        <span className="font-mono text-[0.6875rem] text-[#8998b0]">
          {payload ? `${Object.keys(payload).length} top-level keys` : "null"}
        </span>
      </div>

      {formatted ? (
        <pre className="max-h-[280px] overflow-auto p-3.5 font-mono text-[0.71875rem] whitespace-pre-wrap break-all">
          <code>{renderJsonHighlighted(formatted)}</code>
        </pre>
      ) : (
        <p className="px-3.5 py-4 font-mono text-[0.6875rem] text-[#8998b0]">
          {emptyLabel}
        </p>
      )}
    </section>
  );
}

/** Modal slide-over drawer displaying audit metadata, field diff, and raw JSON payloads. */
export function AuditDetailDrawer({
  entry,
  open,
  onClose,
}: AuditDetailDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const titleId = useId();
  const diffPanelId = useId();
  const rawPanelId = useId();

  const [activeTab, setActiveTab] = useState<InspectorTab>("diff");
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<"json" | "trace" | null>(
    null,
  );

  useEffect(() => {
    setActiveTab("diff");
    setShowUnchanged(false);
    setCopiedTarget(null);
  }, [entry?.id]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && entry) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, entry]);

  // Fallback for browsers without native HTMLDialogElement `closedby="any"`
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    if ("closedBy" in HTMLDialogElement.prototype) return;

    let pressedOutside = false;
    const isOutsidePanel = (event: PointerEvent): boolean => {
      const rect = panelRef.current?.getBoundingClientRect();
      if (!rect) return false;
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };

    const handlePointerDown = (event: PointerEvent) => {
      pressedOutside = isOutsidePanel(event);
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutsidePanel(event)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("pointerdown", handlePointerDown);
    dialog.addEventListener("pointerup", handlePointerUp);
    return () => {
      dialog.removeEventListener("pointerdown", handlePointerDown);
      dialog.removeEventListener("pointerup", handlePointerUp);
    };
  }, [open]);

  const diffSummary = useMemo(
    () =>
      entry
        ? computeAuditPayloadDiff(entry.payload_before, entry.payload_after)
        : null,
    [entry],
  );

  const visibleDiffRows = useMemo(() => {
    if (!diffSummary) return [];
    if (showUnchanged) return diffSummary.rows;
    return diffSummary.rows.filter((row) => row.status !== "unchanged");
  }, [diffSummary, showUnchanged]);

  const handleCopy = async (kind: "json" | "trace", value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedTarget(kind);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedTarget(null);
      }, 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  return (
    <dialog
      ref={dialogRef}
      data-testid="audit-detail-drawer"
      aria-labelledby={titleId}
      {...({ closedby: "any" } as Record<string, string>)}
      onClose={() => {
        if (open) {
          onClose();
        }
      }}
      className="fixed inset-0 !m-0 h-dvh max-h-dvh w-screen max-w-none overflow-hidden overscroll-contain border-0 bg-transparent p-0 text-[#f8fafc] outline-none backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-[#050811]/75 backdrop:backdrop-blur-[2px] open:flex open:justify-end"
    >
      {entry && diffSummary && (
        <div
          ref={panelRef}
          className="flex h-full w-full max-w-[680px] flex-col justify-between overflow-hidden border-l border-[#292e3d] bg-[#111522] shadow-2xl"
        >
          {/* Header */}
          <header className="shrink-0 border-b border-[#292e3d] bg-[#1d2230] px-6 py-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <AuditOutcomeBadge
                  outcome={entry.outcome}
                  testId="audit-drawer-outcome"
                />
                <AuditSeverityBadge severity={entry.severity} />
                <span className="rounded border border-[#293651] bg-[#182033] px-2 py-0.5 font-mono text-[0.6875rem] font-medium uppercase text-[#36d5df]">
                  {entry.component}
                </span>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close audit detail drawer"
                data-testid="audit-drawer-close-icon"
                className="flex size-7 shrink-0 items-center justify-center rounded-md border border-[#293651] bg-[#111522] text-[#929bad] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>

            <h2
              id={titleId}
              data-testid="audit-drawer-title"
              className="mt-3 truncate font-mono text-[1.125rem] font-semibold leading-[1.5rem] text-[#e2e4ef]"
            >
              {entry.operation}
            </h2>
            <p className="mt-1 font-mono text-[0.6875rem] font-medium text-[#9aa8bf]">
              {entry.actor} · {formatAuditUtcTimestamp(entry.occurred_at)}
            </p>
          </header>

          {/* Body */}
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
            {entry.outcome === "DENIED" && (
              <section
                data-testid="audit-drawer-denied-callout"
                className="rounded-lg border border-[#f87171]/40 p-3.5"
                style={{
                  background:
                    "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
                }}
              >
                <span className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/40 bg-[#f87171]/15 px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase text-[#f87171]">
                  <ShieldAlert className="size-3" aria-hidden="true" />
                  <span>Authorization Denied</span>
                </span>
                <p className="mt-2 text-xs leading-[1.125rem] text-[#cbd5e1]">
                  Access was blocked by tenant RBAC enforcement before state
                  mutation. Review <code>payload_after</code> below for
                  required permissions and caller roles.
                </p>
              </section>
            )}

            {/* Event Metadata */}
            <section
              aria-label="Audit entry metadata"
              className="grid grid-cols-1 gap-3 rounded-lg border border-[#292e3d] bg-[#0c111b] p-4 sm:grid-cols-2"
            >
              <div className="min-w-0">
                <p className="text-[0.6875rem] font-semibold uppercase tracking-[0.1em] text-[#8998b0]">
                  Actor Identity
                </p>
                <p className="mt-1 truncate font-mono text-xs text-[#e2e8f0]">
                  {entry.actor}
                </p>
                {entry.actor_name && (
                  <p className="truncate text-[0.6875rem] text-[#9aa8bf]">
                    {entry.actor_name}
                  </p>
                )}
              </div>

              <div className="min-w-0">
                <p className="text-[0.6875rem] font-semibold uppercase tracking-[0.1em] text-[#8998b0]">
                  Target Entity
                </p>
                <p className="mt-1 truncate font-mono text-xs text-[#36d5df]">
                  {entry.target}
                </p>
                <p className="truncate font-mono text-[0.6875rem] text-[#8998b0]">
                  {entry.entity_type} · {entry.entity_id}
                </p>
              </div>

              <div className="min-w-0">
                <p className="text-[0.6875rem] font-semibold uppercase tracking-[0.1em] text-[#8998b0]">
                  Client IP & Agent
                </p>
                <p className="mt-1 truncate font-mono text-xs text-[#cbd5e1]">
                  {entry.ip_address ?? "Not recorded"}
                </p>
                <p
                  title={entry.user_agent ?? undefined}
                  className="truncate text-[0.6875rem] text-[#8998b0]"
                >
                  {entry.user_agent ?? "User-Agent unavailable"}
                </p>
              </div>

              <div className="min-w-0">
                <p className="text-[0.6875rem] font-semibold uppercase tracking-[0.1em] text-[#8998b0]">
                  Trace / Correlation ID
                </p>
                <div className="mt-1 flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-[#cbd5e1]">
                    {entry.trace_id ?? "—"}
                  </span>
                  {entry.trace_id && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopy("trace", entry.trace_id as string)
                      }
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-[#292e3d] bg-[#151a28] px-2 py-0.5 font-mono text-[0.6875rem] text-[#9aa8bf] transition-colors hover:border-[#39d5e0]/50 hover:text-white"
                    >
                      {copiedTarget === "trace" ? (
                        <>
                          <Check className="size-3 text-[#00e599]" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="size-3" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
                <p className="truncate font-mono text-[0.6875rem] text-[#69778f]">
                  id: {entry.id}
                </p>
              </div>
            </section>

            {/* Inspector Tabs */}
            <section aria-label="Payload diff and JSON inspector">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] pb-3">
                <div
                  role="tablist"
                  aria-label="Payload inspector views"
                  className="inline-flex items-center gap-1 rounded-lg border border-[#292e3d] bg-[#0c111b] p-1"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "diff"}
                    aria-controls={diffPanelId}
                    onClick={() => setActiveTab("diff")}
                    data-testid="audit-drawer-tab-diff"
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                      activeTab === "diff"
                        ? "bg-[#1d2230] text-[#00e599]"
                        : "text-[#9aa8bf] hover:text-white",
                    )}
                  >
                    <GitCompareArrows className="size-3.5" aria-hidden="true" />
                    <span>Field Diff</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "raw"}
                    aria-controls={rawPanelId}
                    onClick={() => setActiveTab("raw")}
                    data-testid="audit-drawer-tab-raw"
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                      activeTab === "raw"
                        ? "bg-[#1d2230] text-[#00e599]"
                        : "text-[#9aa8bf] hover:text-white",
                    )}
                  >
                    <Code2 className="size-3.5" aria-hidden="true" />
                    <span>Before / After JSON</span>
                  </button>
                </div>

                {activeTab === "diff" && diffSummary.unchangedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowUnchanged((prev) => !prev)}
                    data-testid="audit-drawer-toggle-unchanged"
                    className="rounded-md border border-[#292e3d] bg-[#151a28] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#9aa8bf] transition-colors hover:border-[#39d5e0]/40 hover:text-white"
                  >
                    {showUnchanged
                      ? `Hide unchanged (${diffSummary.unchangedCount})`
                      : `Show unchanged (${diffSummary.unchangedCount})`}
                  </button>
                )}
              </div>

              {activeTab === "diff" ? (
                <div
                  id={diffPanelId}
                  role="tabpanel"
                  data-testid="audit-drawer-diff-panel"
                  className="mt-3 space-y-3"
                >
                  {/* Summary Pills */}
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[0.6875rem]">
                    <span className="rounded border border-[#103c32] bg-[#103c32]/50 px-2 py-0.5 text-[#00e599]">
                      +{diffSummary.addedCount} added
                    </span>
                    <span className="rounded border border-[#f4bd58]/40 bg-[#382d20] px-2 py-0.5 text-[#f4bd58]">
                      ~{diffSummary.changedCount} changed
                    </span>
                    <span className="rounded border border-[#f87171]/40 bg-[#f87171]/15 px-2 py-0.5 text-[#f87171]">
                      -{diffSummary.removedCount} removed
                    </span>
                  </div>

                  {!diffSummary.hasAnyPayload ? (
                    <div className="rounded-lg border border-[#292e3d] bg-[#0c111b] px-4 py-6 text-center text-xs text-[#8998b0]">
                      No before/after JSON payloads were attached to this event.
                    </div>
                  ) : visibleDiffRows.length === 0 ? (
                    <div className="rounded-lg border border-[#292e3d] bg-[#0c111b] px-4 py-6 text-center text-xs text-[#8998b0]">
                      No field mutations detected between snapshots.{" "}
                      {diffSummary.unchangedCount > 0 &&
                        "Toggle 'Show unchanged' to inspect identical fields."}
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {visibleDiffRows.map((row) => {
                        const style = DIFF_STATUS_STYLES[row.status];
                        return (
                          <article
                            key={row.path}
                            data-testid={`audit-diff-row-${row.path}`}
                            className={cn(
                              "rounded-lg border bg-[#0c111b] p-3",
                              style.borderClass,
                            )}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <code className="break-all font-mono text-[0.71875rem] font-semibold text-[#e2e8f0]">
                                {row.path}
                              </code>
                              <span
                                className={cn(
                                  "rounded border px-1.5 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.06em]",
                                  style.badgeClass,
                                )}
                              >
                                {style.label}
                              </span>
                            </div>

                            <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                              <div className="min-w-0 rounded border border-[#1e293b] bg-[#111522] p-2">
                                <p className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#f87171]">
                                  Before
                                </p>
                                <pre className="mt-1 max-h-32 overflow-auto font-mono text-[0.6875rem] whitespace-pre-wrap break-all text-[#cbd5e1]">
                                  {formatAuditJsonValue(row.beforeValue)}
                                </pre>
                              </div>
                              <div className="min-w-0 rounded border border-[#1e293b] bg-[#111522] p-2">
                                <p className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-[#00e599]">
                                  After
                                </p>
                                <pre className="mt-1 max-h-32 overflow-auto font-mono text-[0.6875rem] whitespace-pre-wrap break-all text-[#e2e8f0]">
                                  {formatAuditJsonValue(row.afterValue)}
                                </pre>
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div
                  id={rawPanelId}
                  role="tabpanel"
                  data-testid="audit-drawer-raw-panel"
                  className="mt-3 space-y-3"
                >
                  <JsonSnapshotPanel
                    title="Payload Before"
                    tone="before"
                    payload={entry.payload_before}
                    emptyLabel="No payload_before snapshot recorded (null)"
                    testId="audit-drawer-json-before"
                  />
                  <JsonSnapshotPanel
                    title="Payload After"
                    tone="after"
                    payload={entry.payload_after}
                    emptyLabel="No payload_after snapshot recorded (null)"
                    testId="audit-drawer-json-after"
                  />
                </div>
              )}
            </section>
          </div>

          {/* Footer */}
          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[#292e3d] bg-[#151a28] px-6 py-4">
            <button
              type="button"
              onClick={() =>
                void handleCopy("json", JSON.stringify(entry, null, 2))
              }
              data-testid="audit-drawer-copy-json"
              className="inline-flex h-[36px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:text-white"
            >
              {copiedTarget === "json" ? (
                <>
                  <Check className="size-3.5 text-[#00e599]" />
                  <span>Copied JSON</span>
                </>
              ) : (
                <>
                  <Copy className="size-3.5" />
                  <span>Copy Full Entry JSON</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={onClose}
              data-testid="audit-drawer-close"
              className="inline-flex h-[36px] items-center rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
            >
              Close
            </button>
          </footer>
        </div>
      )}
    </dialog>
  );
}
