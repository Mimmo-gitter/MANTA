"use client";

import { useEffect, useId, useRef } from "react";
import { AlertTriangle, CheckCircle2, X } from "lucide-react";
import {
  formatShortSha,
  formatSymbolCount,
  formatUtcTimestamp,
} from "@/lib/scip-index-api";
import { cn } from "@/lib/utils";
import type {
  ScipRepositoryStatusItem,
  TriggerScipIndexResponse,
} from "@/types/scip-index";
import { ScipFreshnessBadge } from "./scip-freshness-badge";

interface ScipDetailDrawerProps {
  item: ScipRepositoryStatusItem | null;
  projectName: string;
  queuedJob: TriggerScipIndexResponse | null;
  canTrigger: boolean;
  open: boolean;
  onClose: () => void;
  onOpenTriggerModal: (item: ScipRepositoryStatusItem) => void;
}

export function ScipDetailDrawer({
  item,
  projectName,
  queuedJob,
  canTrigger,
  open,
  onClose,
  onOpenTriggerModal,
}: ScipDetailDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && item) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, item]);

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

  return (
    <dialog
      ref={dialogRef}
      data-testid="scip-detail-drawer"
      aria-labelledby={titleId}
      {...({ closedby: "any" } as Record<string, string>)}
      onClose={() => {
        if (open) {
          onClose();
        }
      }}
      className="fixed inset-0 m-0 h-dvh max-h-dvh w-screen max-w-none overflow-hidden border-0 bg-transparent p-0 text-[#f8fafc] backdrop:bg-[#050811]/70 backdrop:backdrop-blur-[2px] open:flex open:justify-end"
    >
      {item && (
        <div
          ref={panelRef}
          className="flex h-full w-full max-w-[540px] flex-col justify-between overflow-hidden border-l border-[#1e2636] bg-[#0f1422] shadow-2xl"
        >
          {/* Drawer Header */}
          <header className="shrink-0 border-b border-[#1e2636] px-6 py-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <ScipFreshnessBadge
                  freshness={item.freshness}
                  testId="scip-drawer-freshness"
                />
                <span
                  className={cn(
                    "rounded border px-2 py-0.5 font-mono text-[10px] font-medium uppercase",
                    item.graph_loaded_in_ram
                      ? "border-[#a78bfa]/40 bg-[#a78bfa]/15 text-[#a78bfa]"
                      : "border-[#64748b]/35 bg-[#64748b]/10 text-[#94a3b8]",
                  )}
                >
                  {item.graph_loaded_in_ram
                    ? "RAM GRAPH LOADED"
                    : "RAM GRAPH COLD"}
                </span>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close SCIP detail drawer"
                data-testid="scip-drawer-close-icon"
                className="flex size-7 shrink-0 items-center justify-center rounded-[6px] border border-[#252f44] bg-[#161d2f] text-[#94a3b8] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>

            <h1
              id={titleId}
              data-testid="scip-drawer-title"
              className="mt-3 truncate text-[18px] font-bold leading-[24px] text-[#f8fafc]"
            >
              {item.full_name}
            </h1>
            <p className="mt-1 font-mono text-[11px] font-medium text-[#64748b]">
              {projectName} · branch: {item.default_branch} ·{" "}
              {item.indexer_version ?? "Indexer not recorded"}
            </p>
          </header>

          {/* Scrollable Body */}
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
            {/* Parity Banner */}
            {item.freshness === "STALE" ? (
              <section
                data-testid="scip-drawer-parity-banner"
                className="rounded-[8px] border border-[#fbbf24]/45 bg-[#fbbf24]/[0.08] p-3.5"
              >
                <span className="inline-flex items-center gap-1.5 rounded border border-[#fbbf24]/50 bg-[#fbbf24]/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#fbbf24]">
                  <AlertTriangle className="size-3" aria-hidden="true" />
                  <span>Commit SHA Mismatch Detected</span>
                </span>
                <p className="mt-2 text-[12px] leading-[18px] text-[#cbd5e1]">
                  Indexed snapshot commit (
                  <code>{formatShortSha(item.commit_sha, 12)}</code>) lags behind
                  repository HEAD (
                  <code>{formatShortSha(item.latest_commit_sha, 12)}</code>).
                  Refactoring verification requests on this project will enforce
                  parity re-indexing until updated.
                </p>
              </section>
            ) : item.freshness === "MISSING" ? (
              <section
                data-testid="scip-drawer-parity-banner"
                className="rounded-[8px] border border-[#ef4444]/45 bg-[#ef4444]/[0.08] p-3.5"
              >
                <span className="inline-flex items-center gap-1.5 rounded border border-[#ef4444]/50 bg-[#ef4444]/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#ef4444]">
                  <AlertTriangle className="size-3" aria-hidden="true" />
                  <span>No SCIP Index Snapshot Found</span>
                </span>
                <p className="mt-2 text-[12px] leading-[18px] text-[#cbd5e1]">
                  This repository has not yet generated a persisted{" "}
                  <code>index.scip</code> protobuf snapshot. Trigger initial
                  indexing to hydrate the RAM call graph.
                </p>
              </section>
            ) : (
              <section
                data-testid="scip-drawer-parity-banner"
                className="rounded-[8px] border border-[#00e599]/35 bg-[#00e599]/[0.08] p-3.5"
              >
                <span className="inline-flex items-center gap-1.5 rounded border border-[#00e599]/45 bg-[#00e599]/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#00e599]">
                  <CheckCircle2 className="size-3" aria-hidden="true" />
                  <span>SHA Parity Verified</span>
                </span>
                <p className="mt-2 text-[12px] leading-[18px] text-[#cbd5e1]">
                  The persisted SCIP protobuf index matches repository HEAD (
                  <code>{formatShortSha(item.commit_sha, 12)}</code>).
                </p>
              </section>
            )}

            {/* 2x2 Provenance & Index Metadata Grid */}
            <section aria-label="SCIP index metadata">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="rounded-[6px] border border-[#1e2636] bg-[#0a0e18] p-3">
                  <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-[#64748b]">
                    Indexed Commit SHA
                  </p>
                  <p
                    data-testid="scip-drawer-indexed-sha"
                    className="mt-1 truncate font-mono text-[12px] font-semibold text-[#f8fafc]"
                  >
                    {formatShortSha(item.commit_sha, 12)}
                  </p>
                </div>

                <div className="rounded-[6px] border border-[#1e2636] bg-[#0a0e18] p-3">
                  <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-[#64748b]">
                    Latest HEAD SHA
                  </p>
                  <p
                    data-testid="scip-drawer-head-sha"
                    className={cn(
                      "mt-1 truncate font-mono text-[12px] font-semibold",
                      item.freshness === "STALE"
                        ? "text-[#fbbf24]"
                        : item.freshness === "MISSING"
                          ? "text-[#ef4444]"
                          : "text-[#f8fafc]",
                    )}
                  >
                    {formatShortSha(item.latest_commit_sha, 12)}
                  </p>
                </div>

                <div className="rounded-[6px] border border-[#1e2636] bg-[#0a0e18] p-3">
                  <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-[#64748b]">
                    Indexed Symbols
                  </p>
                  <p className="mt-1 font-mono text-[12px] font-semibold text-[#f8fafc]">
                    {formatSymbolCount(item.symbols_count)} nodes
                  </p>
                </div>

                <div className="rounded-[6px] border border-[#1e2636] bg-[#0a0e18] p-3">
                  <p className="font-mono text-[9.5px] font-medium uppercase tracking-[0.06em] text-[#64748b]">
                    Indexer Version
                  </p>
                  <p className="mt-1 truncate font-mono text-[12px] font-semibold text-[#f8fafc]">
                    {item.indexer_version ?? "Not indexed"}
                  </p>
                </div>
              </div>
            </section>

            {/* Storage & RAM Cache Card */}
            <section
              aria-label="Protobuf artifact and RAM cache details"
              className="space-y-2.5 rounded-[8px] border border-[#1e2636] bg-[#070a12] p-4"
            >
              <h2 className="font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-[#38bdf8]">
                Protobuf Artifact &amp; RAM Call-Graph Cache
              </h2>

              <div className="flex items-center justify-between gap-4 text-[11px]">
                <span className="shrink-0 font-mono text-[#64748b]">
                  STORAGE URI
                </span>
                <span
                  data-testid="scip-drawer-storage-uri"
                  className="truncate font-mono text-[#cbd5e1]"
                  title={item.scip_protobuf_storage_uri ?? undefined}
                >
                  {item.scip_protobuf_storage_uri ?? "No artifact persisted"}
                </span>
              </div>

              <div className="flex items-center justify-between gap-4 text-[11px]">
                <span className="shrink-0 font-mono text-[#64748b]">
                  LAST INDEXED
                </span>
                <span className="font-mono text-[#cbd5e1]">
                  {formatUtcTimestamp(item.indexed_at)}
                </span>
              </div>

              <div className="flex items-center justify-between gap-4 text-[11px]">
                <span className="shrink-0 font-mono text-[#64748b]">
                  RAM SYMBOL GRAPH
                </span>
                <span
                  className={cn(
                    "font-mono font-medium",
                    item.graph_loaded_in_ram
                      ? "text-[#00e599]"
                      : "text-[#94a3b8]",
                  )}
                >
                  {item.graph_loaded_in_ram
                    ? "Pre-deserialized · Ready"
                    : "Not loaded in memory"}
                </span>
              </div>
            </section>

            {queuedJob && (
              <div
                role="status"
                data-testid="scip-drawer-queued-notice"
                className="rounded-[6px] border border-[#38bdf8]/40 bg-[#38bdf8]/10 px-3.5 py-2.5 font-mono text-[11px] text-[#38bdf8]"
              >
                Queued job {queuedJob.job_id.slice(0, 8)} on {queuedJob.queue} (
                {formatShortSha(queuedJob.commit_sha)})
              </div>
            )}
          </div>

          {/* Drawer Footer */}
          <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-[#1e2636] bg-[#0a0e18] px-6 py-4">
            <div>
              {canTrigger && (
                <button
                  type="button"
                  onClick={() => onOpenTriggerModal(item)}
                  data-testid="scip-drawer-trigger-button"
                  className="rounded-[6px] bg-[#00e599] px-4 py-2 text-[12px] font-bold text-[#050a08] transition-colors hover:bg-[#1affad] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                >
                  {item.freshness === "FRESH"
                    ? "Trigger Re-Index"
                    : "Trigger High-Priority Re-Index"}
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onClose}
              data-testid="scip-drawer-close-button"
              className="rounded-[6px] border border-[#252f44] bg-[#151c2e] px-4 py-2 text-[12px] font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
            >
              Close Drawer
            </button>
          </footer>
        </div>
      )}
    </dialog>
  );
}
