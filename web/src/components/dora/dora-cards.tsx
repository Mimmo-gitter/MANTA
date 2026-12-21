"use client";

/**
 * Presentational components for the Delivery Analytics (DORA) dashboard:
 * page header and filters, tier badge, gauge, metric card, trend chart card
 * (Recharts), deployment signal card, state panels, and loading skeleton.
 * Props only; no data fetching in this file.
 */
import React, { useEffect, useId, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  Activity,
  BellOff,
  Info,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Minus,
  Network,
  RefreshCw,
  LoaderCircle,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { cn } from "@/lib/utils";
import {
  ACCENT_COLORS,
  DORA_METRIC_META,
  findGapRuns,
  formatLongDate,
  formatNumber,
  formatRelativeTime,
  formatShortDate,
  formatValueWithUnit,
  gapBand,
  hasAnyValue,
  signalLabel,
  toChartRows,
  unitLabel,
  unitSuffix,
  type ChartRow,
} from "@/lib/dora/dora-utils";
import {
  DORA_TIMEFRAMES,
  type DoraEmptyVariant,
  type DoraGauge,
  type DoraMetricViewModel,
  type DoraSignalState,
  type DoraSyncStatus,
  type DoraTier,
  type DoraTimeframe,
  type DoraTrendViewModel,
  type DoraUnit,
  type DoraVerification,
} from "@/types/dora";

// ==========================================================================
// Page header and filters
// ==========================================================================

const VERIFICATION_UI = {
  verified: {
    label: "DORA VERIFIED",
    className:
      "border-[rgba(0,229,153,0.3)] bg-[rgba(0,229,153,0.1)] text-[#00e599]",
    dot: "bg-[#00e599]",
  },
  unverified: {
    label: "UNVERIFIED",
    className:
      "border-[rgba(251,191,36,0.3)] bg-[rgba(251,191,36,0.08)] text-[#fbbf24]",
    dot: "bg-[#fbbf24]",
  },
  unavailable: {
    label: "VERIFICATION UNAVAILABLE",
    className: "border-[#252b3b] bg-[#161b26] text-[#7c839b]",
    dot: "bg-[#4a5168]",
  },
} as const;

export function DoraPageHeader({
  verification,
}: {
  verification: DoraVerification;
}) {
  const ui = VERIFICATION_UI[verification.status];

  return (
    <header className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-[1.5rem] font-semibold leading-[2rem] tracking-[-0.4px] text-[#e2e8f0]">
          Delivery Analytics
        </h1>

        {verification.status !== "unavailable" && (
          <span
            data-testid="dora-verification"
            data-status={verification.status}
            title={verification.detail ?? undefined}
            className={cn(
              "inline-flex items-center gap-[6px] rounded-full border px-[10px] py-[3px] font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em]",
              ui.className,
            )}
          >
            <span
              className={cn("size-[6px] rounded-full", ui.dot)}
              aria-hidden="true"
            />
            {ui.label}
          </span>
        )}
      </div>

      <p className="text-[0.8125rem] text-[#7c839b]">
        Engineering delivery performance, architectural velocity, and DORA
        telemetry benchmarks.
      </p>
    </header>
  );
}

export interface ProjectOption {
  id: string;
  name: string;
  repoCount: number;
}

export interface DataStatus {
  label: string;
  tone: "ok" | "muted" | "warn" | "error";
}

const STATUS_TONE: Record<DataStatus["tone"], string> = {
  ok: "text-[#a4a8b8]",
  muted: "text-[#7c839b]",
  warn: "text-[#fbbf24]",
  error: "text-[#ff6b6b]",
};

interface DoraFiltersProps {
  projects: ProjectOption[];
  selectedProjectId: string | null;
  onProjectChange: (projectId: string) => void;
  timeframe: DoraTimeframe;
  onTimeframeChange: (timeframe: DoraTimeframe) => void;
  dataStatus: DataStatus;
}

const LABEL =
  "font-mono text-[0.6875rem] font-medium uppercase tracking-[0.08em] text-[#7c839b]";

export function DoraFilters({
  projects,
  selectedProjectId,
  onProjectChange,
  timeframe,
  onTimeframeChange,
  dataStatus,
}: DoraFiltersProps) {
  const selected = projects.find((p) => p.id === selectedProjectId) ?? null;
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!projectMenuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (
        projectMenuRef.current &&
        !projectMenuRef.current.contains(event.target as Node)
      ) {
        setProjectMenuOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setProjectMenuOpen(false);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [projectMenuOpen]);

  return (
    <div
      data-testid="dora-filters"
      className="flex flex-col gap-3 rounded-[12px] border border-[#1f2433] bg-[#131822] px-3 py-3 sm:px-4 lg:flex-row lg:flex-wrap lg:items-center lg:justify-between lg:gap-x-8"
    >
      <div className="flex w-full min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3 lg:w-auto">
        <label htmlFor="dora-project-select" className={cn(LABEL, "shrink-0")}>
          Project
        </label>
        <div
          ref={projectMenuRef}
          className="relative w-full min-w-0 sm:w-[300px] sm:flex-initial"
        >
          <button
            type="button"
            id="dora-project-select"
            data-testid="dora-project-select"
            aria-haspopup="listbox"
            aria-expanded={projectMenuOpen}
            onClick={() => setProjectMenuOpen((open) => !open)}
            className="flex h-[44px] w-full min-w-0 items-center gap-2.5 overflow-hidden rounded-[10px] border border-[#252b3b] bg-[#131822] px-3 text-left transition-colors hover:border-[#374151] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#22d3ee]"
          >
            <Network
              className="size-[16px] shrink-0 text-[#22d3ee]"
              aria-hidden="true"
            />

            <span className="min-w-0 flex-1 truncate text-[0.75rem] font-medium text-[#e2e8f0]">
              {selected?.name ?? "Select project"}
            </span>

            <span className="shrink-0 whitespace-nowrap rounded-[5px] bg-[#1b2933] px-2 py-1 font-mono text-[0.6875rem] font-semibold text-[#22d3ee]">
              {selected?.repoCount ?? 0} repos
            </span>

            <ChevronDown
              className={cn(
                "size-[15px] shrink-0 text-[#7c839b] transition-transform",
                projectMenuOpen && "rotate-180",
              )}
              aria-hidden="true"
            />
          </button>

          {projectMenuOpen && (
            <div
              role="listbox"
              aria-labelledby="dora-project-select"
              className="absolute left-0 top-[calc(100%+6px)] z-50 max-h-72 w-full min-w-[220px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-[10px] border border-[#252b3b] bg-[#161b26] p-1 shadow-[0_12px_32px_rgba(0,0,0,0.45)]"
            >
              {projects.map((project) => {
                const isSelected = project.id === selectedProjectId;

                return (
                  <button
                    key={project.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => {
                      onProjectChange(project.id);
                      setProjectMenuOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-[7px] px-3 py-2.5 text-left transition-colors",
                      isSelected
                        ? "bg-[rgba(34,211,238,0.09)]"
                        : "hover:bg-[#1f2433]",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate text-[0.75rem] font-medium text-[#e2e8f0]">
                      {project.name}
                    </span>

                    <span className="shrink-0 whitespace-nowrap rounded-[5px] bg-[#1b2933] px-2 py-1 font-mono text-[0.6875rem] text-[#22d3ee]">
                      {project.repoCount} repos
                    </span>

                    {isSelected && (
                      <span className="size-[6px] shrink-0 rounded-full bg-[#22d3ee]" />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <span id="dora-timeframe-label" className={LABEL}>
          Timeframe
        </span>
        <div
          role="group"
          aria-labelledby="dora-timeframe-label"
          className="flex rounded-[8px] border border-[#252b3b] bg-[#0f131d] p-[3px]"
        >
          {DORA_TIMEFRAMES.map((days) => {
            const active = days === timeframe;
            return (
              <button
                key={days}
                type="button"
                data-testid={`dora-timeframe-${days}d`}
                aria-pressed={active}
                onClick={() => onTimeframeChange(days)}
                className={cn(
                  "h-[28px] rounded-[6px] px-3 font-mono text-[0.6875rem] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
                  active
                    ? "bg-[#00e599] text-[#0f131d]"
                    : "text-[#a4a8b8] hover:text-[#e2e8f0]",
                )}
              >
                {days}d
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
        <span className={LABEL}>Data status</span>
        <span
          data-testid="dora-data-status"
          role="status"
          className={cn(
            "inline-flex min-h-[34px] max-w-full items-center gap-2 rounded-[8px] border border-[#252b3b] bg-[#0f131d] px-3 py-1.5 font-mono text-[0.6875rem]",
            STATUS_TONE[dataStatus.tone],
          )}
        >
          <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{dataStatus.label}</span>
        </span>
      </div>
    </div>
  );
}

// ==========================================================================
// Tier badge
// ==========================================================================

/** Colors are presentation only; the tier itself is always backend-provided. */
export const TIER_COLORS: Record<DoraTier, string> = {
  elite: "#00e599",
  high: "#22d3ee",
  medium: "#fbbf24",
  low: "#ff4d4d",
};

const TIER_CLASSES: Record<DoraTier, string> = {
  elite: "bg-[#00e599] text-[#0f131d]",
  high: "bg-[#22d3ee] text-[#0f131d]",
  medium: "bg-[#fbbf24] text-[#0f131d]",
  low: "bg-[#ff4d4d] text-[#0f131d]",
};

export function TierBadge({ tier }: { tier: DoraTier }) {
  return (
    <span
      data-testid="dora-tier-badge"
      className={cn(
        "inline-flex shrink-0 items-center rounded-[4px] px-[7px] py-[3px] font-mono text-[0.6875rem] font-semibold uppercase leading-none tracking-[0.06em]",
        TIER_CLASSES[tier],
      )}
    >
      {tier}
    </span>
  );
}

// ==========================================================================
// Gauge (presentational)
// ==========================================================================

const CX = 60;
const CY = 58;
const R = 46;
const START_ANGLE = 210;
const SWEEP = 240;

function polar(angleDeg: number, radius = R) {
  const rad = (angleDeg * Math.PI) / 180;
  return { x: CX + radius * Math.cos(rad), y: CY - radius * Math.sin(rad) };
}

function arcPath(fromFraction: number, toFraction: number): string {
  const p0 = polar(START_ANGLE - SWEEP * fromFraction);
  const p1 = polar(START_ANGLE - SWEEP * toFraction);
  const large = SWEEP * (toFraction - fromFraction) > 180 ? 1 : 0;
  return `M ${p0.x} ${p0.y} A ${R} ${R} 0 ${large} 1 ${p1.x} ${p1.y}`;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

interface DoraGaugeProps {
  value: number;
  gauge: DoraGauge;
  color: string;
  ariaLabel: string;
}

/**
 * Purely presentational. The range (min/max), thresholds and labels all come from
 * the backend; if the range is invalid nothing is drawn.
 */
export function DoraGaugeChart({
  value,
  gauge,
  color,
  ariaLabel,
}: DoraGaugeProps) {
  const span = gauge.max - gauge.min;
  if (!Number.isFinite(span) || span <= 0) return null;

  const fraction = clamp01((value - gauge.min) / span);

  return (
    <div
      data-testid="dora-gauge"
      role="img"
      aria-label={ariaLabel}
      className="relative mx-auto h-[92px] w-[120px] shrink-0"
    >
      <svg viewBox="0 0 120 92" className="size-full" aria-hidden="true">
        <path
          d={arcPath(0, 1)}
          fill="none"
          stroke="#1f2433"
          strokeWidth={8}
          strokeLinecap="round"
        />
        {fraction > 0 && (
          <path
            d={arcPath(0, fraction)}
            fill="none"
            stroke={color}
            strokeWidth={8}
            strokeLinecap="round"
            style={{ filter: `drop-shadow(0 0 4px ${color}66)` }}
          />
        )}
        {gauge.thresholds.map((t, i) => {
          const f = clamp01((t.value - gauge.min) / span);
          const angle = START_ANGLE - SWEEP * f;
          const a = polar(angle, R - 8);
          const b = polar(angle, R + 5);
          return (
            <line
              key={`${t.value}-${i}`}
              x1={a.x}
              y1={a.y}
              x2={b.x}
              y2={b.y}
              stroke="#7c839b"
              strokeWidth={1}
              opacity={0.8}
            />
          );
        })}
      </svg>
      {(gauge.label || gauge.caption) && (
        <div className="pointer-events-none absolute inset-x-0 top-[40px] flex flex-col items-center gap-[2px]">
          {gauge.label && (
            <span
              className="font-mono text-[0.6875rem] font-semibold uppercase leading-none tracking-[0.05em]"
              style={{ color }}
            >
              {gauge.label}
            </span>
          )}
          {gauge.caption && (
            <span className="font-mono text-[0.6875rem] leading-none text-[#7c839b]">
              {gauge.caption}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// ==========================================================================
// Metric card
// ==========================================================================

const FALLBACK_COLOR = "#22d3ee";

const EMPTY_MESSAGES: Record<DoraEmptyVariant, string> = {
  not_configured: "Deployment signal not configured",
  awaiting_telemetry: "No telemetry received yet",
  no_data: "No data available for this period",
};

function Comparison({ metric }: { metric: DoraMetricViewModel }) {
  const { comparison, value, unit } = metric;
  if (!comparison || value === null) return null;

  const delta = value - comparison.previousValue;
  const percent =
    comparison.previousValue !== 0
      ? Math.abs((delta / comparison.previousValue) * 100)
      : null;
  const color =
    comparison.sentiment === "improved"
      ? "text-[#00e599]"
      : comparison.sentiment === "regressed"
        ? "text-[#ff6b6b]"
        : "text-[#7c839b]";
  const Icon = delta > 0 ? ArrowUp : delta < 0 ? ArrowDown : Minus;

  return (
    <div
      data-testid="dora-comparison"
      className={cn(
        "flex shrink-0 items-start gap-1 font-mono text-[0.6875rem] font-semibold leading-[0.875rem]",
        color,
      )}
    >
      <Icon className="mt-px size-3 shrink-0" aria-hidden="true" />
      <span className="text-right">
        {delta === 0 ? (
          "No change"
        ) : (
          <>
            {formatNumber(Math.abs(delta))}
            {unitSuffix(unit)}
            {percent !== null && ` (${formatNumber(percent, 0)}%)`}
          </>
        )}
        {comparison.periodLabel && (
          <span className="block font-normal text-[#7c839b]">
            {comparison.periodLabel}
          </span>
        )}
      </span>
    </div>
  );
}

export function MetricCard({
  metric,
  emptyVariant,
}: {
  metric: DoraMetricViewModel;
  emptyVariant: DoraEmptyVariant;
}) {
  const meta = DORA_METRIC_META[metric.id];
  const hasValue = metric.value !== null;
  const color = metric.tier ? TIER_COLORS[metric.tier] : FALLBACK_COLOR;

  return (
    <article
      data-testid={`dora-metric-card-${metric.id}`}
      aria-label={meta.title}
      className="flex min-w-0 flex-col gap-4 rounded-[12px] border border-[#1f2433] bg-[#161b26] p-5 shadow-[0px_1px_2px_rgba(0,0,0,0.2)]"
    >
      <div className="flex items-start justify-between gap-3">
        <h3 className="max-w-[140px] text-[0.8125rem] font-medium leading-[1.125rem] text-[#cbd5e1]">
          {metric.id === "change_failure_rate" ? (
            <>
              Change Failure
              <br />
              Rate
            </>
          ) : (
            meta.title
          )}
        </h3>
        {hasValue && metric.tier ? (
          <TierBadge tier={metric.tier} />
        ) : !hasValue && metric.unavailableLabel ? (
          <span className="inline-flex shrink-0 items-center rounded-[4px] border border-[#252b3b] px-[7px] py-[3px] font-mono text-[0.6875rem] font-semibold uppercase leading-none tracking-[0.06em] text-[#7c839b]">
            {metric.unavailableLabel}
          </span>
        ) : null}
      </div>

      {hasValue ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 items-baseline gap-2">
              <span
                data-testid="dora-metric-value"
                className="font-mono text-[2.25rem] font-medium leading-[2.5rem] tracking-[-0.02em] text-[#e2e8f0]"
              >
                {formatNumber(
                  metric.value as number,
                  metric.id === "mttr" ? 2 : 1,
                )}
              </span>
              <span className="text-[0.8125rem] text-[#7c839b]">
                {unitLabel(metric.unit)}
              </span>
            </div>
            <Comparison metric={metric} />
          </div>

          {metric.gauge && (
            <DoraGaugeChart
              value={metric.value as number}
              gauge={metric.gauge}
              color={color}
              ariaLabel={`${meta.title} gauge`}
            />
          )}
        </>
      ) : (
        <div data-testid="dora-metric-no-data" className="flex flex-col gap-2">
          <span className="font-mono text-[1.75rem] font-medium leading-[2.5rem] text-[#405748]">
            No data
          </span>
          <div className="flex items-start gap-3 rounded-[8px] border border-dashed border-[#29372f] bg-[#171d25] px-3 py-2 text-[0.6875rem] leading-[1rem] text-[#aebdb3]">
            <Info
              className="mt-0.5 size-4 shrink-0 text-[#84968a]"
              aria-hidden="true"
            />
            <p>
              {emptyVariant === "not_configured"
                ? "No telemetry data available yet."
                : (metric.unavailableReason ??
                  (metric.id === "lead_time"
                    ? "No verified commit-to-deployment data is available yet."
                    : metric.id === "deployment_frequency"
                      ? "No verified production deployment events have been received."
                      : metric.id === "change_failure_rate"
                        ? "No deployment outcomes or confirmed incident records are available."
                        : "Service restoration signals are not available for this project."))}
            </p>
          </div>
        </div>
      )}

      <p
        className={cn(
          "mt-auto text-[0.75rem] leading-[1.0625rem]",
          hasValue ? "text-[#a4a8b8]" : "text-[#657468]",
        )}
      >
        {hasValue
          ? meta.description
          : metric.id === "lead_time"
            ? "Awaiting verified production deployments and commit timestamps."
            : metric.id === "deployment_frequency"
              ? "Awaiting successful production deployment events."
              : metric.id === "change_failure_rate"
                ? "Awaiting deployment outcomes and confirmed incident records."
                : "Awaiting incident detection and verified service restoration signals."}
      </p>
    </article>
  );
}

// ==========================================================================
// Trend chart card
// ==========================================================================

const AXIS_TICK = { fill: "#7c839b", fontSize: 10 } as const;
const GRID_STROKE = "rgba(124,131,155,0.14)";

interface TooltipContentProps {
  active?: boolean;
  payload?: ReadonlyArray<{ payload?: ChartRow }>;
  unit: DoraUnit;
}

function TrendTooltip({ active, payload, unit }: TooltipContentProps) {
  if (!active || !payload || payload.length === 0) return null;
  const row = payload[0]?.payload;
  if (!row) return null;
  return (
    <div className="rounded-[8px] border border-[#252b3b] bg-[#0f131d] px-3 py-2 shadow-lg">
      <p className="font-mono text-[0.6875rem] text-[#7c839b]">
        {formatLongDate(row.date)}
      </p>
      <p className="font-mono text-[0.75rem] font-semibold text-[#e2e8f0]">
        {row.value === null ? "No data" : formatValueWithUnit(row.value, unit)}
      </p>
      {row.note && (
        <p className="mt-0.5 font-mono text-[0.6875rem] text-[#7c839b]">
          {row.note}
        </p>
      )}
    </div>
  );
}

const EMPTY_COPY: Record<DoraEmptyVariant, { badge: string; message: string }> =
  {
    not_configured: {
      badge: "PENDING CONFIGURATION",
      message:
        "No telemetry data available yet. DORA metrics will appear once a verified production deployment signal is configured and events are received.",
    },
    awaiting_telemetry: {
      badge: "AWAITING TELEMETRY",
      message:
        "A deployment signal is configured, but no telemetry has been received for the selected timeframe yet.",
    },
    no_data: {
      badge: "NO DATA",
      message:
        "No data is available for this metric in the selected timeframe.",
    },
  };

export function TrendChartCard({
  trend,
  emptyVariant,
}: {
  trend: DoraTrendViewModel;
  emptyVariant: DoraEmptyVariant;
}) {
  const meta = DORA_METRIC_META[trend.id];
  const color = ACCENT_COLORS[meta.accent];
  const gradientId = `dora-grad-${useId().replace(/:/g, "")}`;

  const hasData = hasAnyValue(trend.points);
  const rows = toChartRows(trend.points);
  const scale = meta.chartKind === "bar" ? "band" : "point";
  const gapAreas = findGapRuns(trend.points).map((run) => {
    const { x1, x2 } = gapBand(rows, run, scale);
    return (
      <ReferenceArea
        key={`gap-${run.startIndex}`}
        x1={x1}
        x2={x2}
        fill="#0f131d"
        fillOpacity={0.9}
        stroke="rgba(124,131,155,0.25)"
        strokeDasharray="3 3"
        label={
          run.endIndex > run.startIndex
            ? {
                value: "No data",
                position: "center",
                fill: "#7c839b",
                fontSize: 10,
              }
            : undefined
        }
      />
    );
  });

  const threshold = trend.threshold;
  const thresholdLine = threshold ? (
    <ReferenceLine
      key="threshold"
      y={threshold.value}
      stroke="#ff4d4d"
      strokeDasharray="4 4"
      label={
        threshold.label
          ? {
              value: threshold.label,
              position: "insideTopRight",
              dy: -4,
              fill: "#ff6b6b",
              fontSize: 10,
            }
          : undefined
      }
    />
  ) : null;

  const suffix = unitSuffix(trend.unit);
  const yDomain: [number, (dataMax: number) => number] = [
    0,
    (dataMax: number) => {
      const thresholdVal = threshold?.value ?? 0;
      const ceiling = Math.max(dataMax, thresholdVal);
      if (thresholdVal > 0 && ceiling <= thresholdVal * 1.15) {
        return Math.ceil(thresholdVal * 1.25);
      }
      return ceiling;
    },
  ];

  const axes = [
    <CartesianGrid key="grid" stroke={GRID_STROKE} vertical={false} />,
    <XAxis
      key="x"
      dataKey="date"
      tickFormatter={formatShortDate}
      tick={AXIS_TICK}
      axisLine={false}
      tickLine={false}
      minTickGap={28}
      interval="preserveStartEnd"
    />,
    <YAxis
      key="y"
      width={40}
      tick={AXIS_TICK}
      axisLine={false}
      tickLine={false}
      tickCount={4}
      domain={yDomain}
      tickFormatter={(v: number) => `${v}${suffix}`}
    />,
    <Tooltip
      key="tip"
      content={<TrendTooltip unit={trend.unit} />}
      cursor={
        meta.chartKind === "bar"
          ? { fill: "rgba(255,255,255,0.03)" }
          : { stroke: "#3b4257" }
      }
    />,
  ];
  const margin = { top: 8, right: 8, bottom: 0, left: 0 };
  const dot = { r: 2.5, fill: color, strokeWidth: 0 };

  return (
    <section
      data-testid={`dora-trend-card-${trend.id}`}
      aria-label={`${meta.chartTitle} daily trend`}
      className="flex min-w-0 flex-col gap-4 rounded-[12px] border border-[#1f2433] bg-[#161b26] p-5"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[0.9375rem] font-medium leading-[1.25rem] text-[#e2e8f0]">
            {meta.chartTitle}
          </h3>
          <p className="mt-0.5 font-mono text-[0.6875rem] leading-[0.875rem] text-[#7c839b]">
            {hasData
              ? (trend.subtitle ?? "Daily trend")
              : trend.id === "lead_time"
                ? "Daily Average Trend"
                : trend.id === "deployment_frequency"
                  ? "No production deployment events received"
                  : "No incident data received"}
          </p>
        </div>
        {hasData && trend.targetLabel ? (
          <span className="shrink-0 rounded-[4px] border border-[#252b3b] bg-[#131822] px-2 py-[3px] font-mono text-[0.6875rem] uppercase text-[#22d3ee]">
            {trend.targetLabel}
          </span>
        ) : !hasData ? (
          <span className="shrink-0 rounded-[4px] border border-[#29372f] bg-[#1b241f] px-2 py-[3px] font-mono text-[0.6875rem] uppercase tracking-[0.05em] text-[#84968a]">
            {EMPTY_COPY[emptyVariant].badge}
          </span>
        ) : null}
      </header>

      {hasData ? (
        <div
          role="img"
          aria-label={`${meta.chartTitle} chart over ${trend.points.length} days`}
          className="h-[240px] w-full min-w-0 2xl:h-[300px] 4xl:h-[360px]"
        >
          <ResponsiveContainer width="100%" height="100%">
            {meta.chartKind === "bar" ? (
              <BarChart data={rows} margin={margin}>
                {axes}
                {gapAreas}
                {thresholdLine}
                <Bar
                  dataKey="value"
                  fill={color}
                  radius={[2, 2, 0, 0]}
                  maxBarSize={18}
                  isAnimationActive={false}
                />
              </BarChart>
            ) : meta.chartKind === "area" ? (
              <AreaChart data={rows} margin={margin}>
                <defs>
                  <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={color} stopOpacity={0.28} />
                    <stop offset="100%" stopColor={color} stopOpacity={0} />
                  </linearGradient>
                </defs>
                {axes}
                {gapAreas}
                {thresholdLine}
                <Area
                  type="linear"
                  dataKey="value"
                  stroke={color}
                  strokeWidth={2}
                  fill={`url(#${gradientId})`}
                  connectNulls={false}
                  dot={dot}
                  isAnimationActive={false}
                />
              </AreaChart>
            ) : (
              <LineChart data={rows} margin={margin}>
                {axes}
                {gapAreas}
                {thresholdLine}
                <Line
                  type="linear"
                  dataKey="value"
                  stroke={color}
                  strokeWidth={2}
                  strokeDasharray="4 3"
                  connectNulls={false}
                  dot={{ ...dot, r: 3 }}
                  isAnimationActive={false}
                />
              </LineChart>
            )}
          </ResponsiveContainer>
        </div>
      ) : (
        <div
          data-testid="dora-trend-empty"
          className={cn(
            "flex min-h-[240px] flex-col items-center justify-center gap-3 rounded-[10px] border border-dashed border-[#29372f] bg-[#10141e] px-6 text-center 2xl:min-h-[300px] 4xl:min-h-[360px]",
          )}
        >
          <div className="flex size-[36px] items-center justify-center rounded-full bg-[#1b202b]">
            <LoaderCircle
              className="size-4 text-[#657468]"
              aria-hidden="true"
            />
          </div>
          <p className="max-w-[360px] text-[0.75rem] leading-[1.125rem] text-[#c0c6d2]">
            {emptyVariant === "not_configured"
              ? "No telemetry data available yet."
              : trend.id === "mttr"
                ? "Insufficient incident or restoration data for the selected timeframe."
                : (trend.emptyReason ?? EMPTY_COPY[emptyVariant].message)}
          </p>
          <p className="max-w-[420px] text-[0.6875rem] leading-[1rem] text-[#87918b]">
            {emptyVariant === "not_configured"
              ? "DORA metrics will appear once a verified production deployment signal is configured and events are received."
              : trend.id === "mttr"
                ? "Daily MTTR calculations and resolution trend lines will automatically render once verified service restoration signals are detected from monitoring integrations."
                : "DORA metrics will appear once verified production deployment and related engineering signals have been received."}
          </p>
        </div>
      )}
    </section>
  );
}

// ==========================================================================
// Deployment signal card
// ==========================================================================

const SYNC_TEXT: Record<DoraSyncStatus, { text: string; dot: string }> = {
  healthy: { text: "Sync healthy", dot: "bg-[#00e599]" },
  delayed: { text: "Sync delayed", dot: "bg-[#fbbf24]" },
  failing: { text: "Sync failing", dot: "bg-[#ff4d4d]" },
  never_synced: { text: "Never synced", dot: "bg-[#7c839b]" },
};

interface DeploymentSignalCardProps {
  state: DoraSignalState;
  canConfigure: boolean;
  projectSlug: string;
  nowMs: number;
  onRetry: () => void;
}

const SHELL =
  "flex flex-col gap-3 rounded-[12px] border border-[#1f2433] bg-[#161b26] px-4 py-3 md:flex-row md:items-center md:gap-4";

export function DeploymentSignalCard({
  state,
  canConfigure,
  projectSlug,
  nowMs,
  onRetry,
}: DeploymentSignalCardProps) {
  if (state.status === "loading") {
    return (
      <section
        data-testid="dora-signal-loading"
        aria-busy="true"
        className={cn(SHELL, "animate-pulse")}
      >
        <div className="h-[48px] w-full max-w-[480px] rounded-[8px] bg-[#1f2433]" />
        <div className="h-[32px] w-[128px] rounded-[6px] bg-[#1f2433]" />
      </section>
    );
  }

  if (state.status === "error") {
    return (
      <section data-testid="dora-signal-error" className={cn(SHELL, "flex-wrap")}>
        <div className="flex min-w-0 items-center gap-3">
          <ShieldAlert className="size-5 text-[#ff6b6b]" aria-hidden="true" />
          <div>
            <p className="font-mono text-[0.8125rem] font-semibold text-[#e2e8f0]">
              Unable to load deployment signal
            </p>
            <p className="text-[0.75rem] text-[#7c839b]">{state.message}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRetry}
          className="h-[32px] rounded-[6px] border border-[#252b3b] bg-[#1f2433] px-3 text-[0.75rem] font-medium text-[#e2e8f0] hover:border-[#374151] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
        >
          Retry
        </button>
      </section>
    );
  }

  const { signal } = state;
  const sync = signal.sync;
  const syncMeta = sync?.status ? SYNC_TEXT[sync.status] : null;
  const lastSynced = sync?.lastSyncedAt
    ? formatRelativeTime(sync.lastSyncedAt, nowMs)
    : null;

  return (
    <section
      data-testid="dora-signal-card"
      data-configured={signal.configured}
      aria-label="Authoritative deployment signal"
      className={SHELL}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="flex size-[36px] shrink-0 items-center justify-center rounded-[8px] border border-[#252b3b] bg-[#0f131d]">
          {signal.configured ? (
            <ShieldCheck className="size-5 text-[#00e599]" aria-hidden="true" />
          ) : (
            <ShieldAlert className="size-5 text-[#7c839b]" aria-hidden="true" />
          )}
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "rounded-[4px] px-[7px] py-[3px] font-mono text-[0.6875rem] font-semibold uppercase leading-none tracking-[0.06em]",
                signal.configured
                  ? "bg-[#00e599] text-[#0f131d]"
                  : "border border-[#4a4a36] bg-[#27271f] text-[#d6b84f]",
              )}
            >
              {signal.configured ? "Configured" : "Pending configuration"}
            </span>
            <h3 className="font-mono text-[0.875rem] font-semibold text-[#e2e8f0]">
              {signal.configured
                ? `${signalLabel(signal.type)} - Configured`
                : "Awaiting Deployment Integration"}
            </h3>
          </div>
          <p className="mt-1 max-w-[560px] text-[0.6875rem] leading-[0.9375rem] text-[#a4a8b8]">
            {signal.configured
              ? "Production deployments are verified using the project's authoritative deployment signal. Merges to main alone are not counted as deployments."
              : "No verified production deployment signal has been bound to this project. Connect GitHub Deployments, ArgoCD, or the Direct Deployment API to initiate zero-trust DORA telemetry calculation."}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-4 sm:shrink-0 sm:gap-5">
        {signal.configured ? (
          (syncMeta || lastSynced || sync?.detail) && (
            <div
              data-testid="dora-signal-sync"
              className="flex flex-col items-end gap-1"
            >
              {syncMeta && (
                <span className="flex items-center gap-2 font-mono text-[0.6875rem] text-[#cbd5e1]">
                  <span
                    className={cn("size-[6px] rounded-full", syncMeta.dot)}
                    aria-hidden="true"
                  />
                  {syncMeta.text}
                </span>
              )}
              {lastSynced && (
                <span className="font-mono text-[0.6875rem] text-[#7c839b]">
                  Last sync {lastSynced}
                </span>
              )}
              {sync?.detail && (
                <span className="font-mono text-[0.6875rem] text-[#7c839b]">
                  {sync.detail}
                </span>
              )}
            </div>
          )
        ) : (
          <div
            data-testid="dora-signal-sync"
            className="flex flex-col gap-1 md:items-end"
          >
            <span className="flex items-center gap-2 font-mono text-[0.6875rem] text-[#d6b84f]">
              <span
                className="size-[6px] rounded-full bg-[#d6b84f]"
                aria-hidden="true"
              />
              Awaiting Webhook Handshake
            </span>
            <span className="font-mono text-[0.6875rem] text-[#7c839b]">
              Zero-Trust Attestation Pending
            </span>
          </div>
        )}
        {canConfigure ? (
          <Link
            href={`/projects/${encodeURIComponent(projectSlug)}/settings?tab=deployment-signal`}
            data-testid="dora-configure-signals"
            className="inline-flex h-[32px] shrink-0 items-center whitespace-nowrap rounded-[6px] bg-[#00e599] px-3 text-[0.6875rem] font-semibold text-[#0f131d] transition hover:brightness-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
          >
            Configure signals
          </Link>
        ) : (
          <p className="max-w-[240px] text-[0.6875rem] leading-[1rem] text-[#7c839b] md:text-right">
            Ask a workspace administrator to configure the deployment signal.
          </p>
        )}
      </div>
    </section>
  );
}

// ==========================================================================
// State panels
// ==========================================================================

type Tone = "neutral" | "warning" | "error";

const TONE_CLASSES: Record<Tone, string> = {
  neutral: "border-[#252b3b] bg-[#161b26] text-[#7c839b]",
  warning:
    "border-[rgba(251,191,36,0.3)] bg-[rgba(251,191,36,0.08)] text-[#fbbf24]",
  error:
    "border-[rgba(239,68,68,0.25)] bg-[rgba(239,68,68,0.1)] text-[#ff6b6b]",
};

export function DoraStatePanel({
  icon,
  title,
  message,
  tone = "neutral",
  children,
  testId,
}: {
  icon: ReactNode;
  title: string;
  message: string;
  tone?: Tone;
  children?: ReactNode;
  testId: string;
}) {
  return (
    <section
      data-testid={testId}
      className="flex min-h-[320px] w-full items-center justify-center rounded-[12px] border border-[#1f2433] bg-[#161b26] p-8"
    >
      <div className="flex max-w-[460px] flex-col items-center gap-3 text-center">
        <div
          className={cn(
            "flex size-[44px] items-center justify-center rounded-full border",
            TONE_CLASSES[tone],
          )}
        >
          {icon}
        </div>
        <h2 className="text-[1rem] font-semibold text-[#e2e8f0]">{title}</h2>
        <p className="text-[0.8125rem] leading-[1.25rem] text-[#7c839b]">{message}</p>
        {children}
      </div>
    </section>
  );
}

// ==========================================================================
// Loading skeleton
// ==========================================================================

export function DoraSkeleton() {
  return (
    <div
      data-testid="dora-loading-state"
      aria-busy="true"
      aria-label="Loading delivery analytics"
      className="flex flex-col gap-6 animate-pulse"
    >
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        {[1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className="flex h-[280px] flex-col gap-4 rounded-[12px] border border-[#1f2433] bg-[#161b26] p-5"
          >
            <div className="h-[14px] w-[120px] rounded-[4px] bg-[#1f2433]" />
            <div className="h-[36px] w-[96px] rounded-[6px] bg-[#1f2433]" />
            <div className="mx-auto h-[92px] w-[120px] rounded-full bg-[rgba(31,36,51,0.6)]" />
            <div className="h-[12px] w-full rounded-[4px] bg-[rgba(31,36,51,0.5)]" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {[1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className="h-[320px] rounded-[12px] border border-[#1f2433] bg-[#161b26] p-5"
          >
            <div className="h-[16px] w-[180px] rounded-[4px] bg-[#1f2433]" />
            <div className="mt-6 h-[220px] rounded-[8px] bg-[rgba(31,36,51,0.4)]" />
          </div>
        ))}
      </div>
    </div>
  );
}
