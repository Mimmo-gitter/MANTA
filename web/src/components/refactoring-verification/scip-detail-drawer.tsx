"use client";

import { useCallback, useEffect, useId, useRef } from "react";
import { AlertTriangle, CheckCircle2, GitBranch, X } from "lucide-react";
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
  onExploreGraph?: (item: ScipRepositoryStatusItem) => void;
}

export function ScipDetailDrawer({
  item,
  projectName,
  queuedJob,
  canTrigger,
  open,
  onClose,
  onOpenTriggerModal,
  onExploreGraph,
}: ScipDetailDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closingRef = useRef(false);

  const handleClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    try {
      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
      }
      onClose();
    } finally {
      window.setTimeout(() => {
        closingRef.current = false;
      }, 0);
    }
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && item) {
      closingRef.current = false;
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, item]);

  // Explicit Escape key dismissal fallback across Chromium top-layer quirks
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, handleClose]);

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
      onCancel={(event) => {
        event.preventDefault();
        handleClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          handleClose();
        }
      }}
      onClose={() => {
        if (open && !closingRef.current) {
          onClose();
        }
      }}
      className="fixed inset-0 !m-0 h-dvh max-h-dvh w-full max-w-none overflow-hidden border-0 bg-transparent p-0 text-[#f8fafc] outline-none backdrop:bg-[#050811]/70 backdrop:backdrop-blur-[2px] open:flex open:justify-end"
    >
      {item && (
        <div
          ref={panelRef}
          className="flex h-full w-full max-w-[540px] flex-col justify-between overflow-hidden border-l border-[#292e3d] bg-[#111522] shadow-2xl"
        >
          {/* Drawer Header */}
          <header className="shrink-0 border-b border-[#292e3d] bg-[#1d2230] px-6 py-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <ScipFreshnessBadge
                  freshness={item.freshness}
                  testId="scip-drawer-freshness"
                />
                <span
                  className={cn(
                    "rounded border px-2 py-0.5 font-mono text-[0.6875rem] font-medium uppercase",
                    item.graph_loaded_in_ram
                      ? "border-[#103c32] bg-[#103c32] text-[#00e599]"
                      : "border-[#293651] bg-[#182033] text-[#9aa8bf]",
                  )}
                >
                  {item.graph_loaded_in_ram
                    ? "RAM GRAPH LOADED"
                    : "RAM GRAPH COLD"}
                </span>
              </div>

              <button
                type="button"
                onClick={handleClose}
                aria-label="Close SCIP detail drawer"
                data-testid="scip-drawer-close-icon"
                className="relative z-10 flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-[#293651] bg-[#111522] text-[#929bad] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>

            <h2
              id={titleId}
              data-testid="scip-drawer-title"
              className="mt-3 truncate text-[1.125rem] font-semibold leading-[1.5rem] text-[#e2e4ef]"
            >
              {item.full_name}
            </h2>
            <p className="mt-1 font-mono text-[0.6875rem] font-medium text-[#36d5df]">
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
                className="rounded-lg border border-[#f4bd58]/40 p-3.5"
                style={{
                  background:
                    "linear-gradient(135deg, #211f27 0%, #29232a 55%, #302329 100%)",
                }}
              >
                <span className="inline-flex items-center gap-1.5 rounded border border-[#f4bd58]/40 bg-[#382d20] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase text-[#f4bd58]">
                  <AlertTriangle className="size-3" aria-hidden="true" />
                  <span>Commit SHA Mismatch Detected</span>
                </span>
                <p className="mt-2 text-xs leading-[1.125rem] text-[#cbd5e1]">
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
                className="rounded-lg border border-[#f87171]/40 p-3.5"
                style={{
                  background:
                    "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
                }}
              >
                <span className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/40 bg-[#f87171]/15 px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase text-[#f87171]">
                  <AlertTriangle className="size-3" aria-hidden="true" />
                  <span>No SCIP Index Snapshot Found</span>
                </span>
                <p className="mt-2 text-xs leading-[1.125rem] text-[#cbd5e1]">
                  This repository has not yet generated a persisted{" "}
                  <code>index.scip</code> protobuf snapshot. Trigger initial
                  indexing to hydrate the RAM call graph.
                </p>
              </section>
            ) : (
              <section
                data-testid="scip-drawer-parity-banner"
                className="rounded-lg border border-[#00e599]/35 p-3.5"
                style={{
                  background:
                    "linear-gradient(135deg, #191f29 0%, #17252a 100%)",
                }}
              >
                <span className="inline-flex items-center gap-1.5 rounded border border-[#103c32] bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase text-[#00e599]">
                  <CheckCircle2 className="size-3" aria-hidden="true" />
                  <span>SHA Parity Verified</span>
                </span>
                <p className="mt-2 text-xs leading-[1.125rem] text-[#cbd5e1]">
                  The persisted SCIP protobuf index matches repository HEAD (
                  <code>{formatShortSha(item.commit_sha, 12)}</code>).
                </p>
              </section>
            )}

            {/* 2x2 Provenance & Index Metadata Grid */}
            <section aria-label="SCIP index metadata">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="rounded-lg border border-[#252d3d] bg-[#191e2b] p-3">
                  <p className="font-mono text-[0.6875rem] font-medium uppercase tracking-[0.06em] text-[#929bad]">
                    Indexed Commit SHA
                  </p>
                  <p
                    data-testid="scip-drawer-indexed-sha"
                    className="mt-1 truncate font-mono text-xs font-semibold text-[#e1e6f0]"
                  >
                    {formatShortSha(item.commit_sha, 12)}
                  </p>
                </div>

                <div className="rounded-lg border border-[#252d3d] bg-[#191e2b] p-3">
                  <p className="font-mono text-[0.6875rem] font-medium uppercase tracking-[0.06em] text-[#929bad]">
                    Latest HEAD SHA
                  </p>
                  <p
                    data-testid="scip-drawer-head-sha"
                    className={cn(
                      "mt-1 truncate font-mono text-xs font-semibold",
                      item.freshness === "STALE"
                        ? "text-[#f4bd58]"
                        : item.freshness === "MISSING"
                          ? "text-[#f87171]"
                          : "text-[#e1e6f0]",
                    )}
                  >
                    {formatShortSha(item.latest_commit_sha, 12)}
                  </p>
                </div>

                <div className="rounded-lg border border-[#252d3d] bg-[#191e2b] p-3">
                  <p className="font-mono text-[0.6875rem] font-medium uppercase tracking-[0.06em] text-[#929bad]">
                    Indexed Symbols
                  </p>
                  <p className="mt-1 font-mono text-xs font-semibold text-[#e1e6f0]">
                    {formatSymbolCount(item.symbols_count)} nodes
                  </p>
                </div>

                <div className="rounded-lg border border-[#252d3d] bg-[#191e2b] p-3">
                  <p className="font-mono text-[0.6875rem] font-medium uppercase tracking-[0.06em] text-[#929bad]">
                    Indexer Version
                  </p>
                  <p className="mt-1 truncate font-mono text-xs font-semibold text-[#e1e6f0]">
                    {item.indexer_version ?? "Not indexed"}
                  </p>
                </div>
              </div>
            </section>

            {/* Storage & RAM Cache Card */}
            <section
              aria-label="Protobuf artifact and RAM cache details"
              className="space-y-2.5 rounded-lg border border-[#252d3d] bg-[#0e121e] p-4"
            >
              <h2 className="font-mono text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[#39d5e0]">
                Protobuf Artifact &amp; RAM Call-Graph Cache
              </h2>

              <div className="flex flex-col gap-0.5 text-[0.6875rem] sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <span className="shrink-0 font-mono text-[#929bad]">
                  STORAGE URI
                </span>
                <span
                  data-testid="scip-drawer-storage-uri"
                  className="min-w-0 break-all font-mono text-[#b3bdce] sm:truncate sm:break-normal"
                  title={item.scip_protobuf_storage_uri ?? undefined}
                >
                  {item.scip_protobuf_storage_uri ?? "No artifact persisted"}
                </span>
              </div>

              <div className="flex flex-col gap-0.5 text-[0.6875rem] sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <span className="shrink-0 font-mono text-[#929bad]">
                  LAST INDEXED
                </span>
                <span className="min-w-0 break-words font-mono text-[#b3bdce]">
                  {formatUtcTimestamp(item.indexed_at)}
                </span>
              </div>

              <div className="flex flex-col gap-0.5 text-[0.6875rem] sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <span className="shrink-0 font-mono text-[#929bad]">
                  RAM SYMBOL GRAPH
                </span>
                <span
                  className={cn(
                    "font-mono font-medium",
                    item.graph_loaded_in_ram
                      ? "text-[#00e599]"
                      : "text-[#929bad]",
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
                className="rounded-lg border border-[#16444c] bg-[#12313a] px-3.5 py-2.5 font-mono text-[0.6875rem] text-[#40dce5]"
              >
                Queued job {queuedJob.job_id.slice(0, 8)} on {queuedJob.queue} (
                {formatShortSha(queuedJob.commit_sha)})
              </div>
            )}
          </div>

          {/* Drawer Footer */}
          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[#292e3d] bg-[#0e121e] px-6 py-4">
            <div className="flex flex-wrap items-center gap-2">
              {canTrigger && (
                <button
                  type="button"
                  onClick={() => onOpenTriggerModal(item)}
                  data-testid="scip-drawer-trigger-button"
                  className="rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                >
                  {item.freshness === "FRESH"
                    ? "Trigger Re-Index"
                    : "Trigger High-Priority Re-Index"}
                </button>
              )}

              {onExploreGraph && item.freshness !== "MISSING" && (
                <button
                  type="button"
                  onClick={() => onExploreGraph(item)}
                  data-testid="scip-drawer-explore-graph-button"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#293651] bg-[#182033] px-3.5 py-2 text-xs font-semibold text-[#39d5e0] transition-colors hover:border-[#39d5e0]/60 hover:bg-[#12313a]"
                >
                  <GitBranch className="size-3.5" aria-hidden="true" />
                  <span>Explore Graph</span>
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={handleClose}
              data-testid="scip-drawer-close-button"
              className="cursor-pointer rounded-lg border border-[#292e3d] bg-[#1d2230] px-4 py-2 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
            >
              Close Drawer
            </button>
          </footer>
        </div>
      )}
    </dialog>
  );
}
