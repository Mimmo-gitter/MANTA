"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";
import {
  formatShortSha,
  normalizeCommitShaInput,
  validateCommitShaInput,
} from "@/lib/scip-index-api";
import { cn } from "@/lib/utils";
import type {
  ScipQueuePriority,
  ScipRepositoryStatusItem,
  TriggerScipIndexRequest,
} from "@/types/scip-index";
import { ScipFreshnessBadge } from "./scip-freshness-badge";

interface ScipTriggerModalProps {
  item: ScipRepositoryStatusItem | null;
  projectName: string;
  open: boolean;
  isSubmitting: boolean;
  submitError: string | null;
  onClose: () => void;
  onSubmit: (payload: TriggerScipIndexRequest) => void;
}

export function ScipTriggerModal({
  item,
  projectName,
  open,
  isSubmitting,
  submitError,
  onClose,
  onSubmit,
}: ScipTriggerModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const shaInputId = useId();

  const [commitShaDraft, setCommitShaDraft] = useState("");
  const [priority, setPriority] = useState<ScipQueuePriority>("high");
  const [shaError, setShaError] = useState<string | null>(null);

  useEffect(() => {
    if (open && item) {
      setCommitShaDraft(item.latest_commit_sha ?? "");
      setPriority(item.freshness === "FRESH" ? "default" : "high");
      setShaError(null);
    }
  }, [open, item]);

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
      if (!isSubmitting && pressedOutside && isOutsidePanel(event)) {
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
  }, [open, isSubmitting]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!item || isSubmitting) return;

    const validationError = validateCommitShaInput(commitShaDraft);
    if (validationError) {
      setShaError(validationError);
      return;
    }

    setShaError(null);
    onSubmit({
      commit_sha: normalizeCommitShaInput(commitShaDraft),
      priority,
    });
  };

  return (
    <dialog
      ref={dialogRef}
      data-testid="scip-trigger-modal"
      aria-labelledby={titleId}
      {...({ closedby: isSubmitting ? "none" : "any" } as Record<
        string,
        string
      >)}
      onCancel={(event) => {
        if (isSubmitting) {
          event.preventDefault();
        }
      }}
      onClose={() => {
        if (open && !isSubmitting) {
          onClose();
        }
      }}
      className="fixed inset-0 !m-0 h-dvh max-h-dvh w-full max-w-none overflow-hidden border-0 bg-transparent p-4 text-[#f8fafc] outline-none backdrop:bg-[#050811]/70 backdrop:backdrop-blur-[2px] open:flex open:items-center open:justify-center"
    >
      {item && (
        <div
          ref={panelRef}
          className="flex max-h-[calc(100dvh-2rem)] w-full max-w-[520px] flex-col overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522] shadow-2xl"
        >
          <header className="flex shrink-0 items-start justify-between gap-3 border-b border-[#292e3d] bg-[#1d2230] px-6 py-4">
            <div>
              <p className="font-mono text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[#00e599]">
                Manual SCIP Indexing · HTTP 202 Accepted
              </p>
              <h2
                id={titleId}
                className="mt-1 text-[1.0625rem] font-semibold text-[#e2e4ef]"
              >
                Trigger SCIP Re-Index
              </h2>
            </div>

            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              aria-label="Close re-index modal"
              data-testid="scip-trigger-close-icon"
              className="flex size-7 shrink-0 items-center justify-center rounded-md border border-[#293651] bg-[#111522] text-[#929bad] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:opacity-40"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto p-6">
            {/* Target Repo Summary */}
            <div className="flex items-center justify-between gap-3 rounded-lg border border-[#252d3d] bg-[#191e2b] px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-[0.84375rem] font-semibold text-[#e1e6f0]">
                  {item.full_name}
                </p>
                <p className="mt-0.5 truncate font-mono text-[0.6875rem] text-[#929bad]">
                  Indexed SHA {formatShortSha(item.commit_sha)} → HEAD{" "}
                  {formatShortSha(item.latest_commit_sha)} ({projectName})
                </p>
              </div>
              <ScipFreshnessBadge freshness={item.freshness} />
            </div>

            <form onSubmit={handleSubmit} className="mt-4 space-y-4">
              {/* Optional Commit SHA */}
              <div>
                <label
                  htmlFor={shaInputId}
                  className="block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#929bad]"
                >
                  Target Commit SHA (Optional)
                </label>
                <input
                  id={shaInputId}
                  type="text"
                  value={commitShaDraft}
                  onChange={(e) => {
                    setCommitShaDraft(e.target.value);
                    if (shaError) setShaError(null);
                  }}
                  placeholder="e.g. c92d01a8f40b (defaults to latest commit)"
                  data-testid="scip-trigger-sha-input"
                  aria-invalid={shaError ? true : undefined}
                  className={cn(
                    "mt-1.5 w-full rounded-lg border bg-[#0e121e] px-3 py-2 font-mono text-xs text-[#e1e6f0] placeholder:text-[#69778f] focus:outline-none focus:ring-1",
                    shaError
                      ? "border-[#f87171]/60 focus:border-[#f87171] focus:ring-[#f87171]/40"
                      : "border-[#252d3d] focus:border-[#00e599] focus:ring-[#00e599]/40",
                  )}
                />
                {shaError ? (
                  <p
                    data-testid="scip-trigger-sha-error"
                    className="mt-1 text-[0.6875rem] font-medium text-[#f87171]"
                  >
                    {shaError}
                  </p>
                ) : (
                  <p className="mt-1 text-[0.6875rem] text-[#929bad]">
                    Leave empty to automatically resolve the latest commit SHA on{" "}
                    <code>{item.default_branch}</code>.
                  </p>
                )}
              </div>

              {/* ARQ Queue Priority Selector */}
              <fieldset className="space-y-1.5">
                <legend className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#929bad]">
                  ARQ Worker Queue Priority
                </legend>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <label
                    data-testid="scip-priority-card-default"
                    className={cn(
                      "cursor-pointer rounded-lg border p-3 transition-colors focus-within:ring-2 focus-within:ring-[#00e599]",
                      priority === "default"
                        ? "border-[#00e599]/55 bg-[#103c32]/70"
                        : "border-[#252d3d] bg-[#191e2b] hover:border-[#64748b]/50",
                    )}
                  >
                    <input
                      type="radio"
                      name="scip-priority"
                      value="default"
                      checked={priority === "default"}
                      onChange={() => setPriority("default")}
                      data-testid="scip-priority-radio-default"
                      className="sr-only"
                    />
                    <span
                      className={cn(
                        "block text-[0.78125rem] font-semibold",
                        priority === "default"
                          ? "text-[#00e599]"
                          : "text-[#e1e6f0]",
                      )}
                    >
                      default queue
                    </span>
                    <span
                      className={cn(
                        "mt-0.5 block font-mono text-[0.6875rem]",
                        priority === "default"
                          ? "text-[#00e599]"
                          : "text-[#929bad]",
                      )}
                    >
                      arq:queue:default · standard batch
                    </span>
                  </label>

                  <label
                    data-testid="scip-priority-card-high"
                    className={cn(
                      "cursor-pointer rounded-lg border p-3 transition-colors focus-within:ring-2 focus-within:ring-[#00e599]",
                      priority === "high"
                        ? "border-[#00e599]/55 bg-[#103c32]/70"
                        : "border-[#252d3d] bg-[#191e2b] hover:border-[#64748b]/50",
                    )}
                  >
                    <input
                      type="radio"
                      name="scip-priority"
                      value="high"
                      checked={priority === "high"}
                      onChange={() => setPriority("high")}
                      data-testid="scip-priority-radio-high"
                      className="sr-only"
                    />
                    <span
                      className={cn(
                        "block text-[0.78125rem] font-bold",
                        priority === "high" ? "text-[#00e599]" : "text-[#e1e6f0]",
                      )}
                    >
                      high priority
                    </span>
                    <span
                      className={cn(
                        "mt-0.5 block font-mono text-[0.6875rem]",
                        priority === "high" ? "text-[#00e599]" : "text-[#929bad]",
                      )}
                    >
                      arq:queue:high · immediate indexing
                    </span>
                  </label>
                </div>
              </fieldset>

              {submitError && (
                <div
                  role="alert"
                  data-testid="scip-trigger-submit-error"
                  className="rounded-lg border border-[#f87171]/45 bg-[#f87171]/10 px-3 py-2 text-[0.71875rem] font-medium text-[#fecaca]"
                >
                  {submitError}
                </div>
              )}

              <footer className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isSubmitting}
                  data-testid="scip-trigger-cancel-button"
                  className="rounded-lg border border-[#292e3d] bg-[#1d2230] px-4 py-2 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white disabled:opacity-40"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  data-testid="scip-trigger-submit-button"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:opacity-60"
                >
                  {isSubmitting && (
                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  )}
                  <span>Enqueue SCIP Re-Index</span>
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}
    </dialog>
  );
}
