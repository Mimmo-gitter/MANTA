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
        "group block w-full rounded-lg border bg-[#191e2b] text-left transition-colors hover:bg-[#202636] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]",
        variant === "ranked" ? "px-5 py-4" : "flex h-full flex-col p-5",
        isTopMatch
          ? "border-[#00e599]/40 hover:border-[#00e599]/70"
          : "border-[#252d3d] hover:border-[#36d5df]/45",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {similarityPct && (
            <span
              data-testid={`adr-similarity-badge-${item.id}`}
              className={cn(
                "rounded border px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.03em]",
                similarityBadgeClass,
              )}
            >
              {similarityPct} match
            </span>
          )}
          <span className="rounded border border-[#16444c] bg-[#12313a] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-[#36d5df]">
            {shortAdrId}
          </span>
          {item.architecture_pattern && (
            <span className="rounded border border-[#39d5e0]/35 bg-[#39d5e0]/10 px-2 py-0.5 text-[0.6875rem] font-medium text-[#39d5e0]">
              {item.architecture_pattern}
            </span>
          )}
          <span
            className={cn(
              "rounded border px-2 py-0.5 font-mono text-[0.6875rem] font-medium",
              item.visibility === "GLOBAL"
                ? "border-[#a78bfa]/35 bg-[#a78bfa]/15 text-[#a78bfa]"
                : "border-[#293651] bg-[#182033] text-[#9aa8bf]",
            )}
          >
            {item.visibility}
          </span>
          {variant === "ranked" && (
            <span className="inline-flex items-center gap-1 rounded border border-[#103c32] bg-[#103c32]/70 px-2 py-0.5 font-mono text-[0.6875rem] font-medium text-[#00e599]">
              <ShieldCheck className="size-3" aria-hidden="true" />
              <span>
                {item.redaction_count}{" "}
                {item.redaction_count === 1 ? "redaction" : "redactions"}
              </span>
            </span>
          )}
        </div>

        {variant === "ranked" && (
          <span className="font-mono text-[0.6875rem] text-[#929bad]">
            {shortCommit ? `commit ${shortCommit} · ` : ""}Approved{" "}
            {approvedDate}
          </span>
        )}
      </div>

      <h2 className="mt-2.5 text-[0.875rem] font-semibold leading-[1.25rem] text-[#e1e6f0] transition-colors group-hover:text-[#00e599]">
        {item.title}
      </h2>

      <p className="mt-1.5 line-clamp-2 text-[0.75rem] leading-[1.0625rem] text-[#a0aabc]">
        {item.decision_summary?.trim() ||
          "Approved tenant architecture decision record."}
      </p>

      <div
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 pt-3",
          variant === "catalog" && "mt-auto",
        )}
      >
        <span className="font-mono text-[0.6875rem] text-[#929bad]">
          {variant === "ranked"
            ? `Project: ${projectName} · Status: ${item.status.toUpperCase()} · ${item.sanitization_verified ? "Sanitization Verified" : "Pending"}`
            : `${projectName} · ${item.redaction_count} ${item.redaction_count === 1 ? "redaction" : "redactions"} · Approved ${approvedDate}`}
        </span>
        <span className="text-[0.71875rem] font-semibold text-[#00e599] transition-transform group-hover:translate-x-0.5">
          {variant === "ranked" ? "Inspect Full Decision →" : "Open Drawer →"}
        </span>
      </div>
    </button>
  );
}
