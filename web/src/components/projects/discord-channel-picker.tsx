"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Hash,
  Loader2,
  Megaphone,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  normalizeDiscordSnowflake,
  validateDiscordChannelId,
} from "@/lib/discord-mappings-api";
import { cn } from "@/lib/utils";
import type { DiscordChannelItem } from "@/types/discord-mappings";

interface DiscordChannelPickerProps {
  selectedChannelId: string | null;
  channels: DiscordChannelItem[];
  permissionWarning?: string | null;
  isLoading: boolean;
  isSaving: boolean;
  disabled?: boolean;
  onSelectChannel: (channelId: string) => void;
  onRefreshChannels: () => void;
}

export function DiscordChannelPicker({
  selectedChannelId,
  channels,
  permissionWarning,
  isLoading,
  isSaving,
  disabled = false,
  onSelectChannel,
  onRefreshChannels,
}: DiscordChannelPickerProps) {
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
        ch.name.toLowerCase().includes(q) || ch.id.toLowerCase().includes(q),
    );
  }, [channels, searchQuery]);

  const shouldDefaultToManual =
    Boolean(permissionWarning && channels.length === 0) ||
    (!isLoading && channels.length === 0);

  const updatePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 12;
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(rect.width, 280), vw - margin * 2);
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
  }, [open, updatePopoverPosition, channels.length, showManualEntry, permissionWarning]);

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
    const err = validateDiscordChannelId(manualInput);
    if (err) {
      setManualError(err);
      return;
    }
    const normalized = normalizeDiscordSnowflake(manualInput);
    setManualError(null);
    setOpen(false);
    onSelectChannel(normalized);
  };

  return (
    <div ref={containerRef} className="relative w-full">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled || isSaving}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        onClick={() => setOpen((prev) => !prev)}
        data-testid="discord-channel-picker-trigger"
        className={cn(
          "flex h-[40px] w-full items-center justify-between gap-2 rounded-[8px] border bg-[#080c15] px-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]",
          open
            ? "border-[#00e599]/60"
            : "border-[#252f44] hover:border-[#3b4764]",
          (disabled || isSaving) && "cursor-not-allowed opacity-60",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          {selectedChannel ? (
            selectedChannel.type === 5 ? (
              <Megaphone
                className="size-3.5 shrink-0 text-[#5865F2]"
                aria-hidden="true"
              />
            ) : (
              <Hash
                className="size-3.5 shrink-0 text-[#00e599]"
                aria-hidden="true"
              />
            )
          ) : (
            <Hash
              className="size-3.5 shrink-0 text-[#64748b]"
              aria-hidden="true"
            />
          )}

          {selectedChannel ? (
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-[0.8125rem] font-medium text-[#f8fafc]">
                {selectedChannel.name}
              </span>
              <span className="shrink-0 rounded border border-[#1e293b] bg-[#111622] px-1.5 py-0.5 font-mono text-[0.6875rem] text-[#94a3b8]">
                {selectedChannel.type === 5 ? "NEWS" : "TEXT"}
              </span>
              <span className="hidden shrink-0 font-mono text-[0.6875rem] text-[#64748b] sm:inline">
                {selectedChannel.id}
              </span>
            </span>
          ) : selectedChannelId ? (
            <span className="truncate font-mono text-[0.75rem] text-[#e2e8f0]">
              {selectedChannelId}
            </span>
          ) : (
            <span className="truncate text-[0.78125rem] text-[#64748b]">
              Select a Discord text or announcement channel…
            </span>
          )}
        </span>

        <span className="flex shrink-0 items-center gap-1.5">
          {(isLoading || isSaving) && (
            <Loader2
              className="size-3.5 animate-spin text-[#00e599]"
              aria-hidden="true"
            />
          )}
          <ChevronDown
            className={cn(
              "size-4 text-[#64748b] transition-transform",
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
            id={listboxId}
            role="listbox"
            aria-label="Discord Guild Channels"
            data-testid="discord-channel-picker-popover"
            style={popoverStyle ?? { position: "fixed", visibility: "hidden" }}
            className="z-[75] flex flex-col overflow-hidden rounded-[10px] border border-[#252f44] bg-[#0b101b] shadow-[0_24px_48px_rgba(0,0,0,0.85)]"
          >
          {/* Search + Refresh Header */}
          <div className="flex items-center gap-2 border-b border-[#182032] p-2.5">
            <div className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-[#64748b]"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search Discord channels or IDs..."
                data-testid="discord-channel-search-input"
                className="h-[32px] w-full rounded-[6px] border border-[#1e293b] bg-[#070a12] pl-8 pr-2.5 text-[0.75rem] text-[#e2e8f0] placeholder:text-[#64748b] focus:border-[#00e599]/60 focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={onRefreshChannels}
              disabled={isLoading}
              aria-label="Refresh Discord channels"
              data-testid="discord-channel-refresh-button"
              className="inline-flex h-[32px] shrink-0 items-center gap-1 rounded-[6px] border border-[#1e293b] bg-[#111622] px-2.5 text-[0.6875rem] font-medium text-[#cbd5e1] transition-colors hover:border-[#334155] hover:text-[#f8fafc] disabled:opacity-50"
            >
              <RefreshCw
                className={cn("size-3", isLoading && "animate-spin")}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>
          </div>

          {permissionWarning && (
            <div
              data-testid="discord-channel-permission-warning"
              className="flex items-start gap-2 border-b border-[#f59e0b]/25 bg-[#f59e0b]/[0.08] px-3 py-2 text-[0.6875rem] leading-[0.9375rem] text-[#fde68a]"
            >
              <AlertTriangle
                className="mt-0.5 size-3.5 shrink-0 text-[#fbbf24]"
                aria-hidden="true"
              />
              <span>
                Discord API returned{" "}
                <code className="font-mono font-semibold">
                  {permissionWarning}
                </code>
                . Grant the bot <strong>View Channel</strong> and{" "}
                <strong>Send Messages</strong> permissions or enter a
                Snowflake Channel ID manually below.
              </span>
            </div>
          )}

          {/* Channel Options */}
          <div className="min-h-0 max-h-[220px] flex-1 overflow-y-auto p-1.5">
            {isLoading && channels.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-6 text-[0.75rem] text-[#94a3b8]">
                <Loader2 className="size-3.5 animate-spin text-[#00e599]" />
                <span>Loading Discord Guild channels…</span>
              </div>
            ) : filteredChannels.length === 0 ? (
              <div className="px-3 py-5 text-center text-[0.75rem] text-[#94a3b8]">
                {channels.length === 0
                  ? "No accessible text channels found in the connected Guild."
                  : "No channels match your search."}
              </div>
            ) : (
              filteredChannels.map((ch) => {
                const isSelected = ch.id === selectedChannelId;
                return (
                  <button
                    key={ch.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => {
                      setOpen(false);
                      onSelectChannel(ch.id);
                    }}
                    data-testid={`discord-channel-option-${ch.id}`}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-[6px] px-2.5 py-2 text-left transition-colors",
                      isSelected
                        ? "bg-[#00e599]/12 text-[#00e599]"
                        : "text-[#e2e8f0] hover:bg-white/[0.04]",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {ch.type === 5 ? (
                        <Megaphone
                          className="size-3.5 shrink-0 text-[#818cf8]"
                          aria-hidden="true"
                        />
                      ) : (
                        <Hash
                          className="size-3.5 shrink-0 text-[#64748b]"
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate text-[0.78125rem] font-medium">
                        {ch.name}
                      </span>
                      <span className="shrink-0 rounded border border-[#1e293b] bg-[#070a12] px-1.5 py-0.5 font-mono text-[0.6875rem] text-[#94a3b8]">
                        {ch.type === 5 ? "ANNOUNCEMENT" : "TEXT"}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className="font-mono text-[0.6875rem] text-[#64748b]">
                        {ch.id}
                      </span>
                      {isSelected && (
                        <Check
                          className="size-3.5 text-[#00e599]"
                          aria-hidden="true"
                        />
                      )}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {/* Manual Snowflake Channel ID Fallback */}
          <div className="border-t border-[#182032] bg-[#080c15] p-2.5">
            {!showManualEntry ? (
              <button
                type="button"
                onClick={() => setShowManualEntry(true)}
                data-testid="discord-channel-manual-toggle"
                className="text-[0.6875rem] font-medium text-[#67e8f9] hover:underline"
              >
                Or enter Discord Snowflake Channel ID manually
              </button>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.05em] text-[#94a3b8]">
                    Manual Snowflake Channel ID (17-20 digits)
                  </label>
                  {channels.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowManualEntry(false)}
                      className="text-[0.6875rem] text-[#64748b] hover:text-[#e2e8f0]"
                    >
                      Hide
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    inputMode="numeric"
                    value={manualInput}
                    onChange={(e) => {
                      setManualInput(e.target.value);
                      setManualError(null);
                    }}
                    placeholder="e.g. 100000000000000003"
                    data-testid="discord-channel-manual-input"
                    className="h-[32px] min-w-0 flex-1 rounded-[6px] border border-[#252f44] bg-[#05080f] px-2.5 font-mono text-[0.71875rem] text-[#e2e8f0] placeholder:text-[#64748b] focus:border-[#00e599]/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleApplyManual}
                    data-testid="discord-channel-manual-apply"
                    className="inline-flex h-[32px] shrink-0 items-center rounded-[6px] bg-[#00e599] px-3 text-[0.6875rem] font-semibold text-[#05080f] hover:bg-[#2df0b0]"
                  >
                    Apply
                  </button>
                </div>
                {manualError && (
                  <p className="text-[0.6875rem] text-[#f87171]">{manualError}</p>
                )}
              </div>
            )}
          </div>
        </div>,
          portalTarget,
        )}
    </div>
  );
}
