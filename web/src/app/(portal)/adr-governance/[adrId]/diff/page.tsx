"use client";

import { useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Search,
  Loader2,
  ShieldCheck,
  XCircle,
} from "lucide-react";

import {
  useADRDiffQuery,
  useApproveADRMutation,
  useRejectADRMutation,
  usePublishGlobalADRMutation,
} from "@/hooks/use-adr-governance";
import "./diff-viewer.css";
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

type DiffFilter = "added" | "removed" | "modified";

function sectionChangeType(section: DiffSection): DiffFilter | null {
  const changes = section.blocks.filter((block) => block.kind === "change");
  if (!changes.length) return null;
  const added = changes.some((block) => block.sanitizedLines.length > 0);
  const removed = changes.some((block) => block.rawLines.length > 0);
  return added && removed ? "modified" : added ? "added" : "removed";
}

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
          className="flex w-full items-center justify-between border-y border-[#252d3d] bg-[#0d121c] px-3 py-2.5 text-left font-mono text-[0.6875rem] text-[#8993a7] hover:bg-[#151c29]"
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
      className={`flex min-h-9 items-start gap-3 rounded border px-3 py-2 ${
        isRemoved
          ? "border-[#4E222A] bg-[#241318]"
          : isAdded
            ? "border-[#144938] bg-[#0B241E]"
            : "border-[#263449] bg-[#0B1120]"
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
        className={`min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-[0.8125rem] leading-[1.3125rem] ${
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
          className={`shrink-0 rounded px-1.5 py-1 font-mono text-[0.6875rem] ${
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

function DiffBlockCell({
  block,
  blockIndex,
  side,
  activeChange,
  showChangesOnly,
  filter,
}: {
  block: DiffBlock;
  blockIndex: number;
  side: "raw" | "sanitized";
  activeChange: number | null;
  showChangesOnly: boolean;
  filter: string;
}) {
  const lines = side === "raw" ? block.rawLines : block.sanitizedLines;
  const matchingLines = lines.filter((line) => {
    if (showChangesOnly && block.kind === "unchanged") return false;
    if (!filter.trim()) return true;
    const content = side === "raw" ? line.raw_line : line.sanitized_line;
    return (content ?? "")
      .toLocaleLowerCase()
      .includes(filter.trim().toLocaleLowerCase());
  });
  const isActiveChange = block.changeIndex === activeChange;
  const cellId =
    block.changeIndex === undefined
      ? undefined
      : `${side}-change-${block.changeIndex}`;

  return (
    <div
      id={cellId}
      className={`min-w-0 ${isActiveChange ? "rounded ring-1 ring-inset ring-[#10B981]" : ""}`}
    >
      {block.kind === "unchanged" ? (
        matchingLines.length ? (
          <UnchangedGroup lines={matchingLines} side={side} />
        ) : null
      ) : matchingLines.length ? (
        matchingLines.map((line, lineIndex) => (
          <DiffLine
            key={`${blockIndex}-${lineIndex}`}
            line={line}
            side={side}
          />
        ))
      ) : (
        <div className="flex min-h-9 items-center rounded border border-[#263449] bg-[#0B1120] px-3 py-2 font-mono text-xs text-[#64748B]">
          {filter.trim()
            ? "No matching content."
            : "No corresponding lines in this version."}
        </div>
      )}
    </div>
  );
}

function DiffSectionRow({
  section,
  sectionIndex,
  activeSection,
  activeChange,
  showChangesOnly,
  filter,
  typeFilters,
  mobileView,
  onSectionClick,
}: {
  section: DiffSection;
  sectionIndex: number;
  activeSection: number;
  activeChange: number | null;
  showChangesOnly: boolean;
  filter: string;
  typeFilters: DiffFilter[];
  mobileView: "both" | "raw" | "sanitized";
  onSectionClick: (index: number) => void;
}) {
  const isActiveSection = sectionIndex === activeSection;
  const changeCount = section.blocks.filter(
    (block) => block.kind === "change",
  ).length;
  const heading = (side: "raw" | "sanitized") => (
    <button
      type="button"
      onClick={() => onSectionClick(sectionIndex)}
      aria-pressed={isActiveSection}
      className={`flex min-h-[42px] w-full items-center justify-between gap-2 border-b border-[#263449] bg-[#182235] px-4 py-2.5 text-left transition-colors ${isActiveSection ? "shadow-[inset_3px_0_0_#10B981]" : "hover:bg-[#202c40]"}`}
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate font-label text-xs font-semibold text-[#F1F5F9]">
          Section {sectionIndex + 1} · {section.title}
        </span>
      </span>
      <span className="shrink-0 font-mono text-xs text-[#94A3B8]">
        {changeCount
          ? `${changeCount} ${changeCount === 1 ? "change" : "changes"}`
          : "Unmodified"}
      </span>
      <span className="sr-only">
        {side === "raw" ? "Original" : "Sanitized"}
      </span>
    </button>
  );

  return (
    <section
      id={`diff-section-${sectionIndex}`}
      data-section-index={sectionIndex}
      className="scroll-mt-[112px] grid min-w-0 grid-cols-1 items-stretch gap-x-6 gap-y-1.5 lg:grid-cols-2"
    >
      <article
        className={`min-w-0 overflow-hidden rounded-lg border border-[#263449] bg-[#111827] ${mobileView === "sanitized" ? "hidden lg:block" : ""}`}
        aria-label={`Original section ${sectionIndex + 1}: ${section.title}`}
      >
        {heading("raw")}
      </article>
      <article
        className={`min-w-0 overflow-hidden rounded-lg border border-[#263449] bg-[#111827] ${mobileView === "raw" ? "hidden lg:block" : ""}`}
        aria-label={`Sanitized section ${sectionIndex + 1}: ${section.title}`}
      >
        {heading("sanitized")}
      </article>
      {section.blocks.map((block, blockIndex) => {
        const blockType: DiffFilter =
          block.rawLines.length && block.sanitizedLines.length
            ? "modified"
            : block.rawLines.length
              ? "removed"
              : "added";
        if (block.kind === "change" && !typeFilters.includes(blockType))
          return null;
        if (block.kind === "unchanged" && showChangesOnly) return null;
        const rowId =
          block.changeIndex === undefined
            ? `section-${sectionIndex}-context-${blockIndex}`
            : `diff-change-${block.changeIndex}`;
        return (
          <div
            key={rowId}
            id={rowId}
            className="scroll-mt-[112px] col-span-1 grid min-w-0 grid-cols-1 items-stretch gap-x-6 gap-y-1.5 lg:col-span-2 lg:grid-cols-2"
          >
            <div
              className={`min-w-0 px-3 py-0.5 ${mobileView === "sanitized" ? "hidden lg:block" : "block"}`}
            >
              <DiffBlockCell
                block={block}
                blockIndex={blockIndex}
                side="raw"
                activeChange={activeChange}
                showChangesOnly={showChangesOnly}
                filter={filter}
              />
            </div>
            <div
              className={`min-w-0 px-3 py-0.5 ${mobileView === "raw" ? "hidden lg:block" : "block"}`}
            >
              <DiffBlockCell
                block={block}
                blockIndex={blockIndex}
                side="sanitized"
                activeChange={activeChange}
                showChangesOnly={showChangesOnly}
                filter={filter}
              />
            </div>
          </div>
        );
      })}
    </section>
  );
}

export default function ADRDiffPage() {
  const router = useRouter();
  const params = useParams<{ adrId: string }>();
  const adrId = useMemo(() => {
    try {
      return decodeURIComponent(params.adrId);
    } catch {
      return params.adrId;
    }
  }, [params.adrId]);

  const { can } = usePermissions();
  const canSearch = can("SEARCH_ADR");
  const canApprove = can("APPROVE_ADR_TENANT_PRIVATE");
  const canPublishGlobal = can("PUBLISH_GLOBAL_ADR");

  const {
    data: diff,
    isLoading: isDiffLoading,
    error: diffError,
  } = useADRDiffQuery(canSearch ? adrId : null);

  const approveMutation = useApproveADRMutation();
  const rejectMutation = useRejectADRMutation();
  const publishGlobalMutation = usePublishGlobalADRMutation();

  const [activeChange, setActiveChange] = useState<number | null>(0);
  const [activeSection, setActiveSection] = useState(0);
  const [showChangesOnly, setShowChangesOnly] = useState(false);
  const [filter, setFilter] = useState("");
  const [typeFilters, setTypeFilters] = useState<DiffFilter[]>([
    "added",
    "removed",
    "modified",
  ]);
  const [mobileView, setMobileView] = useState<"both" | "raw" | "sanitized">(
    "both",
  );
  const [approveOpen, setApproveOpen] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [approvalSuccessOpen, setApprovalSuccessOpen] = useState(false);
  const [rejectionSuccessOpen, setRejectionSuccessOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [globalPublishOpen, setGlobalPublishOpen] = useState(false);

  const item: ADRQueueItem | undefined = diff;

  const sections = useMemo(
    () => buildDiffSections(diff?.diff_lines ?? []),
    [diff?.diff_lines],
  );
  const changeLocations = useMemo(
    () => getChangeLocations(sections),
    [sections],
  );
  const totalChanges = changeLocations.length;

  const visibleChangeIndexes = useMemo(
    () =>
      changeLocations
        .map((location) => location.changeIndex)
        .filter((changeIndex) => {
          const block = sections
            .flatMap((section) => section.blocks)
            .find((candidate) => candidate.changeIndex === changeIndex);
          if (!block) return false;
          const kind: DiffFilter =
            block.rawLines.length && block.sanitizedLines.length
              ? "modified"
              : block.rawLines.length
                ? "removed"
                : "added";
          if (!typeFilters.includes(kind)) return false;
          if (!filter.trim()) return true;
          return [...block.rawLines, ...block.sanitizedLines].some((line) =>
            `${line.raw_line ?? ""} ${line.sanitized_line ?? ""}`
              .toLocaleLowerCase()
              .includes(filter.trim().toLocaleLowerCase()),
          );
        }),
    [changeLocations, filter, sections, typeFilters],
  );

  useEffect(() => {
    if (!sections.length) return;

    const scrollContainer = document.getElementById("main-content");

    const updateActiveSection = () => {
      const containerTop = scrollContainer?.getBoundingClientRect().top ?? 0;
      const offset = containerTop + 116;
      let nextSection = 0;

      sections.forEach((_, index) => {
        const row = document.getElementById(`diff-section-${index}`);

        if (row && row.getBoundingClientRect().top <= offset) {
          nextSection = index;
        }
      });

      setActiveSection((current) =>
        current === nextSection ? current : nextSection,
      );
    };

    setActiveSection(0);

    const frame = requestAnimationFrame(() => {
      updateActiveSection();
    });

    const scrollTarget: EventTarget = scrollContainer ?? window;
    scrollTarget.addEventListener("scroll", updateActiveSection, {
      passive: true,
    });
    window.addEventListener("resize", updateActiveSection);

    return () => {
      cancelAnimationFrame(frame);
      scrollTarget.removeEventListener("scroll", updateActiveSection);
      window.removeEventListener("resize", updateActiveSection);
    };
  }, [sections]);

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
        .getElementById(`diff-change-${changeIndex}`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  const activeVisiblePosition =
    activeChange === null ? -1 : visibleChangeIndexes.indexOf(activeChange);

  function navigateChange(direction: -1 | 1) {
    if (visibleChangeIndexes.length === 0) return;

    // If no change or a filtered-out change is selected, Next starts at the first
    // visible change and Prev starts at the last one.
    const nextPosition =
      activeVisiblePosition === -1
        ? direction === 1
          ? 0
          : visibleChangeIndexes.length - 1
        : Math.max(
            0,
            Math.min(
              visibleChangeIndexes.length - 1,
              activeVisiblePosition + direction,
            ),
          );
    scrollToChange(visibleChangeIndexes[nextPosition]);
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
        .getElementById(`diff-section-${sectionIndex}`)
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  async function handleApprove(
    rationale: string,
    sanitizationConfirmed: boolean,
  ) {
    if (!item) return;
    setApproveError(null);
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
      setApproveError(
        error instanceof Error ? error.message : "Failed to approve ADR.",
      );
    }
  }

  async function handleReject(rationale: string) {
    if (!item) return;
    setRejectError(null);
    setActionError(null);

    try {
      await rejectMutation.mutateAsync({
        adrId: item.id,
        data: { rationale },
      });

      setRejectOpen(false);
      setRejectionSuccessOpen(true);
    } catch (error) {
      setRejectError(
        error instanceof Error ? error.message : "Failed to reject ADR.",
      );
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

  if (isDiffLoading) {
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
    <div className="adr-diff-viewer min-h-full bg-[#0B1120] text-[#F1F5F9]">
      <header className="border-b border-[#263449] bg-[#111827] px-4 py-3 shadow-lg shadow-black/10 sm:px-6">
        <div className="mx-auto flex max-w-[1440px] flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono text-[0.6875rem] tracking-[0.1em] text-[#8993a7]">
              GOVERNANCE ENGINE / ADR COMPLIANCE &amp; REVIEW /{" "}
              <span className="text-[#22D3EE]">DIFF VIEWER</span>
            </span>

            <button
              type="button"
              onClick={() => router.push("/adr-governance")}
              className="ml-auto inline-flex shrink-0 items-center rounded-lg border border-[#3b4659] bg-[#151e2d] px-4 py-2 text-xs font-medium text-[#cbd5e1] transition-all hover:border-[#64748b] hover:bg-[#202c40] hover:text-white"
            >
              <ArrowLeft className="h-3 w-3" />
              Back to ADR Review
            </button>
          </div>

          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">
              {item.title || "Architectural Decision Record"}
            </h1>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <span className="max-w-full break-all rounded-lg border border-[#263449] bg-[#0B1120] px-3 py-2 font-mono text-[0.6875rem] text-[#b8c2d2]">
                ▣ {item.repository_name ?? "Repository unavailable"}
                {item.file_path ? ` / ${item.file_path}` : ""}
              </span>

              <span className="inline-flex shrink-0 items-center rounded-lg border border-[#263449] bg-[#0B1120] px-3 py-2 text-xs text-[#94A3B8]">
                Diff summary
                <b className="ml-2 text-emerald-300">
                  +
                  {
                    diff.diff_lines.filter((line) => line.line_type === "added")
                      .length
                  }
                </b>
                <span className="ml-2 text-rose-300">
                  −
                  {
                    diff.diff_lines.filter(
                      (line) => line.line_type === "removed",
                    ).length
                  }
                </span>
                <span className="ml-2 text-[#F1F5F9]">
                  {totalChanges} changes
                </span>
              </span>
            </div>
          </div>
        </div>
      </header>

      {actionError && (
        <div className="border border-[#71343c] bg-[#2b1c25] p-3 text-xs text-[#fca5a5]">
          {actionError}
        </div>
      )}

      <section className="sticky top-0 z-30 border-b border-[#263449] bg-[#182235]/95 px-4 py-2 shadow-md shadow-black/20 backdrop-blur sm:px-6">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => navigateChange(-1)}
              disabled={
                visibleChangeIndexes.length === 0 || activeVisiblePosition === 0
              }
              className="inline-flex h-10 min-h-10 items-center justify-center gap-2 rounded-lg border border-[#30394b] bg-[#111827] px-3 text-xs font-medium text-[#cbd5e1] transition-colors hover:border-[#3b4b63] hover:bg-[#202c40] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ArrowLeft className="h-3 w-3" />{" "}
              <span className="hidden sm:inline">Previous</span>
              <span className="sm:hidden">Prev</span>
            </button>
            <button
              type="button"
              onClick={() => navigateChange(1)}
              disabled={
                visibleChangeIndexes.length === 0 ||
                activeVisiblePosition === visibleChangeIndexes.length - 1
              }
              className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-[#30394b] bg-[#111827] px-3 text-xs font-medium text-[#cbd5e1] transition-colors hover:border-[#3b4b63] hover:bg-[#202c40] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span className="hidden sm:inline">Next Change</span>
              <span className="sm:hidden">Next</span>{" "}
              <ArrowRight className="h-3 w-3" />
            </button>
          </div>

          <label className="ml-auto flex h-10 min-w-[180px] flex-1 items-center gap-2 rounded-lg border border-[#263449] bg-[#0B1120] px-3 sm:max-w-xs">
            <Search className="h-4 w-4 text-[#94A3B8]" />
            <input
              aria-label="Filter diff tokens..."
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter diff tokens..."
              className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-[#64748B]"
            />
          </label>
          <label className="block w-full lg:hidden">
            <span className="sr-only">Jump to section</span>
            <select
              value={activeSection}
              onChange={(event) => jumpToSection(Number(event.target.value))}
              className="h-10 w-full rounded-lg border border-[#263449] bg-[#0B1120] px-3 text-xs text-[#F1F5F9]"
            >
              {sections.map((section, index) => (
                <option key={index} value={index}>
                  {index + 1}. {section.title}
                </option>
              ))}
            </select>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            {(["added", "removed", "modified"] as DiffFilter[]).map((type) => (
              <button
                key={type}
                type="button"
                aria-pressed={typeFilters.includes(type)}
                onClick={() =>
                  setTypeFilters((current) =>
                    current.includes(type)
                      ? current.filter((entry) => entry !== type)
                      : [...current, type],
                  )
                }
                className={`inline-flex h-10 min-w-[76px] items-center justify-center rounded-lg border px-3 text-[0.6875rem] font-medium capitalize transition-colors ${
                  typeFilters.includes(type)
                    ? type === "added"
                      ? "border-emerald-900 bg-emerald-950/50 text-emerald-200"
                      : type === "removed"
                        ? "border-rose-900 bg-rose-950/50 text-rose-200"
                        : "border-cyan-900 bg-cyan-950/50 text-cyan-200"
                    : "border-[#263449] bg-[#0B1120] text-[#64748B] hover:border-[#3b4b63]"
                }`}
              >
                {type}
              </button>
            ))}
          </div>
        </div>
      </section>

      <div className="mx-auto grid w-full min-w-0 max-w-[1440px] grid-cols-1 items-start gap-6 pt-6 pb-0 lg:grid-cols-[292px_minmax(0,1fr)]">
        <aside
          className="sticky top-[72px] hidden max-h-[calc(100vh-88px)] flex-col gap-3 overflow-y-auto rounded-xl border border-[#263449] bg-[#111827] p-3 lg:flex"
          aria-label="Document sections"
        >
          <div className="flex items-center justify-between border-b border-[#263449] pb-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-[#F1F5F9]">
                Document sections
              </p>
              <p className="mt-1 font-mono text-[0.6875rem] text-[#22D3EE]">
                Section {sections.length ? activeSection + 1 : 0} of{" "}
                {sections.length}
              </p>
            </div>
            <div className="flex gap-1">
              <button
                type="button"
                aria-label="Previous section"
                disabled={activeSection <= 0}
                onClick={() => jumpToSection(activeSection - 1)}
                className="rounded border border-[#263449] p-1.5 text-[#94A3B8] hover:text-white disabled:opacity-40"
              >
                ↑
              </button>
              <button
                type="button"
                aria-label="Next section"
                disabled={activeSection >= sections.length - 1}
                onClick={() => jumpToSection(activeSection + 1)}
                className="rounded border border-[#263449] p-1.5 text-[#94A3B8] hover:text-white disabled:opacity-40"
              >
                ↓
              </button>
            </div>
          </div>
          <nav className="flex flex-col gap-1">
            {sections.map((section, index) => {
              const kind = sectionChangeType(section);
              const count = section.blocks.filter(
                (block) => block.kind === "change",
              ).length;
              return (
                <button
                  key={`${section.title}-${index}`}
                  type="button"
                  onClick={() => jumpToSection(index)}
                  aria-current={
                    activeSection === index ? "location" : undefined
                  }
                  className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-2.5 text-left transition-colors ${activeSection === index ? "border-emerald-800 bg-emerald-950/50 text-emerald-100" : "border-transparent text-[#94A3B8] hover:border-[#263449] hover:bg-[#182235] hover:text-white"}`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-xs">
                      {index + 1}. {section.title}
                    </span>
                  </span>
                  <span className="rounded bg-[#0B1120] px-1.5 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[#94A3B8]">
                    {count}
                  </span>
                </button>
              );
            })}
          </nav>
          <div className="mt-auto border-t border-[#263449] pt-3 text-[0.6875rem] text-[#94A3B8]">
            ● Added　● Removed　● Modified
          </div>
        </aside>

        <div className="min-w-0 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-2 lg:hidden">
            <span className="font-mono text-[0.6875rem] text-[#22D3EE]">
              Section {sections.length ? activeSection + 1 : 0} of{" "}
              {sections.length}
            </span>
            <div
              className="inline-flex rounded-lg border border-[#263449] bg-[#111827] p-1"
              role="group"
              aria-label="Comparison view"
            >
              {(["both", "raw", "sanitized"] as const).map((view) => (
                <button
                  key={view}
                  type="button"
                  aria-pressed={mobileView === view}
                  onClick={() => setMobileView(view)}
                  className={`rounded-md px-2.5 py-1.5 text-[0.6875rem] capitalize ${mobileView === view ? "bg-[#182235] text-white" : "text-[#94A3B8]"}`}
                >
                  {view === "raw"
                    ? "Original"
                    : view === "sanitized"
                      ? "Sanitized"
                      : "Both"}
                </button>
              ))}
            </div>
          </div>
          <div className="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-2">
            <div
              className={`flex min-h-[50px] items-center justify-between rounded-lg border border-[#263449] bg-[rgba(255,137,132,0.07)] px-4 py-3 ${mobileView === "sanitized" ? "hidden lg:flex" : ""}`}
            >
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[#FF8984]" />
                <h2 className="text-[0.9375rem] font-semibold text-[#F1F5F9]">
                  Original ADR
                </h2>
              </div>
              <span className="rounded border border-[#4E222A] bg-[#241318] px-2 py-1 font-mono text-[0.6875rem] uppercase text-[#FFDAD7]">
                Unsanitized Input
              </span>
            </div>
            <div
              className={`flex min-h-[50px] items-center justify-between rounded-lg border border-[#263449] bg-[rgba(16,185,129,0.07)] px-4 py-3 ${mobileView === "raw" ? "hidden lg:flex" : ""}`}
            >
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[#10B981]" />
                <h2 className="text-[0.9375rem] font-semibold text-[#F1F5F9]">
                  Sanitized ADR
                </h2>
              </div>
              <span className="rounded border border-[#144938] bg-[#0B241E] px-2 py-1 font-mono text-[0.6875rem] uppercase text-[#BEFFDB]">
                Sanitized Version
              </span>
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-6">
            {sections.map((section, index) => (
              <DiffSectionRow
                key={`${section.title}-${index}`}
                section={section}
                sectionIndex={index}
                activeSection={activeSection}
                activeChange={activeChange}
                showChangesOnly={showChangesOnly}
                filter={filter}
                typeFilters={typeFilters}
                mobileView={mobileView}
                onSectionClick={jumpToSection}
              />
            ))}
          </div>

          <section className="rounded-xl border border-[#263449] bg-[#111827] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-2 font-mono text-[0.6875rem] font-semibold text-[#8993a7]">
                ☷ MASKING SUMMARY:
              </span>
              {redactionCategories.map(([category, count]) => (
                <span
                  key={category}
                  className="flex items-center gap-1.5 bg-[#0d121c] px-2 py-1.5 font-mono text-[0.6875rem] text-[#b8c2d2]"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-[#00d99a]" />
                  {category.replace(/_/g, " ")}:{" "}
                  <span className="font-semibold text-[#65e6b6]">{count}</span>
                </span>
              ))}
              <span className="bg-[#0d121c] px-2 py-1.5 font-mono text-[0.6875rem] text-[#b8c2d2]">
                Total: {item.redaction_count} detected categories
              </span>
            </div>
          </section>
        </div>
        <footer className="sticky bottom-0 z-30 col-span-full flex w-auto flex-wrap items-center justify-end gap-2 border border-[#263449] bg-[#111827]/95 px-4 py-3 shadow-xl shadow-black/30 backdrop-blur sm:px-6 lg:px-8">
          {canPerformReview ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setRejectError(null);
                  setRejectOpen(true);
                }}
                disabled={isSubmitting}
                className="flex items-center gap-2 border border-[#71343c] bg-[#2b1c25] px-4 py-2.5 text-xs font-semibold text-[#fca5a5] hover:bg-[#43232d] disabled:opacity-40"
              >
                <XCircle className="h-4 w-4" /> Reject ADR
              </button>

              <button
                type="button"
                onClick={() => {
                  setApproveError(null);
                  setApproveOpen(true);
                }}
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
            <span className="text-[0.6875rem] text-[#8993a7]">
              No actions available for this ADR.
            </span>
          )}
        </footer>
      </div>

      {approveOpen && (
        <ADRApproveModal
          open={approveOpen}
          adrId={item.id}
          adrTitle={item.title}
          isSubmitting={approveMutation.isPending}
          error={approveError}
          onClose={() => {
            setApproveError(null);
            setApproveOpen(false);
          }}
          onConfirm={handleApprove}
        />
      )}
      {rejectOpen && (
        <ADRRejectModal
          open={rejectOpen}
          adrTitle={item.title}
          adrId={item.id}
          isSubmitting={rejectMutation.isPending}
          error={rejectError}
          onClose={() => {
            setRejectError(null);
            setRejectOpen(false);
          }}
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

      {globalPublishOpen && (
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
