"use client";

import { useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Filter,
  Loader2,
  ShieldCheck,
  XCircle,
} from "lucide-react";

import {
  useADRsQuery,
  useADRDiffQuery,
  useApproveADRMutation,
  useRejectADRMutation,
  usePublishGlobalADRMutation,
} from "@/hooks/use-adr-governance";
import { usePermissions } from "@/hooks/use-permissions";
import { ADRApproveModal } from "@/components/adr-governance/adr-approve-modal";
import { ADRRejectModal } from "@/components/adr-governance/adr-reject-modal";
import type {
  ADRDiffLine,
  ADRQueueItem,
  ADRDecisionResponse,
} from "@/types/adr-governance";
import { ADRGlobalPublishModal } from "@/components/adr-governance/adr-global-publish-modal";

import { ADRApprovalSuccessModal } from "@/components/adr-governance/adr-approval-success-modal";
import { ADRRejectionSuccessModal } from "@/components/adr-governance/adr-rejection-success-modal";

type DiffBlock = {
  kind: "unchanged" | "change";
  rawLines: ADRDiffLine[];
  sanitizedLines: ADRDiffLine[];
  changeIndex?: number;
};

type DiffSection = {
  title: string;
  blocks: DiffBlock[];
};

type ChangeLocation = {
  sectionIndex: number;
  changeIndex: number;
};

/**
 * Build sections while preserving the original diff order.
 * Consecutive removed/added lines are one change hunk, not separate changes.
 */
