"use client";

import { ArrowLeftRight, FileCode2, ShieldCheck } from "lucide-react";
import type { ADRDiffLine } from "@/types/adr-governance";

interface ADRDiffViewerProps {
  diffLines: ADRDiffLine[];
  rawMarkdown?: string | null;
  sanitizedText: string;
}

function DiffLine({
  line,
  side,
}: {
  line: ADRDiffLine;
  side: "raw" | "sanitized";
}) {
  const isRemoved = line.line_type === "removed";
  const isAdded = line.line_type === "added";
  const isEqual = line.line_type === "equal";

  const content =
    side === "raw"
      ? line.raw_line
      : line.sanitized_line;

  const visible =
    isEqual || (side === "raw" && isRemoved) ||
    (side === "sanitized" && isAdded);

  if (!visible) {
    return (
      <div className="min-h-7 border-b border-[#252c3a] bg-[#171d29] px-3 py-1.5">
        <span className="text-[10px] text-[#596477]"> </span>
      </div>
    );
  }

  const background = isRemoved
    ? "bg-[rgba(248,113,113,0.10)]"
    : isAdded
      ? "bg-[rgba(0,229,153,0.09)]"
      : "bg-transparent";

  const textColor = isRemoved
    ? "text-[#fca5a5]"
    : isAdded
      ? "text-[#86efac]"
      : "text-[#aeb8c9]";

  const marker = isRemoved ? "−" : isAdded ? "+" : " ";

  return (
    <div
      className={`flex min-h-7 gap-3 border-b border-[#252c3a] px-3 py-1.5 ${background}`}
    >
      <span
        className={`w-3 shrink-0 select-none text-center font-mono text-[11px] ${textColor}`}
      >
        {marker}
      </span>

      <code className={`min-w-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-5 ${textColor}`}>
        {content ?? ""}
      </code>
    </div>
  );
}

function CodePanel({
  title,
  description,
  side,
  diffLines,
  fallbackText,
}: {
  title: string;
  description: string;
  side: "raw" | "sanitized";
  diffLines: ADRDiffLine[];
  fallbackText: string;
}) {
  const Icon = side === "raw" ? FileCode2 : ShieldCheck;

  const hasDiff = diffLines.length > 0;

  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-[#2a3242] bg-[#111722]">
      <div className="border-b border-[#2a3242] bg-[#1a2130] px-4 py-3">
        <div className="flex items-center gap-2">
          <Icon
            className={`h-4 w-4 ${
              side === "raw" ? "text-[#f59e0b]" : "text-[#00e599]"
            }`}
          />
          <h3 className="text-xs font-semibold text-[#e2e8f0]">
            {title}
          </h3>
        </div>
        <p className="mt-1 text-[10px] text-[#7c879d]">
          {description}
        </p>
      </div>

      <div className="max-h-[440px] min-h-[220px] overflow-auto">
        {hasDiff ? (
          diffLines.map((line, index) => (
            <DiffLine
              key={`${index}-${line.line_type}`}
              line={line}
              side={side}
            />
          ))
        ) : (
          <pre className="whitespace-pre-wrap break-words p-4 font-mono text-[11px] leading-6 text-[#aeb8c9]">
            {fallbackText || "No content available."}
          </pre>
        )}
      </div>
    </div>
  );
}

export function ADRDiffViewer({
  diffLines,
  rawMarkdown,
  sanitizedText,
}: ADRDiffViewerProps) {
  const removedCount = diffLines.filter(
    (line) => line.line_type === "removed"
  ).length;

  const addedCount = diffLines.filter(
    (line) => line.line_type === "added"
  ).length;

  return (
    <section className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <ArrowLeftRight className="h-4 w-4 text-[#00d9e5]" />
            <h2 className="text-sm font-semibold text-[#e2e8f0]">
              Side-by-Side Diff Review
            </h2>
          </div>
          <p className="mt-1 text-[11px] text-[#7c879d]">
            Compare original project content with its sanitized version.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[10px]">
          <span className="flex items-center gap-1.5 text-[#fca5a5]">
            <span className="h-2 w-2 rounded-sm bg-[#f87171]" />
            {removedCount} removed
          </span>
          <span className="flex items-center gap-1.5 text-[#86efac]">
            <span className="h-2 w-2 rounded-sm bg-[#00e599]" />
            {addedCount} added
          </span>
        </div>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-3 xl:grid-cols-2">
        <CodePanel
          title="RAW PROJECT TEXT"
          description="Original content from the source repository"
          side="raw"
          diffLines={diffLines}
          fallbackText={rawMarkdown ?? ""}
        />

        <CodePanel
          title="SANITIZED GENERAL PATTERN"
          description="Anonymized and generalized architectural decision"
          side="sanitized"
          diffLines={diffLines}
          fallbackText={sanitizedText}
        />
      </div>
    </section>
  );
}
