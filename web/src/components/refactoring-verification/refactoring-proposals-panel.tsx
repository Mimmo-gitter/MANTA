"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Code2,
  FlaskConical,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  FilterDropdown,
  type FilterDropdownOption,
} from "@/components/ui/filter-dropdown";
import {
  useAnalyzeRefactoringMutation,
  useRefactoringSuggestionsQuery,
  useTriggerVerificationMutation,
} from "@/hooks/use-refactoring-proposals";
import {
  extractDiffFilePaths,
  extractScipParityConflict,
  extractStructuredErrorCode,
  formatTechDebtScore,
  isVerificationEndpointPendingError,
  normalizeProposalVerdict,
  parseUnifiedDiff,
} from "@/lib/refactoring-proposals-api";
import {
  formatRelativeIndexedAt,
  formatShortSha,
  isForbiddenError,
} from "@/lib/scip-index-api";
import { cn } from "@/lib/utils";
import type {
  CanonicalVerificationVerdict,
  RefactoringAnalysisResponse,
  RefactoringSuggestionItem,
  ScipParityConflictDetail,
} from "@/types/refactoring-proposals";
import type { ScipRepositoryStatusItem } from "@/types/scip-index";
import { ProposalVerdictBadge } from "./proposal-verdict-badge";
import { ScipFreshnessBadge } from "./scip-freshness-badge";
import {
  GeneratedUnitTestsViewer,
  UnifiedDiffViewer,
} from "./unified-diff-viewer";

type VerdictFilter = "ALL" | CanonicalVerificationVerdict;
type InspectorTab = "diff" | "tests";

interface RefactoringProposalsPanelProps {
  repositories: ScipRepositoryStatusItem[];
  selectedRepoId: string;
  onSelectRepo: (repoId: string) => void;
  getProjectName: (projectId: string) => string;
  canTrigger: boolean;
  onScipParityConflictQueued?: (conflict: ScipParityConflictDetail) => void;
}

