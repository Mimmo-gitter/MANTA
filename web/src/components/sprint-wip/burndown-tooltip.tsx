
"use client";

interface BurndownTooltipProps {
  active?: boolean;
  payload?: Array<{
    dataKey?: string;
    value?: number | null;
    payload?: {
      sprintDay?: number;
    };
  }>;
  label?: string | number;
}

export function BurndownTooltip({
  active,
  payload,
  label,
}: BurndownTooltipProps) {
  if (!active || !payload?.length) return null;

  const actual = payload.find(
    (item) => item.dataKey === "actual"
  )?.value;

  const ideal = payload.find(
    (item) => item.dataKey === "ideal"
  )?.value;

  const sprintDay = payload[0]?.payload?.sprintDay;

  if (ideal == null) return null;

  const hasActual = actual != null;
  const variance = hasActual ? actual - ideal : null;
  const variancePercent =
    variance !== null && ideal !== 0 ? (variance / ideal) * 100 : null;

  const isBehind = variance !== null && variance > 0;

  return (
    <div className="min-w-[210px] overflow-hidden rounded-xl border border-[#344156] bg-[#151c29] shadow-xl">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-[#29364a] bg-[#1d2737] px-3 py-2">
        <span className="font-mono text-[0.6875rem] font-semibold text-[#e2e8f0]">
          {label}
        </span>

        {sprintDay && (
          <span className="rounded bg-[#145b49] px-2 py-1 font-mono text-[0.6875rem] font-bold text-[#42e6b2]">
            DAY {sprintDay}
          </span>
        )}
      </div>

      {/* Values */}
      <div className="space-y-2 px-3 py-2.5">
        <div className="flex items-center justify-between gap-4">
          <span className="text-[0.6875rem] text-[#aab7c9]">
            Actual Remaining:
          </span>

          <span
            className={`font-mono text-[0.6875rem] font-semibold ${
              hasActual ? "text-[#42e6b2]" : "text-[#8290a6]"
            }`}
          >
            {hasActual ? `${actual} SP` : "Not recorded"}
          </span>
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="text-[0.6875rem] text-[#aab7c9]">
            Ideal Target:
          </span>

          <span className="font-mono text-[0.6875rem] text-[#dce5f0]">
            {ideal} SP
          </span>
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-[#29364a] pt-2">
          <span className="text-[0.6875rem] font-semibold text-[#aab7c9]">
            Variance:
          </span>

          {variance !== null ? (
            <span
              className={`font-mono text-[0.6875rem] font-bold ${
                isBehind ? "text-[#fb7185]" : "text-[#42e6b2]"
              }`}
            >
              {variance > 0 ? "+" : ""}
              {variance} SP
              {variancePercent !== null
                ? ` (${variance > 0 ? "+" : ""}${variancePercent.toFixed(1)}%)`
                : ""}
            </span>
          ) : (
            <span className="font-mono text-[0.6875rem] text-[#8290a6]">
              Not recorded
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
