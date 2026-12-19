"use client";

import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import {
  ENGLISH_MONTH_NAMES,
  ENGLISH_WEEKDAY_SHORT,
  buildUtcCalendarGrid,
  getTodayUtcDateString,
  parseIsoDateParts,
} from "@/lib/audit-log-api";
import { cn } from "@/lib/utils";

interface AuditDatePickerProps {
  id: string;
  value: string;
  onChange: (nextIso: string) => void;
  ariaLabel: string;
  testId: string;
  placeholder?: string;
}

/** Custom 100% English dark-governance UTC date picker independent of OS/browser locale. */
export function AuditDatePicker({
  id,
  value,
  onChange,
  ariaLabel,
  testId,
  placeholder = "YYYY-MM-DD",
}: AuditDatePickerProps) {
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const [open, setOpen] = useState(false);

  const todayIso = getTodayUtcDateString();
  const initialParts = parseIsoDateParts(value) ?? parseIsoDateParts(todayIso)!;

  const [viewYear, setViewYear] = useState(initialParts.year);
  const [viewMonth, setViewMonth] = useState(initialParts.month - 1);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;

    const rect = trigger.getBoundingClientRect();
    const maxW = Math.max(0, window.innerWidth - 24);
    const panelW = Math.min(panel.offsetWidth > 0 ? panel.offsetWidth : 280, maxW);
    const panelH = panel.offsetHeight > 0 ? panel.offsetHeight : 330;

    const left = Math.max(
      12,
      Math.min(rect.left, window.innerWidth - panelW - 12),
    );
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;

    const top =
      spaceBelow >= panelH || spaceBelow >= spaceAbove
        ? Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - panelH - 12))
        : Math.max(12, rect.top - panelH - 6);

    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }, []);

  const handleOpenToggle = () => {
    if (!open) {
      const targetParts = parseIsoDateParts(value) ?? parseIsoDateParts(todayIso)!;
      setViewYear(targetParts.year);
      setViewMonth(targetParts.month - 1);
      setOpen(true);
    } else {
      setOpen(false);
    }
  };

  useLayoutEffect(() => {
    if (!open) return;

    updatePosition();
    const rafId = window.requestAnimationFrame(updatePosition);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        triggerRef.current?.contains(target) ||
        panelRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };

    const handleReposition = () => updatePosition();

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [open, updatePosition]);

  const yearOptions = useMemo(() => {
    const baseYear = new Date().getUTCFullYear();
    const minYear = Math.min(baseYear - 5, viewYear);
    const maxYear = Math.max(baseYear + 2, viewYear);
    const years: number[] = [];
    for (let y = minYear; y <= maxYear; y += 1) {
      years.push(y);
    }
    return years;
  }, [viewYear]);

  const gridCells = useMemo(
    () => buildUtcCalendarGrid(viewYear, viewMonth),
    [viewYear, viewMonth],
  );

  const shiftMonth = (delta: number) => {
    const shifted = new Date(Date.UTC(viewYear, viewMonth + delta, 1));
    setViewYear(shifted.getUTCFullYear());
    setViewMonth(shifted.getUTCMonth());
  };

  const selectDate = (iso: string) => {
    onChange(iso);
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={handleOpenToggle}
        data-testid={testId}
        className={cn(
          "flex h-[38px] w-full items-center justify-between gap-2 rounded-lg border border-[#292e3d] bg-[#0c111b] px-2.5 font-mono text-xs transition-colors focus:border-[#00e599]/60 focus:outline-none focus:ring-1 focus:ring-[#00e599]",
          open && "border-[#00e599]/60 ring-1 ring-[#00e599]",
        )}
      >
        <span className={value ? "text-[#e2e8f0]" : "text-[#69778f]"}>
          {value || placeholder}
        </span>
        <Calendar
          className="size-3.5 shrink-0 text-[#8998b0]"
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          ref={panelRef}
          id={popoverId}
          role="dialog"
          aria-label={`${ariaLabel} calendar`}
          data-testid={`${testId}-popover`}
          className="fixed z-[75] w-[min(280px,calc(100vw-24px))] rounded-xl border border-[#292e3d] bg-[#141926] p-3 text-[#e2e8f0] shadow-[0_20px_50px_rgba(0,0,0,0.75)]"
        >
          {/* Calendar Header */}
          <div className="flex items-center justify-between gap-1.5 pb-2.5">
            <button
              type="button"
              onClick={() => shiftMonth(-1)}
              aria-label="Previous month"
              data-testid={`${testId}-prev-month`}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-[#292e3d] bg-[#0c111b] text-[#9aa8bf] transition-colors hover:border-[#39d5e0]/50 hover:text-white"
            >
              <ChevronLeft className="size-3.5" aria-hidden="true" />
            </button>

            <div className="flex min-w-0 flex-1 items-center justify-center gap-1.5">
              <div className="relative min-w-0 flex-1">
                <select
                  aria-label="Month"
                  value={viewMonth}
                  onChange={(event) => setViewMonth(Number(event.target.value))}
                  data-testid={`${testId}-month`}
                  style={{ backgroundImage: "none" }}
                  className="h-7 w-full cursor-pointer appearance-none rounded-md border border-[#292e3d] bg-[#0c111b] py-0 pl-2 pr-6 font-mono text-[0.6875rem] font-semibold text-[#e2e8f0] [color-scheme:dark] focus:border-[#00e599] focus:outline-none"
                >
                  {ENGLISH_MONTH_NAMES.map((name, idx) => (
                    <option key={name} value={idx}>
                      {name}
                    </option>
                  ))}
                </select>
                <ChevronDown
                  className="pointer-events-none absolute right-1.5 top-1/2 size-3 -translate-y-1/2 text-[#9aa8bf]"
                  aria-hidden="true"
                />
              </div>

              <div className="relative w-[70px] shrink-0">
                <select
                  aria-label="Year"
                  value={viewYear}
                  onChange={(event) => setViewYear(Number(event.target.value))}
                  data-testid={`${testId}-year`}
                  style={{ backgroundImage: "none" }}
                  className="h-7 w-full cursor-pointer appearance-none rounded-md border border-[#292e3d] bg-[#0c111b] py-0 pl-2 pr-5 font-mono text-[0.6875rem] font-semibold text-[#e2e8f0] [color-scheme:dark] focus:border-[#00e599] focus:outline-none"
                >
                  {yearOptions.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
                <ChevronDown
                  className="pointer-events-none absolute right-1.5 top-1/2 size-3 -translate-y-1/2 text-[#9aa8bf]"
                  aria-hidden="true"
                />
              </div>
            </div>

            <button
              type="button"
              onClick={() => shiftMonth(1)}
              aria-label="Next month"
              data-testid={`${testId}-next-month`}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-[#292e3d] bg-[#0c111b] text-[#9aa8bf] transition-colors hover:border-[#39d5e0]/50 hover:text-white"
            >
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </button>
          </div>

          {/* Weekday Row */}
          <div className="grid grid-cols-7 gap-1 pb-1.5 text-center font-mono text-[0.6875rem] font-semibold uppercase text-[#8998b0]">
            {ENGLISH_WEEKDAY_SHORT.map((dayLabel) => (
              <span key={dayLabel}>{dayLabel}</span>
            ))}
          </div>

          {/* 42-Cell Grid */}
          <div className="grid grid-cols-7 gap-1">
            {gridCells.map((cell) => {
              const parts = parseIsoDateParts(cell.iso);
              const label = parts
                ? `${ENGLISH_MONTH_NAMES[parts.month - 1]} ${parts.day}, ${parts.year}`
                : cell.iso;
              const isSelected = value === cell.iso;
              const isToday = todayIso === cell.iso;

              return (
                <button
                  key={cell.iso}
                  type="button"
                  data-date={cell.iso}
                  aria-label={label}
                  aria-pressed={isSelected}
                  onClick={() => selectDate(cell.iso)}
                  className={cn(
                    "flex h-8 w-full items-center justify-center rounded-md font-mono text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]",
                    isSelected
                      ? "bg-[#16d99b] font-bold text-[#071b17]"
                      : cell.inCurrentMonth
                        ? "text-[#e2e8f0] hover:bg-[#1d2230]"
                        : "text-[#4f5d75] hover:bg-[#191e2b]",
                    !isSelected && isToday && "ring-1 ring-[#00e599]/50",
                  )}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>

          {/* Footer Actions */}
          <div className="mt-2.5 flex items-center justify-between border-t border-[#252d3d] pt-2.5">
            <button
              type="button"
              disabled={!value}
              onClick={() => selectDate("")}
              data-testid={`${testId}-clear`}
              className="rounded-md px-2 py-1 font-mono text-[0.6875rem] font-semibold text-[#9aa8bf] transition-colors hover:bg-[#1d2230] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => selectDate(todayIso)}
              data-testid={`${testId}-today`}
              className="rounded-md px-2 py-1 font-mono text-[0.6875rem] font-semibold text-[#00e599] transition-colors hover:bg-[#103c32]/70"
            >
              Today
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
