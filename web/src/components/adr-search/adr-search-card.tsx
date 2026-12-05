"use client";

import { ShieldCheck } from "lucide-react";
import {
  formatShortAdrId,
  formatShortDate,
  formatSimilarityPercent,
  getSimilarityTier,
} from "@/lib/adr-search-api";
import { cn } from "@/lib/utils";
import type { ADRSearchResultItem } from "@/types/adr-search";

interface ADRSearchCardProps {
  item: ADRSearchResultItem;
  projectName: string;
  variant: "ranked" | "catalog";
  onSelect: (item: ADRSearchResultItem) => void;
}

export function ADRSearchCard({
  item,
  projectName,
  variant,
  onSelect,
}: ADRSearchCardProps) {
  const similarityPct = formatSimilarityPercent(item.similarity);
  const similarityTier = getSimilarityTier(item.similarity);
  const shortAdrId = formatShortAdrId(item.id);
  const shortCommit = item.source_commit_sha
    ? item.source_commit_sha.slice(0, 7)
    : null;
  const approvedDate = formatShortDate(item.approved_at ?? item.created_at);

  const similarityBadgeClass =
    similarityTier === "high"
      ? "border-[#00e599]/45 bg-[#00e599]/15 text-[#00e599]"
      : similarityTier === "medium"
        ? "border-[#fbbf24]/45 bg-[#fbbf24]/15 text-[#fbbf24]"
        : "border-[#64748b]/40 bg-[#64748b]/15 text-[#cbd5e1]";

  const isTopMatch = variant === "ranked" && similarityTier === "high";

  return (
    <button
      type="button"
      onClick={() => onSelect(item)}
      data-testid={`adr-result-card-${item.id}`}
      className={cn(
        "group block w-full rounded-[8px] border bg-[#0f1422] text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]",
        variant === "ranked" ? "px-4 py-3.5" : "flex h-full flex-col p-4",
        isTopMatch
          ? "border-[#00e599]/35 hover:border-[#00e599]/65"
          : "border-[#1e2636] hover:border-[#38bdf8]/45",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {similarityPct && (
            <span
              data-testid={`adr-similarity-badge-${item.id}`}
              className={cn(
                "rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.03em]",
                similarityBadgeClass,
              )}
            >
              {similarityPct} match
            </span>
          )}
          <span className="rounded border border-[#94a3b8]/25 bg-[#94a3b8]/10 px-2 py-0.5 font-mono text-[10px] font-medium text-[#cbd5e1]">
            {shortAdrId}
          </span>
          {item.architecture_pattern && (
            <span className="rounded border border-[#38bdf8]/35 bg-[#38bdf8]/10 px-2 py-0.5 text-[10.5px] font-medium text-[#38bdf8]">
              {item.architecture_pattern}
            </span>
          )}
          <span
            className={cn(
              "rounded border px-2 py-0.5 font-mono text-[10px] font-medium",
              item.visibility === "GLOBAL"
                ? "border-[#a78bfa]/35 bg-[#a78bfa]/15 text-[#a78bfa]"
                : "border-[#64748b]/30 bg-[#64748b]/10 text-[#94a3b8]",
            )}
          >
            {item.visibility}
          </span>
          {variant === "ranked" && (
            <span className="inline-flex items-center gap-1 rounded border border-[#00e599]/25 bg-[#00e599]/[0.08] px-2 py-0.5 font-mono text-[10px] font-medium text-[#00e599]">
              <ShieldCheck className="size-3" aria-hidden="true" />
              <span>
                {item.redaction_count}{" "}
                {item.redaction_count === 1 ? "redaction" : "redactions"}
              </span>
            </span>
          )}
        </div>

        {variant === "ranked" && (
          <span className="font-mono text-[10.5px] text-[#64748b]">
            {shortCommit ? `commit ${shortCommit} · ` : ""}Approved{" "}
            {approvedDate}
          </span>
        )}
      </div>

      <h2 className="mt-2 text-[14px] font-semibold leading-[20px] text-[#f8fafc] transition-colors group-hover:text-[#00e599]">
        {item.title}
      </h2>

      <p className="mt-1.5 line-clamp-2 text-[12px] leading-[17px] text-[#94a3b8]">
        {item.decision_summary?.trim() ||
          "Approved tenant architecture decision record."}
      </p>

      <div
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 pt-2.5",
          variant === "catalog" && "mt-auto",
        )}
      >
        <span className="font-mono text-[10.5px] text-[#64748b]">
          {variant === "ranked"
            ? `Project: ${projectName} · Status: ${item.status.toUpperCase()} · ${item.sanitization_verified ? "Sanitization Verified" : "Pending"}`
            : `${projectName} · ${item.redaction_count} ${item.redaction_count === 1 ? "redaction" : "redactions"} · Approved ${approvedDate}`}
        </span>
        <span className="text-[11.5px] font-semibold text-[#00e599] transition-transform group-hover:translate-x-0.5">
          {variant === "ranked" ? "Inspect Full Decision →" : "Open Drawer →"}
        </span>
      </div>
    </button>
  );
}
