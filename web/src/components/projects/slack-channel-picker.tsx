"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  Hash,
  Loader2,
  Lock,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  normalizeSlackId,
  validateSlackChannelId,
} from "@/lib/slack-mappings-api";
import { cn } from "@/lib/utils";
import type { SlackChannelItem } from "@/types/slack-mappings";

interface SlackChannelPickerProps {
  selectedChannelId: string | null;
  channels: SlackChannelItem[];
  scopeWarning?: string | null;
  isLoading: boolean;
  isSaving: boolean;
  disabled?: boolean;
  onSelectChannel: (channelId: string) => void;
  onRefreshChannels: () => void;
}

export function SlackChannelPicker({
  selectedChannelId,
  channels,
  scopeWarning,
  isLoading,
  isSaving,
  disabled = false,
  onSelectChannel,
  onRefreshChannels,
}: SlackChannelPickerProps) {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [showManualEntry, setShowManualEntry] = useState(false);
  const [manualInput, setManualInput] = useState(selectedChannelId ?? "");
  const [manualError, setManualError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  const [popoverStyle, setPopoverStyle] = useState<React.CSSProperties | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);

  const selectedChannel = useMemo(
    () =>
      selectedChannelId
        ? channels.find((item) => item.id === selectedChannelId) ?? null
        : null,
    [channels, selectedChannelId],
  );

  const filteredChannels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^#/, "");
    if (!q) return channels;
    return channels.filter(
      (ch) =>
        ch.name.toLowerCase().includes(q) ||
        ch.id.toLowerCase().includes(q),
    );
  }, [channels, searchQuery]);

  const shouldDefaultToManual =
    Boolean(scopeWarning && channels.length === 0) ||
    (!isLoading && channels.length === 0);

  const updatePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 12;
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(rect.width, Math.min(480, vw - margin * 2)), vw - margin * 2);
    const left = Math.min(Math.max(rect.left, margin), vw - width - margin);
    const spaceBelow = vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const estimatedHeight = popoverRef.current?.offsetHeight || 360;
    const flipUp = spaceBelow < Math.min(estimatedHeight, 260) && spaceAbove > spaceBelow;

    if (flipUp) {
      setPopoverStyle({
        position: "fixed",
        left,
        width,
        bottom: Math.max(margin, vh - rect.top + gap),
        maxHeight: Math.max(180, Math.min(440, spaceAbove)),
      });
    } else {
      setPopoverStyle({
        position: "fixed",
        left,
        width,
        top: Math.max(margin, rect.bottom + gap),
        maxHeight: Math.max(180, Math.min(440, spaceBelow)),
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverStyle(null);
      setPortalTarget(null);
      return;
    }
    const dialog = triggerRef.current?.closest("dialog");
    setPortalTarget(dialog instanceof HTMLElement ? dialog : document.body);
    updatePopoverPosition();
  }, [open, updatePopoverPosition, channels.length, showManualEntry, scopeWarning]);

  useEffect(() => {
    if (!open) return;
    setManualInput(selectedChannelId ?? "");
    setManualError(null);
    if (shouldDefaultToManual) {
      setShowManualEntry(true);
    }
    const focusTimer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 10);

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        popoverRef.current &&
        !popoverRef.current.contains(target)
      ) {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
      }
    };

    window.addEventListener("resize", updatePopoverPosition);
    window.addEventListener("scroll", updatePopoverPosition, true);
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("resize", updatePopoverPosition);
      window.removeEventListener("scroll", updatePopoverPosition, true);
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, selectedChannelId, shouldDefaultToManual, updatePopoverPosition]);

  const handleApplyManual = () => {
    const err = validateSlackChannelId(manualInput);
    if (err) {
      setManualError(err);
      return;
    }
    const normalized = normalizeSlackId(manualInput);
    setManualError(null);
    setOpen(false);
    onSelectChannel(normalized);
  };

  const isUnset = !selectedChannelId;

  return (
    <div ref={containerRef} className="relative min-w-0 flex-1">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        data-testid="slack-channel-picker-trigger"
        className={cn(
          "flex h-[38px] w-full items-center justify-between gap-2 rounded-[8px] border border-solid px-[12px] text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599] disabled:cursor-not-allowed disabled:opacity-60",
          open
            ? "border-[#00e599] bg-[#081519]"
            : isUnset
              ? "border-[#f59e0b]/60 bg-[#080c15] hover:border-[#f59e0b]"
              : "border-[#252f44] bg-[#080c15] hover:border-[#3b4a69]",
        )}
      >
        <span className="flex min-w-0 items-center gap-[8px]">
          {selectedChannel?.is_private ? (
            <Lock
              className="size-[13px] shrink-0 text-[#fbbf24]"
              aria-hidden="true"
            />
          ) : (
            <Hash
              className={cn(
                "size-[14px] shrink-0",
                isUnset ? "text-[#f59e0b]" : "text-[#00e599]",
              )}
              aria-hidden="true"
            />
          )}

          {selectedChannel ? (
            <span className="flex min-w-0 items-baseline gap-[8px]">
              <span className="truncate font-mono text-[0.78125rem] font-semibold text-[#f8fafc]">
                {selectedChannel.name}
              </span>
              <span className="hidden truncate font-mono text-[0.6875rem] text-[#64748b] sm:inline">
                {selectedChannel.is_private ? "Private" : "Public"}
                {typeof selectedChannel.num_members === "number"
                  ? ` · ${selectedChannel.num_members} members`
                  : ""}
              </span>
            </span>
          ) : selectedChannelId ? (
            <span className="flex min-w-0 items-baseline gap-[8px]">
              <span className="truncate font-mono text-[0.78125rem] font-semibold text-[#f8fafc]">
                {selectedChannelId}
              </span>
              <span className="hidden truncate font-mono text-[0.6875rem] text-[#64748b] sm:inline">
                Channel ID
              </span>
            </span>
          ) : (
            <span className="truncate text-[0.75rem] text-[#94a3b8]">
              Select a Slack channel for project alerts...
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-1.5">
          {isSaving && (
            <Loader2
              className="size-[13px] animate-spin text-[#00e599]"
              aria-hidden="true"
            />
          )}
          <ChevronDown
            className={cn(
              "size-[14px] text-[#64748b] transition-transform",
              open && "rotate-180 text-[#00e599]",
            )}
            aria-hidden="true"
          />
        </span>
      </button>

      {open &&
        portalTarget &&
        createPortal(
          <div
            ref={popoverRef}
            data-testid="slack-channel-picker-popover"
            style={popoverStyle ?? { position: "fixed", visibility: "hidden" }}
            className="z-[75] flex flex-col overflow-hidden rounded-[10px] border border-[#263248] bg-[#0b101c] shadow-[0_20px_48px_rgba(0,0,0,0.75)]"
          >
          <div className="border-b border-[#182032] p-[10px]">
            <div className="flex items-center gap-[8px] rounded-[7px] border border-[#00e599]/60 bg-[#070a12] px-[10px] py-[7px]">
              <Search
                className="size-[13px] shrink-0 text-[#64748b]"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search Slack channels..."
                aria-label="Search Slack channels"
                data-testid="slack-channel-search-input"
                className="min-w-0 flex-1 bg-transparent font-mono text-[0.71875rem] text-[#f8fafc] placeholder:text-[#475569] focus:outline-none"
              />
              <kbd className="rounded-[4px] border border-[#1e2636] bg-[#0f1422] px-[5px] py-[1px] font-mono text-[0.6875rem] text-[#64748b]">
                ESC
              </kbd>
            </div>
          </div>

          {channels.length > 0 && (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="px-[12px] pt-[8px] pb-[4px] font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#64748b]">
                Synced Slack Channels ({filteredChannels.length})
              </div>

              <div
                id={listboxId}
                role="listbox"
                aria-label="Synced Slack Channels"
                className="max-h-[210px] space-y-[3px] overflow-y-auto px-[8px] py-[4px]"
              >
                {isLoading ? (
                  <div className="flex items-center justify-center gap-2 py-5 text-[0.71875rem] text-[#94a3b8]">
                    <Loader2 className="size-[13px] animate-spin" />
                    <span>Loading Slack channels...</span>
                  </div>
                ) : filteredChannels.length === 0 ? (
                  <p className="px-2 py-4 text-center text-[0.71875rem] text-[#64748b]">
                    No channels match &ldquo;{searchQuery}&rdquo;.
                  </p>
                ) : (
                  filteredChannels.map((ch) => {
                    const isSelected = ch.id === selectedChannelId;
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-testid={`slack-channel-option-${ch.id}`}
                        onClick={() => {
                          setOpen(false);
                          onSelectChannel(ch.id);
                        }}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-[7px] border px-[10px] py-[8px] text-left transition-colors",
                          isSelected
                            ? "border-[#00e599]/50 bg-[#062a1c]/80"
                            : "border-transparent hover:border-[#1e293b] hover:bg-[#111827]",
                        )}
                      >
                        <div className="flex min-w-0 items-center gap-[8px]">
                          {ch.is_private ? (
                            <Lock
                              className="size-[12px] shrink-0 text-[#fbbf24]"
                              aria-hidden="true"
                            />
                          ) : (
                            <Hash
                              className={cn(
                                "size-[13px] shrink-0",
                                isSelected ? "text-[#00e599]" : "text-[#64748b]",
                              )}
                              aria-hidden="true"
                            />
                          )}
                          <span
                            className={cn(
                              "truncate font-mono text-[0.75rem] font-semibold",
                              isSelected ? "text-[#00e599]" : "text-[#e2e8f0]",
                            )}
                          >
                            {ch.name}
                          </span>
                          <span className="truncate font-mono text-[0.6875rem] text-[#64748b]">
                            {ch.is_private ? "Private" : "Public"}
                            {typeof ch.num_members === "number"
                              ? ` · ${ch.num_members} members`
                              : ""}
                            {ch.is_private && ch.is_member ? " · Bot invited" : ""}
                          </span>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          {ch.is_private && (
                            <span className="rounded-[4px] border border-[#f59e0b]/45 bg-[#261a08] px-[5px] py-[1px] font-mono text-[0.6875rem] font-bold uppercase text-[#fbbf24]">
                              Private
                            </span>
                          )}
                          {isSelected && (
                            <Check
                              className="size-[13px] text-[#00e599]"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {(showManualEntry || shouldDefaultToManual) && (
            <div className="border-t border-[#182032] bg-[#080c16] p-[10px]">
              {scopeWarning && (
                <p className="mb-[6px] text-[0.6875rem] leading-[0.875rem] text-[#fbbf24]">
                  Bot token lacks{" "}
                  <code className="font-mono">{scopeWarning}</code> — enter a
                  Slack Channel ID directly.
                </p>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={manualInput}
                  onChange={(e) => {
                    setManualInput(e.target.value);
                    setManualError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleApplyManual();
                    }
                  }}
                  placeholder="C07PAY91K2 or G01SECINC..."
                  aria-label="Slack Channel ID"
                  data-testid="slack-channel-manual-input"
                  className="h-[30px] min-w-0 flex-1 rounded-[6px] border border-[#252f44] border-solid bg-[#070a12] px-[9px] font-mono text-[0.6875rem] uppercase text-[#f8fafc] placeholder:normal-case placeholder:text-[#475569] focus:border-[#00e599] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleApplyManual}
                  data-testid="slack-channel-manual-apply"
                  className="inline-flex h-[30px] shrink-0 items-center rounded-[6px] bg-[#00e599] px-[10px] text-[0.6875rem] font-semibold text-[#062a1c] hover:bg-[#2df0b0]"
                >
                  Apply ID
                </button>
              </div>
              {manualError && (
                <p
                  data-testid="slack-channel-manual-error"
                  className="mt-[4px] text-[0.6875rem] text-[#fca5a5]"
                >
                  {manualError}
                </p>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#182032] px-[12px] py-[8px]">
            <span className="truncate text-[0.6875rem] text-[#64748b]">
              Invite <span className="font-mono">@manta-bot</span> to private
              channels to list them
            </span>
            <div className="flex shrink-0 items-center gap-3">
              {!shouldDefaultToManual && (
                <button
                  type="button"
                  onClick={() => setShowManualEntry((prev) => !prev)}
                  data-testid="slack-channel-toggle-manual"
                  className="font-mono text-[0.6875rem] font-medium text-[#94a3b8] hover:text-[#f8fafc]"
                >
                  {showManualEntry ? "Hide ID" : "Enter ID manually"}
                </button>
              )}
              <button
                type="button"
                onClick={onRefreshChannels}
                className="inline-flex items-center gap-1 font-mono text-[0.6875rem] font-semibold text-[#00e599] hover:text-[#34f5b2]"
              >
                <RefreshCw className="size-[10px]" aria-hidden="true" />
                <span>Refresh</span>
              </button>
            </div>
          </div>
        </div>,
          portalTarget,
        )}
    </div>
  );
}