/** AI Refactoring analysis trigger, SHA-mismatch feedback, proposals list, and diff/test inspector. */
export function RefactoringProposalsPanel({
  repositories,
  selectedRepoId,
  onSelectRepo,
  getProjectName,
  canTrigger,
  onScipParityConflictQueued,
}: RefactoringProposalsPanelProps) {
  const symbolInputId = useId();
  const diffTabPanelId = useId();
  const testsTabPanelId = useId();
  const verifyDialogRef = useRef<HTMLDialogElement>(null);
  const verifyPanelRef = useRef<HTMLDivElement>(null);
  const verifyTitleId = useId();
  const workspacePathInputId = useId();
  const verifyShaInputId = useId();
  const mutationScoreInputId = useId();
  const skipMutationInputId = useId();

  const activeRepo = useMemo(() => {
    if (repositories.length === 0) return null;
    if (selectedRepoId) {
      const exact = repositories.find(
        (repo) => repo.repository_id === selectedRepoId,
      );
      if (exact) return exact;
    }
    return (
      repositories.find((repo) => repo.freshness === "FRESH") ?? repositories[0]
    );
  }, [repositories, selectedRepoId]);

  const [targetSymbol, setTargetSymbol] = useState("");
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>("ALL");
  const [selectedProposalId, setSelectedProposalId] = useState<string>("");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("diff");

  const [parityConflict, setParityConflict] =
    useState<ScipParityConflictDetail | null>(null);
  const [analyzeError, setAnalyzeError] = useState<{
    code: string | null;
    message: string;
  } | null>(null);
  const [analysisSuccess, setAnalysisSuccess] =
    useState<RefactoringAnalysisResponse | null>(null);
  const [verifyFeedback, setVerifyFeedback] = useState<{
    kind: "success" | "info" | "error";
    message: string;
    runId?: string | null;
  } | null>(null);
  const [localStatusOverrides, setLocalStatusOverrides] = useState<
    Record<string, { status: string; setAtDataUpdatedAt: number }>
  >({});

  // Trigger Verification Modal state
  const [verifyTargetProposal, setVerifyTargetProposal] =
    useState<RefactoringSuggestionItem | null>(null);
  const [workspacePath, setWorkspacePath] = useState("");
  const [verifyCommitSha, setVerifyCommitSha] = useState("");
  const [baselineMutationScore, setBaselineMutationScore] = useState("0.85");
  const [skipMutation, setSkipMutation] = useState(false);
  const [verifyModalError, setVerifyModalError] = useState<string | null>(null);

  const suggestionsQuery = useRefactoringSuggestionsQuery(
    {
      repository_id: activeRepo?.repository_id,
      limit: 50,
    },
    Boolean(activeRepo),
  );
  const analyzeMutation = useAnalyzeRefactoringMutation();
  const verifyMutation = useTriggerVerificationMutation();

  const repoNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const repo of repositories) {
      map.set(repo.repository_id, repo.full_name);
    }
    return map;
  }, [repositories]);

  const repoOptions: FilterDropdownOption<string>[] = useMemo(
    () =>
      repositories.map((repo) => ({
        value: repo.repository_id,
        label: repo.full_name,
        triggerText: repo.full_name,
        badge: repo.freshness,
      })),
    [repositories],
  );

  // Clear temporary optimistic status overrides once a fresh server refetch arrives
  useEffect(() => {
    const updatedAt = suggestionsQuery.dataUpdatedAt;
    if (!updatedAt) return;
    setLocalStatusOverrides((prev) => {
      const entries = Object.entries(prev);
      if (entries.length === 0) return prev;
      const next: Record<string, { status: string; setAtDataUpdatedAt: number }> = {};
      let changed = false;
      for (const [id, entry] of entries) {
        if (updatedAt > entry.setAtDataUpdatedAt) {
          changed = true;
        } else {
          next[id] = entry;
        }
      }
      return changed ? next : prev;
    });
  }, [suggestionsQuery.dataUpdatedAt]);

  // Sync native <dialog> for Trigger Verification modal
  useEffect(() => {
    const dialog = verifyDialogRef.current;
    if (!dialog) return;
    if (verifyTargetProposal) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [verifyTargetProposal]);

  // Backdrop click-outside fallback for browsers without native closedby="any"
  useEffect(() => {
    const dialog = verifyDialogRef.current;
    if (!dialog || !verifyTargetProposal) return;
    if ("closedBy" in HTMLDialogElement.prototype) return;

    let pressedOutside = false;
    const isOutside = (event: PointerEvent) => {
      const rect = verifyPanelRef.current?.getBoundingClientRect();
      if (!rect) return false;
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    const onDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const onUp = (event: PointerEvent) => {
      if (!verifyMutation.isPending && pressedOutside && isOutside(event)) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, [verifyTargetProposal, verifyMutation.isPending]);

  // Combine server-returned proposals with freshly synthesized ones so the UI stays responsive
  const allSuggestions = useMemo(() => {
    const merged = new Map<string, RefactoringSuggestionItem>();
    for (const item of suggestionsQuery.data?.suggestions ?? []) {
      const override = localStatusOverrides[item.id];
      merged.set(item.id, override ? { ...item, status: override.status } : item);
    }
    for (const item of analysisSuccess?.suggestions ?? []) {
      if (!merged.has(item.id)) {
        const override = localStatusOverrides[item.id];
        merged.set(item.id, override ? { ...item, status: override.status } : item);
      }
    }
    return Array.from(merged.values()).sort(
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
    );
  }, [
    suggestionsQuery.data?.suggestions,
    analysisSuccess?.suggestions,
    localStatusOverrides,
  ]);

  const verdictCounts = useMemo(() => {
    let unverified = 0;
    let verified = 0;
    let failed = 0;
    for (const item of allSuggestions) {
      const verdict = normalizeProposalVerdict(item.status);
      if (verdict === "VERIFIED_AGAINST_DEFINED_CHECKS") verified += 1;
      else if (verdict === "VERIFICATION_FAILED") failed += 1;
      else unverified += 1;
    }
    return { total: allSuggestions.length, unverified, verified, failed };
  }, [allSuggestions]);

  const filteredSuggestions = useMemo(() => {
    if (verdictFilter === "ALL") return allSuggestions;
    return allSuggestions.filter(
      (item) => normalizeProposalVerdict(item.status) === verdictFilter,
    );
  }, [allSuggestions, verdictFilter]);

  useEffect(() => {
    if (filteredSuggestions.length === 0) {
      setSelectedProposalId("");
      return;
    }
    const stillVisible = filteredSuggestions.some(
      (item) => item.id === selectedProposalId,
    );
    if (!stillVisible) {
      setSelectedProposalId(filteredSuggestions[0].id);
    }
  }, [filteredSuggestions, selectedProposalId]);

  const activeProposal = useMemo(
    () =>
      filteredSuggestions.find((item) => item.id === selectedProposalId) ??
      null,
    [filteredSuggestions, selectedProposalId],
  );

  const handleRepositoryChange = (nextRepoId: string) => {
    setParityConflict(null);
    setAnalyzeError(null);
    setAnalysisSuccess(null);
    setVerifyFeedback(null);
    onSelectRepo(nextRepoId);
  };

  const handleAnalyze = async () => {
    if (!activeRepo || !canTrigger || analyzeMutation.isPending) return;
    setParityConflict(null);
    setAnalyzeError(null);
    setAnalysisSuccess(null);
    setVerifyFeedback(null);

    try {
      const result = await analyzeMutation.mutateAsync({
        projectId: activeRepo.project_id,
        payload: {
          repository_id: activeRepo.repository_id,
          head_sha: activeRepo.latest_commit_sha ?? undefined,
          target_symbol: targetSymbol.trim() || undefined,
        },
      });
      setAnalysisSuccess(result);
      setVerdictFilter("ALL");
      if (result.suggestions.length > 0) {
        setSelectedProposalId(result.suggestions[0].id);
        setInspectorTab("diff");
      }
    } catch (error) {
      const conflict = extractScipParityConflict(error);
      if (conflict) {
        setParityConflict(conflict);
        onScipParityConflictQueued?.(conflict);
        return;
      }
      setAnalyzeError({
        code: extractStructuredErrorCode(error),
        message:
          error instanceof Error
            ? error.message
            : "Failed to analyze refactoring targets.",
      });
    }
  };

  const openVerifyModal = (proposal: RefactoringSuggestionItem) => {
    if (!canTrigger || verifyMutation.isPending) return;
    setVerifyFeedback(null);
    setVerifyModalError(null);
    setVerifyCommitSha(proposal.commit_sha ?? "");
    setBaselineMutationScore("0.85");
    setSkipMutation(false);
    setVerifyTargetProposal(proposal);
  };

  const handleSubmitVerification = async (
    event: React.FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!verifyTargetProposal || !canTrigger || verifyMutation.isPending) return;

    const trimmedPath = workspacePath.trim();
    if (!trimmedPath) {
      setVerifyModalError("workspace_path is required to execute sandbox verification.");
      return;
    }

    let parsedBaseline: number | undefined;
    const rawScore = baselineMutationScore.trim();
    if (rawScore) {
      const num = Number(rawScore);
      if (!Number.isFinite(num) || num < 0 || num > 1) {
        setVerifyModalError("Baseline mutation score must be a number between 0.0 and 1.0.");
        return;
      }
      parsedBaseline = num;
    }

    setVerifyModalError(null);
    const proposal = verifyTargetProposal;

    try {
      const response = await verifyMutation.mutateAsync({
        suggestionId: proposal.id,
        payload: {
          workspace_path: trimmedPath,
          commit_sha: verifyCommitSha.trim() || undefined,
          baseline_mutation_score: parsedBaseline,
          skip_mutation: skipMutation,
        },
      });
      const nextStatus =
        response.verdict ?? response.status ?? "PENDING";
      setLocalStatusOverrides((prev) => ({
        ...prev,
        [proposal.id]: {
          status: String(nextStatus),
          setAtDataUpdatedAt: suggestionsQuery.dataUpdatedAt,
        },
      }));
      const runRef = response.run_id ?? response.id ?? null;
      setVerifyTargetProposal(null);
      setVerifyFeedback({
        kind: "success",
        runId: runRef,
        message: response.message
          ? response.message
          : runRef
            ? `Verification run ${runRef.slice(0, 12)} completed (${nextStatus}).`
            : `Verification triggered with status ${nextStatus}.`,
      });
    } catch (error) {
      if (isVerificationEndpointPendingError(error)) {
        setVerifyTargetProposal(null);
        setVerifyFeedback({
          kind: "info",
          message:
            "Verification pipeline endpoint (POST /api/v1/verification/suggestions/{id}/verify) is unavailable on this deployment (HTTP 405/501).",
        });
        return;
      }
      setVerifyModalError(
        error instanceof Error
          ? error.message
          : "Failed to trigger sandbox verification.",
      );
    }
  };

  if (!activeRepo) {
    return (
      <section
        data-testid="refactoring-proposals-empty-repos"
        className="rounded-xl border border-[#292e3d] bg-[#111522] px-6 py-12 text-center"
      >
        <p className="text-sm font-semibold text-[#e2e8f0]">
          No repositories available for AI Refactoring
        </p>
        <p className="mt-1 text-xs text-[#8998b0]">
          Connect a repository first to run SCIP-grounded refactoring analysis.
        </p>
      </section>
    );
  }

  return (
    <>
    <section
      data-testid="refactoring-proposals-panel"
      className="w-full overflow-visible rounded-xl border border-[#292e3d] bg-[#111522]"
    >
      {/* Panel Header */}
      <div className="flex min-h-[52px] flex-wrap items-center justify-between gap-3 rounded-t-xl border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <Sparkles className="h-5 w-5 text-[#00e599]" aria-hidden="true" />
          <h2 className="text-base font-semibold text-[#e2e8f0]">
            AI Refactoring &amp; Proposals
          </h2>
          <ScipFreshnessBadge
            freshness={activeRepo.freshness}
            testId="refactoring-active-repo-freshness"
          />
          <span className="hidden rounded border border-[#252d3d] bg-[#0e121e] px-2 py-0.5 font-mono text-[0.6875rem] text-[#929bad] sm:inline-flex">
            {getProjectName(activeRepo.project_id)} · HEAD{" "}
            {formatShortSha(activeRepo.latest_commit_sha ?? activeRepo.commit_sha)}
          </span>
        </div>

        <button
          type="button"
          onClick={() => void suggestionsQuery.refetch()}
          disabled={suggestionsQuery.isFetching}
          data-testid="refactoring-proposals-refresh"
          className="inline-flex h-[32px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#111522] px-3 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:text-white disabled:opacity-50"
        >
          <RefreshCw
            className={cn(
              "size-3.5",
              suggestionsQuery.isFetching && "animate-spin",
            )}
            aria-hidden="true"
          />
          <span>Refresh</span>
        </button>
      </div>

      {/* Analyze Refactoring Trigger & Filter Toolbar */}
      <div
        data-testid="refactoring-analyze-bar"
        className="space-y-3 border-b border-[#292e3d] bg-[#0e121e] px-5 py-3.5"
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <FilterDropdown
            value={activeRepo.repository_id}
            onChange={handleRepositoryChange}
            options={repoOptions}
            headerLabel="Target Repository"
            triggerLabel={activeRepo.full_name}
            ariaLabel="Select repository for AI refactoring analysis"
            testId="refactoring-repo-select"
            triggerTestId="refactoring-repo-trigger"
            popoverTestId="refactoring-repo-popover"
            align="left"
            popoverWidthClassName="w-[min(310px,calc(100vw-3rem))]"
            isActive
          />

          <div className="flex min-w-[220px] flex-1 items-center gap-2 rounded-lg border border-[#252d3d] bg-[#111522] px-3 py-1.5 focus-within:border-[#00e599]/60">
            <Search
              className="size-3.5 shrink-0 text-[#929bad]"
              aria-hidden="true"
            />
            <label htmlFor={symbolInputId} className="sr-only">
              Optional target symbol for refactoring analysis
            </label>
            <input
              id={symbolInputId}
              type="text"
              value={targetSymbol}
              onChange={(event) => setTargetSymbol(event.target.value)}
              placeholder="Optional target symbol (e.g. handleWebhook or PaymentService#process)..."
              data-testid="refactoring-target-symbol-input"
              className="min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-xs text-[#e1e6f0] placeholder:font-sans placeholder:text-[#69778f] focus:outline-none focus:ring-0"
              style={{ border: "none", outline: "none", boxShadow: "none" }}
            />
            {targetSymbol.length > 0 && (
              <button
                type="button"
                onClick={() => setTargetSymbol("")}
                aria-label="Clear target symbol"
                className="rounded p-0.5 text-[#929bad] hover:text-white"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => void handleAnalyze()}
            disabled={!canTrigger || analyzeMutation.isPending}
            data-testid="refactoring-analyze-button"
            className="inline-flex h-[36px] shrink-0 items-center gap-2 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {analyzeMutation.isPending ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Sparkles className="size-3.5" aria-hidden="true" />
            )}
            <span>
              {analyzeMutation.isPending
                ? "Analyzing..."
                : "Analyze Refactoring"}
            </span>
          </button>
        </div>

        {/* Verdict Filter Chips */}
        <div
          role="group"
          aria-label="Filter refactoring proposals by verification verdict"
          className="flex flex-wrap items-center gap-1.5"
        >
          {(
            [
              ["ALL", `All (${verdictCounts.total})`, "#929bad"],
              ["UNVERIFIED", `UNVERIFIED (${verdictCounts.unverified})`, "#f4bd58"],
              [
                "VERIFIED_AGAINST_DEFINED_CHECKS",
                `VERIFIED (${verdictCounts.verified})`,
                "#00e599",
              ],
              [
                "VERIFICATION_FAILED",
                `FAILED (${verdictCounts.failed})`,
                "#f87171",
              ],
            ] as const
          ).map(([key, label, inactiveColor]) => {
            const active = verdictFilter === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setVerdictFilter(key)}
                data-testid={`proposals-status-chip-${key}`}
                className={cn(
                  "rounded-md border px-2.5 py-1 font-mono text-[0.6875rem] font-medium transition-colors",
                  active
                    ? "border-[#00e599]/50 bg-[#103c32] font-semibold text-[#00e599]"
                    : "border-[#252d3d] bg-[#191e2b] hover:border-[#64748b]/50",
                )}
                style={!active ? { color: inactiveColor } : undefined}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Feedback Banners */}
      <div className="space-y-3 px-5 pt-4 empty:hidden">
        {/* HTTP 409 SCIP_INDEX_STALE Feedback Banner */}
        {parityConflict && (
          <section
            role="alert"
            data-testid="refactoring-sha-mismatch-banner"
            className="rounded-xl border border-[#f4bd58]/45 p-4"
            style={{
              background:
                "linear-gradient(135deg, #211f27 0%, #29232a 55%, #302329 100%)",
            }}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded border border-[#f4bd58]/40 bg-[#382d20] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase text-[#f4bd58]">
                    <AlertTriangle className="size-3" aria-hidden="true" />
                    <span>
                      SHA Mismatch · High-Priority Re-Index Queued (HTTP 409)
                    </span>
                  </span>
                  <span className="font-mono text-[0.6875rem] text-[#40dce5]">
                    job:{parityConflict.reindex_job_id} · {parityConflict.queue}
                  </span>
                </div>

                <p className="text-xs leading-5 text-[#e2e8f0]">
                  {parityConflict.message}
                </p>

                {parityConflict.stale_repositories.length > 0 && (
                  <ul className="space-y-1 font-mono text-[0.6875rem] text-[#cbd5e1]">
                    {parityConflict.stale_repositories.map((item) => (
                      <li key={item.repository_id}>
                        <span className="text-[#e2e8f0]">{item.full_name}</span>{" "}
                        · indexed{" "}
                        <span className="text-[#f4bd58]">
                          {formatShortSha(item.scip_index_metadata_sha)}
                        </span>{" "}
                        ≠ HEAD{" "}
                        <span className="text-[#00e599]">
                          {formatShortSha(item.repository_head_sha)}
                        </span>{" "}
                        ({item.freshness} → {item.queue})
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleAnalyze()}
                  disabled={analyzeMutation.isPending}
                  data-testid="refactoring-sha-retry-btn"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#00e599]/45 bg-[#103c32] px-3 py-1.5 text-xs font-semibold text-[#00e599] hover:bg-[#144a3d]"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>Retry Analysis</span>
                </button>
                <button
                  type="button"
                  onClick={() => setParityConflict(null)}
                  aria-label="Dismiss SHA mismatch alert"
                  className="rounded-lg border border-[#292e3d] bg-[#1d2230] p-1.5 text-[#9aa8bf] hover:text-white"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </section>
        )}

        {/* General Analysis Error Banner */}
        {analyzeError && (
          <section
            role="alert"
            data-testid="refactoring-analyze-error-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#f87171]/40 bg-[#241015] px-4 py-3 text-xs text-[#fecaca]"
          >
            <div className="space-y-0.5">
              {analyzeError.code && (
                <p className="font-mono text-[0.6875rem] font-bold uppercase text-[#f87171]">
                  {analyzeError.code}
                </p>
              )}
              <p>{analyzeError.message}</p>
            </div>
            <button
              type="button"
              onClick={() => setAnalyzeError(null)}
              aria-label="Dismiss analysis error"
              className="rounded p-1 text-[#fca5a5] hover:bg-[#f87171]/20"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </section>
        )}

        {/* Analysis Success Banner */}
        {analysisSuccess && (
          <section
            role="status"
            data-testid="refactoring-analyze-success-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#00e599]/35 bg-[#103c32]/45 px-4 py-3 text-xs text-[#cbd5e1]"
          >
            <div className="flex flex-wrap items-center gap-2">
              <CheckCircle2
                className="size-4 shrink-0 text-[#00e599]"
                aria-hidden="true"
              />
              <span>
                Completed SCIP-verified analysis on commit{" "}
                <code className="font-mono text-[#00e599]">
                  {formatShortSha(analysisSuccess.commit_sha)}
                </code>{" "}
                · generated{" "}
                <strong className="text-white">
                  {analysisSuccess.suggestions.length}
                </strong>{" "}
                {analysisSuccess.suggestions.length === 1
                  ? "proposal"
                  : "proposals"}{" "}
                · debt score {formatTechDebtScore(analysisSuccess.tech_debt_score)}
                {analysisSuccess.ai_processing_mode
                  ? ` · ${analysisSuccess.ai_processing_mode}`
                  : ""}
              </span>
              {analysisSuccess.rejected_files.length > 0 && (
                <span className="font-mono text-[0.6875rem] text-[#f4bd58]">
                  ({analysisSuccess.rejected_files.length} files skipped for context budget)
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setAnalysisSuccess(null)}
              aria-label="Dismiss analysis summary"
              className="rounded p-1 text-[#9aa8bf] hover:text-white"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </section>
        )}
      </div>

      {/* Proposals Master-Detail Body */}
      <div className="p-5">
        {suggestionsQuery.isPending && allSuggestions.length === 0 ? (
          <div
            data-testid="refactoring-proposals-loading"
            aria-busy="true"
            className="grid grid-cols-1 gap-4 lg:grid-cols-[280px_minmax(0,1fr)] xl:grid-cols-[340px_minmax(0,1fr)]"
          >
            <div className="h-72 animate-pulse rounded-lg border border-[#292e3d] bg-[#0c111b]" />
            <div className="h-72 animate-pulse rounded-lg border border-[#292e3d] bg-[#0c111b]" />
          </div>
        ) : suggestionsQuery.isError && allSuggestions.length === 0 ? (
          <div
            role="alert"
            data-testid="refactoring-proposals-error"
            className="rounded-lg border border-[#f87171]/40 bg-[#0c111b] p-5 text-center"
          >
            <p className="text-sm font-semibold text-[#fca5a5]">
              {isForbiddenError(suggestionsQuery.error)
                ? "Access denied to repository refactoring suggestions"
                : "Failed to load refactoring proposals"}
            </p>
            <p className="mt-1 text-xs text-[#929bad]">
              {suggestionsQuery.error instanceof Error
                ? suggestionsQuery.error.message
                : "Unexpected error loading suggestions."}
            </p>
            {!isForbiddenError(suggestionsQuery.error) && (
              <button
                type="button"
                onClick={() => void suggestionsQuery.refetch()}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>Retry</span>
              </button>
            )}
          </div>
        ) : filteredSuggestions.length === 0 ? (
          <section
            data-testid="refactoring-proposals-empty"
            className="flex flex-col items-center rounded-lg border border-[#292e3d] bg-[#0c111b] px-6 py-12 text-center"
          >
            <span className="rounded border border-[#293651] bg-[#182033] px-2.5 py-1 font-mono text-[0.6875rem] font-semibold uppercase text-[#9aa8bf]">
              {verdictFilter === "ALL"
                ? "No Proposals Yet"
                : "No Matching Proposals"}
            </span>
            <h3 className="mt-3 text-base font-semibold text-[#e2e8f0]">
              {verdictFilter === "ALL"
                ? `Run Analyze Refactoring on ${activeRepo.full_name}`
                : `No ${verdictFilter} proposals found`}
            </h3>
            <p className="mt-1.5 max-w-[500px] text-xs leading-5 text-[#8998b0]">
              {verdictFilter === "ALL"
                ? "Analyze Refactoring enforces SCIP SHA parity before synthesizing unified diffs and generated regression unit tests."
                : "Clear the verdict filter chip to inspect all generated refactoring proposals."}
            </p>
          </section>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
            {/* Proposals List */}
            <aside
              aria-label="Refactoring proposals"
              data-testid="refactoring-proposals-list"
              className="max-h-[660px] space-y-2.5 overflow-y-auto pr-1"
            >
              {filteredSuggestions.map((item) => {
                const isSelected = activeProposal?.id === item.id;
                const paths = extractDiffFilePaths(item.proposed_diff);
                const diffSummary = parseUnifiedDiff(item.proposed_diff);
                const repoLabel =
                  repoNameMap.get(item.repository_id) ??
                  `Repo ${item.repository_id.slice(0, 8)}`;

                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSelectedProposalId(item.id);
                      setVerifyFeedback(null);
                    }}
                    data-testid={`refactoring-proposal-card-${item.id}`}
                    className={cn(
                      "w-full rounded-lg border p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]",
                      isSelected
                        ? "border-[#00e599]/60 bg-[#152028]"
                        : "border-[#252d3d] bg-[#0c111b] hover:border-[#39d5e0]/45 hover:bg-[#141a26]",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <ProposalVerdictBadge
                        status={item.status}
                        testId={`proposal-card-verdict-${item.id}`}
                      />
                      <span className="font-mono text-[0.6875rem] text-[#8998b0]">
                        {formatRelativeIndexedAt(item.created_at)}
                      </span>
                    </div>

                    <p
                      title={paths.join(", ") || repoLabel}
                      className="mt-2.5 truncate font-mono text-xs font-semibold text-[#e2e8f0]"
                    >
                      {paths[0] ?? "Unified refactoring patch"}
                    </p>
                    {paths.length > 1 && (
                      <p className="mt-0.5 font-mono text-[0.6875rem] text-[#39d5e0]">
                        +{paths.length - 1} more{" "}
                        {paths.length - 1 === 1 ? "file" : "files"}
                      </p>
                    )}

                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[0.6875rem] text-[#929bad]">
                      <span>
                        {repoLabel} · {formatShortSha(item.commit_sha)}
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="text-[#00e599]">
                          +{diffSummary.additions}
                        </span>
                        <span className="text-[#f87171]">
                          -{diffSummary.deletions}
                        </span>
                      </span>
                    </div>

                    <div className="mt-1.5 flex items-center justify-between font-mono text-[0.6875rem] text-[#8998b0]">
                      <span>
                        Debt: {formatTechDebtScore(item.tech_debt_score)}
                      </span>
                      <span>
                        {item.generated_unit_tests
                          ? "Tests included"
                          : "No unit tests"}
                      </span>
                    </div>
                  </button>
                );
              })}
            </aside>

            {/* Selected Proposal Detail Inspector */}
            {activeProposal && (
              <div
                data-testid="refactoring-proposal-inspector"
                className="min-w-0 overflow-hidden rounded-lg border border-[#292e3d] bg-[#0e121e]"
              >
                {/* Inspector Header */}
                <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[#292e3d] bg-[#151a28] px-5 py-4">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <ProposalVerdictBadge
                        status={activeProposal.status}
                        testId="proposal-inspector-verdict"
                      />
                      <span className="rounded border border-[#252d3d] bg-[#0c111b] px-2 py-0.5 font-mono text-[0.6875rem] text-[#929bad]">
                        SHA {formatShortSha(activeProposal.commit_sha)}
                      </span>
                      <span className="rounded border border-[#252d3d] bg-[#0c111b] px-2 py-0.5 font-mono text-[0.6875rem] text-[#39d5e0]">
                        Debt {formatTechDebtScore(activeProposal.tech_debt_score)}
                      </span>
                    </div>
                    <h3 className="truncate font-mono text-sm font-semibold text-[#e2e8f0]">
                      {extractDiffFilePaths(activeProposal.proposed_diff)[0] ??
                        `Proposal ${activeProposal.id.slice(0, 8)}`}
                    </h3>
                    <p className="break-all font-mono text-[0.6875rem] text-[#8998b0]">
                      id: {activeProposal.id} ·{" "}
                      {repoNameMap.get(activeProposal.repository_id) ??
                        activeProposal.repository_id}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => openVerifyModal(activeProposal)}
                    disabled={!canTrigger || verifyMutation.isPending}
                    data-testid="refactoring-trigger-verify-btn"
                    className="inline-flex h-[36px] shrink-0 items-center gap-1.5 rounded-lg border border-[#00e599]/45 bg-[#103c32] px-3.5 text-xs font-semibold text-[#00e599] transition-colors hover:bg-[#144a3d] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {verifyMutation.isPending ? (
                      <Loader2
                        className="size-3.5 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Play className="size-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {verifyMutation.isPending
                        ? "Triggering..."
                        : "Trigger Verification"}
                    </span>
                  </button>
                </header>

                {/* Inline Verification Feedback */}
                {verifyFeedback && (
                  <div
                    role="status"
                    data-testid="refactoring-verify-feedback"
                    className={cn(
                      "flex flex-wrap items-center justify-between gap-3 border-b px-5 py-2.5 text-xs",
                      verifyFeedback.kind === "success"
                        ? "border-[#00e599]/30 bg-[#103c32]/40 text-[#cbd5e1]"
                        : verifyFeedback.kind === "info"
                          ? "border-[#39d5e0]/30 bg-[#12313a]/40 text-[#cbd5e1]"
                          : "border-[#f87171]/35 bg-[#241015] text-[#fecaca]",
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span>{verifyFeedback.message}</span>
                      {verifyFeedback.kind === "success" && verifyFeedback.runId && (
                        <Link
                          href={`/verification/${encodeURIComponent(verifyFeedback.runId)}`}
                          data-testid="refactoring-view-evidence-link"
                          className="inline-flex items-center gap-1 rounded border border-[#00e599]/45 bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-[#00e599] transition-colors hover:bg-[#144a3d]"
                        >
                          <span>View Evidence Matrix</span>
                          <ArrowRight className="size-3" aria-hidden="true" />
                        </Link>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setVerifyFeedback(null)}
                      aria-label="Dismiss verification notice"
                      className="rounded p-0.5 text-[#9aa8bf] hover:text-white"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}

                {/* Viewer Tabs */}
                <div className="border-b border-[#292e3d] bg-[#111522] px-5 py-2.5">
                  <div
                    role="tablist"
                    aria-label="Proposal artifact viewers"
                    className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-[#292e3d] bg-[#0c111b] p-1"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inspectorTab === "diff"}
                      aria-controls={diffTabPanelId}
                      onClick={() => setInspectorTab("diff")}
                      data-testid="proposal-tab-diff"
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                        inspectorTab === "diff"
                          ? "bg-[#1d2230] text-[#00e599]"
                          : "text-[#9aa8bf] hover:text-white",
                      )}
                    >
                      <Code2 className="size-3.5" aria-hidden="true" />
                      <span>Unified Diff</span>
                    </button>

                    <button
                      type="button"
                      role="tab"
                      aria-selected={inspectorTab === "tests"}
                      aria-controls={testsTabPanelId}
                      onClick={() => setInspectorTab("tests")}
                      data-testid="proposal-tab-tests"
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                        inspectorTab === "tests"
                          ? "bg-[#1d2230] text-[#00e599]"
                          : "text-[#9aa8bf] hover:text-white",
                      )}
                    >
                      <FlaskConical className="size-3.5" aria-hidden="true" />
                      <span>Generated Unit Tests</span>
                    </button>
                  </div>
                </div>

                {/* Viewer Content */}
                <div className="p-5">
                  {inspectorTab === "diff" ? (
                    <div id={diffTabPanelId} role="tabpanel">
                      <UnifiedDiffViewer diff={activeProposal.proposed_diff} />
                    </div>
                  ) : (
                    <div id={testsTabPanelId} role="tabpanel">
                      <GeneratedUnitTestsViewer
                        code={activeProposal.generated_unit_tests}
                      />
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>

    {/* Trigger Sandbox Verification Modal */}
    <dialog
      ref={verifyDialogRef}
      data-testid="refactoring-verify-modal"
      aria-labelledby={verifyTitleId}
      {...({ closedby: verifyMutation.isPending ? "none" : "any" } as Record<string, string>)}
      onCancel={(event) => {
        if (verifyMutation.isPending) {
          event.preventDefault();
        }
      }}
      onClose={() => {
        if (verifyTargetProposal && !verifyMutation.isPending) {
          setVerifyTargetProposal(null);
        }
      }}
      className="fixed inset-0 !m-0 h-dvh max-h-dvh w-full max-w-none overflow-hidden border-0 bg-transparent p-4 text-[#f8fafc] outline-none backdrop:bg-[#050811]/70 backdrop:backdrop-blur-[2px] open:flex open:items-center open:justify-center"
    >
      {verifyTargetProposal && (
        <div
          ref={verifyPanelRef}
          className="flex max-h-[calc(100dvh-2rem)] w-full max-w-[520px] flex-col overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522] shadow-2xl"
        >
          <header className="flex shrink-0 items-start justify-between gap-3 border-b border-[#292e3d] bg-[#1d2230] px-6 py-4">
            <div>
              <p className="font-mono text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[#00e599]">
                Ephemeral Sandbox Verification
              </p>
              <h2
                id={verifyTitleId}
                className="mt-1 text-[1.0625rem] font-semibold text-[#e2e4ef]"
              >
                Trigger Verification Run
              </h2>
            </div>
            <button
              type="button"
              onClick={() => setVerifyTargetProposal(null)}
              disabled={verifyMutation.isPending}
              aria-label="Close trigger verification modal"
              data-testid="refactoring-verify-modal-close"
              className="flex size-7 shrink-0 items-center justify-center rounded-md border border-[#293651] bg-[#111522] text-[#929bad] transition-colors hover:border-[#64748b]/60 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:opacity-40"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </header>

          <form
            onSubmit={(e) => void handleSubmitVerification(e)}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-6">
              <div className="rounded-lg border border-[#252d3d] bg-[#191e2b] px-4 py-3 text-xs">
                <p className="truncate font-mono font-semibold text-[#e1e6f0]">
                  {extractDiffFilePaths(verifyTargetProposal.proposed_diff)[0] ??
                    `Proposal ${verifyTargetProposal.id.slice(0, 8)}`}
                </p>
                <p className="mt-0.5 break-all font-mono text-[0.6875rem] text-[#929bad]">
                  suggestion:{verifyTargetProposal.id}
                </p>
              </div>

              <div>
                <label
                  htmlFor={workspacePathInputId}
                  className="block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#929bad]"
                >
                  Workspace Path <span className="text-[#f87171]">*</span>
                </label>
                <input
                  id={workspacePathInputId}
                  type="text"
                  required
                  value={workspacePath}
                  onChange={(e) => {
                    setWorkspacePath(e.target.value);
                    if (verifyModalError) setVerifyModalError(null);
                  }}
                  placeholder="/workspaces/my-repo"
                  data-testid="verify-workspace-path-input"
                  className="mt-1.5 w-full rounded-lg border border-[#252d3d] bg-[#0e121e] px-3 py-2 font-mono text-xs text-[#e1e6f0] placeholder:text-[#69778f] focus:border-[#00e599] focus:outline-none focus:ring-1 focus:ring-[#00e599]/40"
                />
                <p className="mt-1 text-[0.6875rem] text-[#929bad]">
                  Absolute path to the checked-out repository workspace mounted into the sandbox.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor={verifyShaInputId}
                    className="block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#929bad]"
                  >
                    Commit SHA (Optional)
                  </label>
                  <input
                    id={verifyShaInputId}
                    type="text"
                    maxLength={40}
                    value={verifyCommitSha}
                    onChange={(e) => setVerifyCommitSha(e.target.value)}
                    placeholder="HEAD commit SHA"
                    data-testid="verify-commit-sha-input"
                    className="mt-1.5 w-full rounded-lg border border-[#252d3d] bg-[#0e121e] px-3 py-2 font-mono text-xs text-[#e1e6f0] placeholder:text-[#69778f] focus:border-[#00e599] focus:outline-none focus:ring-1 focus:ring-[#00e599]/40"
                  />
                </div>

                <div>
                  <label
                    htmlFor={mutationScoreInputId}
                    className="block font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#929bad]"
                  >
                    Baseline Mutation (0–1)
                  </label>
                  <input
                    id={mutationScoreInputId}
                    type="number"
                    min="0"
                    max="1"
                    step="0.01"
                    value={baselineMutationScore}
                    onChange={(e) => {
                      setBaselineMutationScore(e.target.value);
                      if (verifyModalError) setVerifyModalError(null);
                    }}
                    data-testid="verify-baseline-mutation-input"
                    className="mt-1.5 w-full rounded-lg border border-[#252d3d] bg-[#0e121e] px-3 py-2 font-mono text-xs text-[#e1e6f0] placeholder:text-[#69778f] focus:border-[#00e599] focus:outline-none focus:ring-1 focus:ring-[#00e599]/40"
                  />
                </div>
              </div>

              <label
                htmlFor={skipMutationInputId}
                className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-[#252d3d] bg-[#0e121e] px-3 py-2.5 text-xs text-[#cbd5e1]"
              >
                <input
                  id={skipMutationInputId}
                  type="checkbox"
                  checked={skipMutation}
                  onChange={(e) => setSkipMutation(e.target.checked)}
                  data-testid="verify-skip-mutation-checkbox"
                  className="mt-0.5 size-4 rounded border-[#293651] bg-[#111522] text-[#00e599] focus:ring-[#00e599]"
                />
                <span>
                  <span className="block font-medium text-[#e2e8f0]">
                    Skip Tier-4 AST mutation testing
                  </span>
                  <span className="block text-[0.6875rem] text-[#8998b0]">
                    Run only Stage-0 static gates and Tiers 1–3 tests for a faster verification pass.
                  </span>
                </span>
              </label>

              {verifyModalError && (
                <div
                  role="alert"
                  data-testid="verify-modal-error"
                  className="rounded-lg border border-[#f87171]/45 bg-[#f87171]/10 px-3 py-2 text-[0.71875rem] font-medium text-[#fecaca]"
                >
                  {verifyModalError}
                </div>
              )}
            </div>

            <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2.5 border-t border-[#292e3d] bg-[#0e121e] px-6 py-4">
              <button
                type="button"
                onClick={() => setVerifyTargetProposal(null)}
                disabled={verifyMutation.isPending}
                data-testid="verify-modal-cancel"
                className="rounded-lg border border-[#292e3d] bg-[#1d2230] px-4 py-2 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#64748b]/60 hover:text-white disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={verifyMutation.isPending}
                data-testid="verify-modal-submit"
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 py-2 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] disabled:opacity-60"
              >
                {verifyMutation.isPending ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Play className="size-3.5" aria-hidden="true" />
                )}
                <span>{verifyMutation.isPending ? "Running..." : "Start Verification"}</span>
              </button>
            </footer>
          </form>
        </div>
      )}
    </dialog>
    </>
  );
}