function buildDiffSections(lines: ADRDiffLine[]): DiffSection[] {
  const sections: DiffSection[] = [];
  let current: DiffSection = {
    title: "Context & Architecture Overview",
    blocks: [],
  };
  let nextChangeIndex = 0;

  const pushSection = () => {
    if (current.blocks.length > 0) sections.push(current);
  };

  for (const line of lines) {
    const raw = line.raw_line ?? "";
    const sanitized = line.sanitized_line ?? "";
    const heading =
      raw.match(/^#{1,4}\s+(.+)/)?.[1] ??
      sanitized.match(/^#{1,4}\s+(.+)/)?.[1];

    if (heading) {
      if (current.blocks.length > 0) {
        pushSection();
        current = {
          title: heading.replace(/\*\*/g, "").trim(),
          blocks: [],
        };
      } else {
        current.title = heading.replace(/\*\*/g, "").trim();
      }
    }

    if (line.line_type === "equal") {
      const last = current.blocks[current.blocks.length - 1];
      if (last?.kind === "unchanged") {
        last.rawLines.push(line);
        last.sanitizedLines.push(line);
      } else {
        current.blocks.push({
          kind: "unchanged",
          rawLines: [line],
          sanitizedLines: [line],
        });
      }
      continue;
    }

    const last = current.blocks[current.blocks.length - 1];
    const block =
      last?.kind === "change"
        ? last
        : {
            kind: "change" as const,
            rawLines: [],
            sanitizedLines: [],
            changeIndex: nextChangeIndex++,
          };

    if (last?.kind !== "change") current.blocks.push(block);

    if (line.line_type === "removed") block.rawLines.push(line);
    if (line.line_type === "added") block.sanitizedLines.push(line);
  }

  pushSection();
  return sections;
}

function getChangeLocations(sections: DiffSection[]): ChangeLocation[] {
  const locations: ChangeLocation[] = [];
  sections.forEach((section, sectionIndex) => {
    section.blocks.forEach((block) => {
      if (block.kind === "change" && block.changeIndex !== undefined) {
        locations.push({ sectionIndex, changeIndex: block.changeIndex });
      }
    });
  });
  return locations;
}

function UnchangedGroup({
  lines,
  side,
}: {
  lines: ADRDiffLine[];
  side: "raw" | "sanitized";
}) {
  const [expanded, setExpanded] = useState(false);

  const shouldCollapse = lines.length >= 3;
  const visibleLines = shouldCollapse && !expanded ? lines.slice(0, 1) : lines;

  return (
    <div>
      {visibleLines.map((line, index) => (
        <DiffLine key={index} line={line} side={side} />
      ))}

      {shouldCollapse && (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex w-full items-center justify-between border-y border-[#252d3d] bg-[#0d121c] px-3 py-2.5 text-left font-mono text-[11px] text-[#8993a7] hover:bg-[#151c29]"
        >
          <span>
            {expanded
              ? `Collapse ${lines.length - 1} unchanged lines`
              : `··· ${lines.length - 1} unchanged lines (click to expand) ···`}
          </span>
          <span>{expanded ? "COLLAPSE" : "EXPAND"}</span>
        </button>
      )}
    </div>
  );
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
  const content = side === "raw" ? line.raw_line : line.sanitized_line;

  return (
    <div
      className={`flex min-h-9 items-start gap-3 border-b border-[#202737] px-3 py-2 ${
        isRemoved
          ? "bg-[rgba(248,113,113,0.10)]"
          : isAdded
            ? "bg-[rgba(0,229,153,0.09)]"
            : "bg-[#0d121c]"
      }`}
    >
      <span
        className={`w-3 shrink-0 font-mono text-xs ${
          isRemoved
            ? "text-[#fca5a5]"
            : isAdded
              ? "text-[#65e6b6]"
              : "text-[#647084]"
        }`}
      >
        {isRemoved ? "−" : isAdded ? "+" : ""}
      </span>
      <code
        className={`min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-xs leading-5 ${
          isRemoved
            ? "text-[#fca5a5]"
            : isAdded
              ? "text-[#65e6b6]"
              : "text-[#cbd5e1]"
        }`}
      >
        {content ?? ""}
      </code>
      {line.line_type !== "equal" && (
        <span
          className={`shrink-0 rounded px-1.5 py-1 font-mono text-[10px] ${
            isRemoved
              ? "bg-[#30232c] text-[#e9a1a5]"
              : "bg-[#12382e] text-[#65e6b6]"
          }`}
        >
          {isRemoved ? "REMOVED" : "ADDED"}
        </span>
      )}
    </div>
  );
}

function DiffColumn({
  title,
  side,
  sections,
  activeSection,
  activeChange,
  showChangesOnly,
  filter,
  onSectionClick,
}: {
  title: string;
  side: "raw" | "sanitized";
  sections: DiffSection[];
  activeSection: number;
  activeChange: number | null;
  showChangesOnly: boolean;
  filter: string;
  onSectionClick: (index: number) => void;
}) {
  return (
    <section className="min-w-0 rounded-md border border-[#293344] bg-[#151b27] p-3">
      <header className="mb-4 flex min-h-11 items-center justify-between gap-2 border border-[#252d3d] bg-[#191f2c] px-3 py-2">
        <div className="flex items-center gap-2">
          <ShieldCheck
            className={`h-4 w-4 ${side === "raw" ? "text-[#f5b64b]" : "text-[#00d99a]"}`}
          />
          <h2 className="text-base font-semibold text-[#e2e8f0]">{title}</h2>
        </div>
        <span
          className={`shrink-0 px-2 py-1 font-mono text-[10px] ${
            side === "raw"
              ? "bg-[#292b32] text-[#d0b77d]"
              : "bg-[#10382e] text-[#65e6b6]"
          }`}
        >
          {side === "raw" ? "UNSANITIZED INPUT" : "SANITIZED VERSION"}
        </span>
      </header>

      <div className="space-y-3">
        {sections.map((section, sectionIndex) => {
          const isActiveSection = sectionIndex === activeSection;

          return (
            <article
              key={`${section.title}-${sectionIndex}`}
              id={`${side}-section-${sectionIndex}`}
              className="overflow-hidden border border-[#252d3d] bg-[#111722]"
            >
              <button
                type="button"
                onClick={() => onSectionClick(sectionIndex)}
                aria-pressed={isActiveSection}
                className={`flex w-full items-center justify-between gap-2 border-b border-[#252d3d] px-3 py-2.5 text-left transition-colors ${
                  isActiveSection
                    ? "bg-[#1b2930]"
                    : "bg-[#171e2a] hover:bg-[#1c2533]"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      isActiveSection ? "bg-[#00d99a]" : "bg-[#596477]"
                    }`}
                  />
                  <span className="truncate font-mono text-[11px] font-semibold tracking-[0.08em] text-[#b8c2d2]">
                    SECTION {sectionIndex + 1} · {section.title.toUpperCase()}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[#8993a7]">
                  {section.blocks.filter((block) => block.kind === "change")
                    .length
                    ? `${section.blocks.filter((block) => block.kind === "change").length} CHANGES`
                    : "UNMODIFIED"}
                </span>
              </button>

              <div>
                {section.blocks.map((block, blockIndex) => {
                  const lines =
                    side === "raw" ? block.rawLines : block.sanitizedLines;
                  const matchingLines = lines.filter((line) => {
                    if (showChangesOnly && block.kind === "unchanged")
                      return false;
                    if (!filter.trim()) return true;
                    const content =
                      side === "raw" ? line.raw_line : line.sanitized_line;
                    return (content ?? "")
                      .toLocaleLowerCase()
                      .includes(filter.trim().toLocaleLowerCase());
                  });

                  if (matchingLines.length === 0) {
                    if (block.kind === "unchanged" || filter.trim())
                      return null;
                    return (
                      <div
                        key={`change-${block.changeIndex}`}
                        id={`${side}-change-${block.changeIndex}`}
                        className="h-9 border-b border-[#202737] bg-[#0d121c]"
                      />
                    );
                  }

                  if (block.kind === "unchanged") {
                    return (
                      <UnchangedGroup
                        key={`unchanged-${blockIndex}`}
                        lines={matchingLines}
                        side={side}
                      />
                    );
                  }

                  const isActiveChange = block.changeIndex === activeChange;

                  return (
                    <div
                      key={`change-${block.changeIndex}`}
                      id={`${side}-change-${block.changeIndex}`}
                      className={`scroll-mt-24 ${
                        isActiveChange ? "ring-1 ring-inset ring-[#00d99a]" : ""
                      }`}
                    >
                      {matchingLines.length > 0 ? (
                        matchingLines.map((line, lineIndex) => (
                          <DiffLine key={lineIndex} line={line} side={side} />
                        ))
                      ) : (
                        <div className="px-3 py-3 text-xs text-[#647084]">
                          No corresponding lines.
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

export default function ADRDiffPage() {
  const router = useRouter();
  const params = useParams<{ adrId: string }>();
  const adrId = params.adrId;

  const { can } = usePermissions();
  const canSearch = can("SEARCH_ADR");
  const canApprove = can("APPROVE_ADR_TENANT_PRIVATE");
  const canPublishGlobal = can("PUBLISH_GLOBAL_ADR");

  const { data: adrData, isLoading: isAdrLoading } = useADRsQuery(
    { limit: 200 },
    canSearch,
  );
  const {
    data: diff,
    isLoading: isDiffLoading,
    error: diffError,
  } = useADRDiffQuery(adrId);

  const approveMutation = useApproveADRMutation();
  const rejectMutation = useRejectADRMutation();
  const publishGlobalMutation = usePublishGlobalADRMutation();

  const [activeChange, setActiveChange] = useState<number | null>(0);
  const [activeSection, setActiveSection] = useState(0);
  const [showChangesOnly, setShowChangesOnly] = useState(false);
  const [filter, setFilter] = useState("");
  const [approveOpen, setApproveOpen] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [approvalSuccessOpen, setApprovalSuccessOpen] = useState(false);
  const [rejectionSuccessOpen, setRejectionSuccessOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [globalPublishOpen, setGlobalPublishOpen] = useState(false);

  const item: ADRQueueItem | undefined = adrData?.items.find(
    (adr) => adr.id === adrId,
  );

  const sections = useMemo(
    () => buildDiffSections(diff?.diff_lines ?? []),
    [diff?.diff_lines],
  );
  const changeLocations = useMemo(
    () => getChangeLocations(sections),
    [sections],
  );
  const totalChanges = changeLocations.length;

  const redactionCategories = Object.entries(
    diff?.redaction_categories ?? {},
  ).filter(([, count]) => count > 0);

  const canPerformReview = canApprove && item?.status === "pending_review";
  const isSubmitting = approveMutation.isPending || rejectMutation.isPending;

  const isPublishing = publishGlobalMutation.isPending;

  const canPerformGlobalPublish =
    canPublishGlobal &&
    item?.status === "approved" &&
    item.sanitization_verified === true &&
    item.visibility !== "GLOBAL";

  function scrollToChange(changeIndex: number) {
    const location = changeLocations[changeIndex];
    if (!location) return;

    setActiveChange(changeIndex);
    setActiveSection(location.sectionIndex);

    requestAnimationFrame(() => {
      document
        .getElementById(`raw-change-${changeIndex}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
      document
        .getElementById(`sanitized-change-${changeIndex}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }

  function navigateChange(direction: -1 | 1) {
    if (totalChanges === 0) return;

    // If a section without changes is selected, Next starts at the first
    // change and Prev starts at the last one.
    const currentIndex =
      activeChange === null
        ? direction === 1
          ? -1
          : totalChanges
        : activeChange;

    const nextIndex = Math.max(
      0,
      Math.min(totalChanges - 1, currentIndex + direction),
    );

    scrollToChange(nextIndex);
  }

  function jumpToSection(sectionIndex: number) {
    setActiveSection(sectionIndex);

    const firstChange = changeLocations.findIndex(
      (location) => location.sectionIndex === sectionIndex,
    );

    // Section selection and change selection are separate:
    // select the section itself, and only select a change if this section has one.
    setActiveChange(firstChange >= 0 ? firstChange : null);

    requestAnimationFrame(() => {
      document
        .getElementById(`raw-section-${sectionIndex}`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
      document
        .getElementById(`sanitized-section-${sectionIndex}`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  async function handleApprove(
    rationale: string,
    sanitizationConfirmed: boolean,
  ) {
    if (!item) return;
    setActionError(null);

    try {
      await approveMutation.mutateAsync({
        adrId: item.id,
        data: {
          rationale,
          sanitization_confirmed: sanitizationConfirmed,
        },
      });

      setApproveOpen(false);
      setApprovalSuccessOpen(true);
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "Failed to approve ADR.",
      );
      setApproveOpen(false);
    }
  }

  async function handleReject(rationale: string) {
    if (!item) return;
    setActionError(null);

    try {
      await rejectMutation.mutateAsync({
        adrId: item.id,
        data: { rationale },
      });

      setRejectOpen(false);
      setRejectionSuccessOpen(true);
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "Failed to reject ADR.",
      );
      setRejectOpen(false);
    }
  }

  async function handlePublishGlobal(): Promise<ADRDecisionResponse> {
    if (!item) {
      throw new Error("ADR not found.");
    }

    setActionError(null);

    try {
      return await publishGlobalMutation.mutateAsync(item.id);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to publish ADR globally. Please try again.";

      setActionError(message);
      throw error;
    }
  }

  if (!canSearch) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center p-6 text-sm text-[#fca5a5]">
        You do not have permission to access ADR Governance.
      </div>
    );
  }

  if (isAdrLoading || isDiffLoading) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3">
        <Loader2 className="h-7 w-7 animate-spin text-[#00d9e5]" />
        <p className="text-xs text-[#8993a7]">Loading ADR comparison...</p>
      </div>
    );
  }

  if (!item || !diff || diffError) {
    return (
      <div className="space-y-4 p-6">
        <button
          type="button"
          onClick={() => router.push("/adr-governance")}
          className="flex items-center gap-2 text-xs text-[#aeb8c9] hover:text-white"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to ADR Review
        </button>
        <div className="border border-[#71343c] bg-[#2b1c25] p-4 text-xs text-[#fca5a5]">
          {diffError instanceof Error
            ? diffError.message
            : "ADR comparison could not be loaded."}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-full flex-col bg-[#111621] text-[#e2e8f0]">
      <main className="min-w-0 flex-1 space-y-4 p-4 sm:p-5 lg:p-6">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => router.push("/adr-governance")}
            className="inline-flex items-center gap-2 border border-[#30394b] bg-[#191f2c] px-3 py-2 text-xs text-[#cbd5e1] hover:bg-[#252d3d]"
          >
            <ArrowLeft className="h-3 w-3" />
            Back to ADR Review
          </button>
          <span className="font-mono text-[11px] tracking-[0.1em] text-[#8993a7]">
            GOVERNANCE ENGINE / ADR COMPLIANCE &amp; REVIEW /
            <span className="text-[#55d9cf]"> SIDE-BY-SIDE DIFF VIEWER</span>
          </span>
          <span className="ml-auto rounded bg-[#382c20] px-2 py-1 font-mono text-[11px] font-semibold text-[#f5b64b]">
            ● {item.status.replace(/_/g, " ").toUpperCase()}
          </span>
        </div>

        <header>
          <h1 className="text-xl font-semibold tracking-tight text-[#e2e8f0] sm:text-2xl">
            {item.title || "Architectural Decision Record"}
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="border border-[#30394b] bg-[#191f2c] px-2 py-1 font-mono text-[11px] text-[#b8c2d2]">
              ▣ {item.repository_name ?? "Repository unavailable"}
              {item.file_path ? ` / ${item.file_path}` : ""}
            </span>
            <span className="border border-[#30394b] bg-[#191f2c] px-2 py-1 font-mono text-[11px] text-[#b8c2d2]">
              ◈ Detected Categories: {redactionCategories.length}
            </span>
            <span className="border border-[#30394b] bg-[#191f2c] px-2 py-1 font-mono text-[11px] text-[#65e6b6]">
              ◈ PII Masking: Microsoft Presidio
            </span>
            <span className="border border-[#30394b] bg-[#191f2c] px-2 py-1 font-mono text-[11px] text-[#61dce4]">
              ◉ LLM Generalization
            </span>
          </div>
        </header>

        {actionError && (
          <div className="border border-[#71343c] bg-[#2b1c25] p-3 text-xs text-[#fca5a5]">
            {actionError}
          </div>
        )}

        <section className="space-y-3 border border-[#293344] bg-[#191f2c] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => navigateChange(-1)}
              disabled={
                (activeChange !== null && activeChange <= 0) ||
                totalChanges === 0
              }
              className="flex items-center gap-1 border border-[#30394b] px-3 py-2 text-xs text-[#cbd5e1] hover:bg-[#252d3d] disabled:opacity-40"
            >
              <ArrowLeft className="h-3 w-3" /> Prev
            </button>
            <button
              type="button"
              onClick={() => navigateChange(1)}
              disabled={
                (activeChange !== null && activeChange >= totalChanges - 1) ||
                totalChanges === 0
              }
              className="flex items-center gap-1 border border-[#30394b] px-3 py-2 text-xs text-[#cbd5e1] hover:bg-[#252d3d] disabled:opacity-40"
            >
              Next <ArrowRight className="h-3 w-3" />
            </button>
            <span className="flex items-center gap-2 border border-[#30394b] bg-[#0d121c] px-3 py-2 font-mono text-xs text-[#d1d9e6]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#00d99a]" />
              Change{" "}
              {totalChanges && activeChange !== null
                ? activeChange + 1
                : 0} of {totalChanges}
              {totalChanges > 0 ? ` (Section ${activeSection + 1})` : ""}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-2 font-mono text-[11px] text-[#8993a7]">
              JUMP TO:
            </span>
            {sections.map((section, index) => (
              <button
                key={`${section.title}-${index}`}
                type="button"
                onClick={() => jumpToSection(index)}
                aria-pressed={activeSection === index}
                className={`border px-3 py-2 font-mono text-[11px] transition-colors ${
                  activeSection === index
                    ? "border-[#28765f] bg-[#10382e] text-[#65e6b6]"
                    : "border-[#30394b] bg-[#111722] text-[#aeb8c9] hover:bg-[#252d3d]"
                }`}
              >
                {activeSection === index ? "● " : ""}
                Sec {index + 1}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-[#293344] pt-3">
            <button
              type="button"
              onClick={() => setShowChangesOnly(false)}
              className={`h-12 shrink-0 px-3 py-2 font-mono text-[11px] ${
                !showChangesOnly
                  ? "bg-[#075b46] text-[#65e6b6]"
                  : "bg-[#111722] text-[#8993a7]"
              }`}
            >
              Show All
            </button>
            <button
              type="button"
              onClick={() => setShowChangesOnly(true)}
              className={`h-12 shrink-0 px-3 py-2 font-mono text-[11px] ${
                showChangesOnly
                  ? "bg-[#075b46] text-[#65e6b6]"
                  : "bg-[#111722] text-[#8993a7]"
              }`}
            >
              Show Changes Only
            </button>
            <label className="flex min-w-[170px] flex-1 items-center gap-2 border border-[#30394b] bg-[#0d121c] px-3 py-2">
              <Filter className="h-3 w-3 text-[#8993a7]" />
              <input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Filter diff tokens..."
                className="min-w-0 flex-1 bg-transparent font-mono text-xs text-[#e2e8f0] outline-none placeholder:text-[#657087]"
              />
            </label>
          </div>
        </section>

        <div className="grid min-w-0 grid-cols-1 gap-3 xl:grid-cols-2">
          <DiffColumn
            title="Original ADR"
            side="raw"
            sections={sections}
            activeSection={activeSection}
            activeChange={activeChange}
            showChangesOnly={showChangesOnly}
            filter={filter}
            onSectionClick={jumpToSection}
          />
          <DiffColumn
            title="Sanitized ADR"
            side="sanitized"
            sections={sections}
            activeSection={activeSection}
            activeChange={activeChange}
            showChangesOnly={showChangesOnly}
            filter={filter}
            onSectionClick={jumpToSection}
          />
        </div>

        <section className="border border-[#293344] bg-[#191f2c] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-2 font-mono text-[11px] font-semibold text-[#8993a7]">
              ☷ MASKING SUMMARY:
            </span>
            {redactionCategories.map(([category, count]) => (
              <span
                key={category}
                className="flex items-center gap-1.5 bg-[#0d121c] px-2 py-1.5 font-mono text-[11px] text-[#b8c2d2]"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-[#00d99a]" />
                {category.replace(/_/g, " ")}:{" "}
                <span className="font-semibold text-[#65e6b6]">{count}</span>
              </span>
            ))}
            <span className="bg-[#0d121c] px-2 py-1.5 font-mono text-[11px] text-[#b8c2d2]">
              Total: {item.redaction_count} detected categories
            </span>
          </div>
        </section>

        <footer className="flex flex-wrap items-center justify-end gap-2 border border-[#293344] bg-[#191f2c] p-3">
          {canPerformReview ? (
            <>
              <button
                type="button"
                onClick={() => setRejectOpen(true)}
                disabled={isSubmitting}
                className="flex items-center gap-2 border border-[#71343c] bg-[#2b1c25] px-4 py-2.5 text-xs font-semibold text-[#fca5a5] hover:bg-[#43232d] disabled:opacity-40"
              >
                <XCircle className="h-4 w-4" /> Reject ADR
              </button>

              <button
                type="button"
                onClick={() => setApproveOpen(true)}
                disabled={isSubmitting}
                className="flex items-center gap-2 bg-[#00d99a] px-4 py-2.5 text-xs font-semibold text-[#071b17] hover:bg-[#20efb0] disabled:opacity-40"
              >
                <CheckCircle2 className="h-4 w-4" /> Approve ADR
              </button>
            </>
          ) : canPerformGlobalPublish ? (
            <button
              type="button"
              onClick={() => setGlobalPublishOpen(true)}
              disabled={isPublishing}
              className="flex items-center gap-2 bg-[#00d99a] px-4 py-2.5 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#20efb0] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isPublishing ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Publishing...
                </>
              ) : (
                <>
                  <ShieldCheck className="h-4 w-4" />
                  Publish as GLOBAL
                </>
              )}
            </button>
          ) : item.visibility === "GLOBAL" ? (
            <span className="flex items-center gap-2 text-xs font-semibold text-[#00e599]">
              <CheckCircle2 className="h-4 w-4" />
              Published Globally
            </span>
          ) : (
            <span className="text-[10px] text-[#8993a7]">
              No actions available for this ADR.
            </span>
          )}
        </footer>
      </main>

      {approveOpen && (
        <ADRApproveModal
          open={approveOpen}
          adrId={item.id}
          adrTitle={item.title}
          isSubmitting={approveMutation.isPending}
          onClose={() => setApproveOpen(false)}
          onConfirm={handleApprove}
        />
      )}
      {rejectOpen && (
        <ADRRejectModal
          open={rejectOpen}
          adrTitle={item.title}
          adrId={item.id}
          isSubmitting={rejectMutation.isPending}
          onClose={() => setRejectOpen(false)}
          onConfirm={handleReject}
        />
      )}
      <ADRApprovalSuccessModal
        open={approvalSuccessOpen}
        adrId={item.id}
        onReturn={() => router.push("/adr-governance")}
      />

      <ADRRejectionSuccessModal
        open={rejectionSuccessOpen}
        adrId={item.id}
        onReturn={() => router.push("/adr-governance")}
      />

      {canPerformGlobalPublish && (
        <ADRGlobalPublishModal
          open={globalPublishOpen}
          item={item}
          isPublishing={isPublishing}
          sanitizationLogs={diff.sanitization_logs ?? null}
          canPublishGlobal={canPublishGlobal}
          onClose={() => setGlobalPublishOpen(false)}
          onDone={() => {
            setGlobalPublishOpen(false);
            router.push("/adr-governance");
          }}
          onConfirm={handlePublishGlobal}
        />
      )}
    </div>
  );
}
