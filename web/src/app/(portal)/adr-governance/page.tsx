"use client";

import { useState } from "react";
import {
  AlertTriangle,
  ShieldAlert,
  Cpu,
  ListChecks,
} from "lucide-react";

import { ADRGovernanceHeader } from "@/components/adr-governance/adr-governance-header";
import { ADRStatusOverview } from "@/components/adr-governance/adr-status-overview";
import { ADRReviewQueue } from "@/components/adr-governance/adr-review-queue";
import { ADRReviewDrawer } from "@/components/adr-governance/adr-review-drawer";
import { ADRApproveModal } from "@/components/adr-governance/adr-approve-modal";
import { ADRRejectModal } from "@/components/adr-governance/adr-reject-modal";
import { useRouter } from "next/navigation";
import { ADRApprovalSuccessModal } from "@/components/adr-governance/adr-approval-success-modal";
import { ADRRejectionSuccessModal } from "@/components/adr-governance/adr-rejection-success-modal";
import { useProjectsQuery } from "@/hooks/use-projects";
import {
  useADRsQuery,
  useADRDiffQuery,
  useApproveADRMutation,
  useRejectADRMutation,
  usePublishGlobalADRMutation,
} from "@/hooks/use-adr-governance";

import { usePermissions } from "@/hooks/use-permissions";

import type { ADRQueueItem, ADRStatusCounts } from "@/types/adr-governance";

function SanitizationStatusPanel({
  counts,
  isLoading,
  isError,
}: {
  counts: ADRStatusCounts;
  isLoading: boolean;
  isError: boolean;
}) {
  const totalTracked =
    counts.pending_review +
    counts.approved +
    counts.rejected +
    counts.quarantined +
    counts.draft;

  return (
    <section className="border border-[#252d3d] bg-[#191e2a] p-4">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Cpu className="h-4 w-4 text-[#00d9e5]" />
          <h2 className="text-sm font-semibold text-[#e2e5ef]">
            Sanitization Summary
          </h2>
        </div>

        <span className="border border-[#30394b] bg-[#0d121c] px-2 py-1 font-mono text-[0.6875rem] font-bold text-[#9ba7ba]">
          PIPELINE INFO
        </span>
      </div>

      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[0.6875rem] text-[#89978e]">Approved Records:</span>
          <span className="font-mono text-[0.6875rem] font-medium text-[#e2e5ef]">
            {isLoading ? "…" : isError ? "Unavailable" : counts.approved}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-[0.6875rem] text-[#89978e]">Quarantined:</span>
          <span
            className={`font-mono text-[0.6875rem] font-medium ${
              !isLoading && !isError && counts.quarantined > 0
                ? "text-[#f87171]"
                : "text-[#e2e5ef]"
            }`}
          >
            {isLoading ? "…" : isError ? "Unavailable" : counts.quarantined}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-[0.6875rem] text-[#89978e]">Total in Scope:</span>
          <span className="font-mono text-[0.6875rem] font-medium text-[#e2e5ef]">
            {isLoading ? "…" : isError ? "Unavailable" : totalTracked}
          </span>
        </div>

        <div>
          <p className="mb-2 text-[0.6875rem] text-[#89978e]">Configured Engine:</p>
          <div className="bg-[#0d121c] px-2 py-1.5 font-mono text-[0.6875rem] text-[#00d9e5]">
            Microsoft Presidio
          </div>
          <p className="mt-2 text-[0.6875rem] leading-[0.875rem] text-[#8993a7]">
            Live scanner health telemetry is not reported by this endpoint.
          </p>
        </div>
      </div>
    </section>
  );
}

function ReviewChecklistPanel() {
  const checklist = [
    {
      number: "01",
      text: "Verify that PII and secrets have been removed.",
      color: "text-[#00e599]",
    },
    {
      number: "02",
      text: "Verify that the architectural decision is correctly anonymized.",
      color: "text-[#00d9e5]",
    },
    {
      number: "03",
      text: "Confirm that no client-specific confidential information remains.",
      color: "text-[#f59e0b]",
    },
  ];

  return (
    <section className="border border-[#252d3d] bg-[#191e2a] p-4">
      <div className="mb-5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ListChecks className="h-4 w-4 text-[#00e599]" />
          <h2 className="text-sm font-semibold text-[#e2e5ef]">
            Review Checklist
          </h2>
        </div>

        <span className="whitespace-nowrap font-mono text-[0.6875rem] text-[#89978e]">
          STANDARD OP
        </span>
      </div>

      <div className="space-y-2">
        {checklist.map((item) => (
          <div
            key={item.number}
            className="flex items-start gap-3 bg-[#1d222e] p-2.5"
          >
            <span
              className={`flex h-6 w-6 shrink-0 items-center justify-center bg-[#0d121c] font-mono text-[0.6875rem] font-bold ${item.color}`}
            >
              {item.number}
            </span>

            <p className="pt-0.5 text-[0.6875rem] leading-[0.9375rem] text-[#c0c6d3]">
              {item.text}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}

export default function ADRGovernancePage() {
  const { can } = usePermissions();

  const canSearch = can("SEARCH_ADR");
  const canApprove = can("APPROVE_ADR_TENANT_PRIVATE");
  const canPublishGlobal = can("PUBLISH_GLOBAL_ADR");
  const [selectedScope, setSelectedScope] = useState("all");

  const { data: projects = [] } = useProjectsQuery(canSearch);

  const scopeParams = selectedScope.startsWith("project:")
    ? {
        project_id: selectedScope.replace("project:", ""),
      }
    : selectedScope.startsWith("repository:")
      ? {
          repository_id: selectedScope.replace("repository:", ""),
        }
      : {};

  const [selectedItem, setSelectedItem] = useState<ADRQueueItem | null>(null);
  const [isApproveModalOpen, setIsApproveModalOpen] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const [isApprovalSuccessOpen, setIsApprovalSuccessOpen] = useState(false);
  const [isRejectModalOpen, setIsRejectModalOpen] = useState(false);
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isRejectionSuccessOpen, setIsRejectionSuccessOpen] = useState(false);
  const router = useRouter();

  const { data, isLoading, isError, error, refetch, isFetching } = useADRsQuery(
    {
      limit: 200,
      ...scopeParams,
    },
    canSearch,
  );

  const { data: quarantinedData, refetch: refetchQuarantined } = useADRsQuery(
    {
      status: "quarantined",
      limit: 200,
      ...scopeParams,
    },
    canSearch && (data?.counts.quarantined ?? 0) > 0,
  );

  const selectedAdrId = selectedItem?.id ?? null;

  const {
    data: diff,
    isLoading: isDiffLoading,
    error: diffError,
  } = useADRDiffQuery(selectedAdrId);

  const approveMutation = useApproveADRMutation();
  const rejectMutation = useRejectADRMutation();
  const publishGlobalMutation = usePublishGlobalADRMutation();
  const isSubmitting = approveMutation.isPending || rejectMutation.isPending;
  const isPublishing = publishGlobalMutation.isPending;

  function handleSelect(item: ADRQueueItem) {
    setSelectedItem(item);
    setIsRejectionSuccessOpen(false);
    setActionError(null);
  }

  async function handleViewQuarantined() {
    let items = quarantinedData?.items ?? [];

    if (items.length === 0) {
      const result = await refetchQuarantined();
      items = result.data?.items ?? [];
    }

    if (items.length > 0) {
      handleSelect(items[0]);
    } else {
      setActionError("No quarantined ADR records found.");
    }
  }

  function handleCloseDrawer() {
    if (isSubmitting || isPublishing) return;

    setSelectedItem(null);
    setActionError(null);
  }

  async function handleApprove(
    rationale: string,
    sanitizationConfirmed: boolean,
  ) {
    if (!selectedItem) return;

    setApproveError(null);
    setActionError(null);

    try {
      const approvedADR = await approveMutation.mutateAsync({
        adrId: selectedItem.id,
        data: {
          rationale,
          sanitization_confirmed: sanitizationConfirmed,
        },
      });

      setSelectedItem((current) =>
        current
          ? {
              ...current,
              status: approvedADR.status,
              sanitization_verified: approvedADR.sanitization_verified,
              visibility: approvedADR.visibility,
              approved_by: approvedADR.approved_by ?? null,
              approved_at: approvedADR.approved_at ?? null,
              updated_at: approvedADR.updated_at,
            }
          : current,
      );

      setIsApproveModalOpen(false);
      setIsApprovalSuccessOpen(true);
    } catch (error) {
      setApproveError(
        error instanceof Error
          ? error.message
          : "Failed to approve ADR. Please try again.",
      );
    }
  }

  async function handleReject(rationale: string) {
    if (!selectedItem) return;

    setRejectError(null);
    setActionError(null);

    try {
      await rejectMutation.mutateAsync({
        adrId: selectedItem.id,
        data: { rationale },
      });

      setIsRejectModalOpen(false);
      setIsRejectionSuccessOpen(true);
    } catch (error) {
      setRejectError(
        error instanceof Error
          ? error.message
          : "Failed to reject ADR. Please try again.",
      );
    }
  }

  async function handlePublishGlobal() {
    if (!selectedItem) {
      throw new Error("No ADR selected for global publication.");
    }

    setActionError(null);

    return await publishGlobalMutation.mutateAsync(selectedItem.id);
  }

  if (!canSearch) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center px-6 text-center">
        <div className="mb-4 rounded-xl border border-[#71343c] bg-[#2b1c25] p-4">
          <ShieldAlert className="h-7 w-7 text-[#f87171]" />
        </div>

        <h1 className="text-lg font-semibold text-[#e2e8f0]">
          Access restricted
        </h1>

        <p className="mt-2 max-w-md text-sm text-[#8993a7]">
          You do not have permission to access ADR Governance. Contact your
          administrator if you believe this is a mistake.
        </p>
      </div>
    );
  }

  const counts = data?.counts ?? {
    pending_review: 0,
    approved: 0,
    rejected: 0,
    quarantined: 0,
    draft: 0,
  };

  return (
    <div className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8">
      <ADRGovernanceHeader
        projects={projects}
        selectedScope={selectedScope}
        onScopeChange={setSelectedScope}
      />

      {actionError && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-lg border border-[#71343c] bg-[#2b1c25] p-3"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#f87171]" />
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-[#fca5a5]">
              Action failed
            </p>
            <p className="mt-1 break-words text-xs text-[#c49ba3]">
              {actionError}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-xs text-[#c49ba3] hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      <ADRStatusOverview
        counts={counts}
        onViewQuarantined={() => router.push("/adr-governance/quarantined")}
        onViewApproved={() => router.push("/adr-governance/approved")}
      />

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
        {/* Left column: Review Queue */}
        <div className="min-w-0">
          {isError ? (
            <div
              role="alert"
              className="border border-[#71343c] bg-[#2b1c25] p-5"
            >
              <div className="flex items-center gap-2 text-[#fca5a5]">
                <AlertTriangle className="h-5 w-5" />
                <h2 className="text-sm font-semibold">
                  Failed to load ADR Governance
                </h2>
              </div>

              <p className="mt-2 text-xs text-[#c49ba3]">
                {error instanceof Error
                  ? error.message
                  : "An unexpected error occurred while loading ADRs."}
              </p>

              <button
                type="button"
                onClick={() => refetch()}
                className="mt-4 border border-[#71343c] px-4 py-2 text-xs font-medium text-[#fca5a5] hover:bg-[#43232d]"
              >
                Try again
              </button>
            </div>
          ) : (
            <ADRReviewQueue
              items={data?.items ?? []}
              onSelect={handleSelect}
              isLoading={isLoading}
            />
          )}
        </div>

        {/* Right column */}
        <aside className="flex min-w-0 flex-col gap-4">
          <SanitizationStatusPanel
            counts={counts}
            isLoading={isLoading}
            isError={isError}
          />
          <ReviewChecklistPanel />
        </aside>
      </div>

      <ADRReviewDrawer
        item={selectedItem}
        diff={diff ?? null}
        open={Boolean(selectedItem)}
        onOpenDiff={() => {
          if (selectedItem) {
            router.push(`/adr-governance/${selectedItem.id}/diff`);
          }
        }}
        isDiffLoading={isDiffLoading}
        diffError={
          diffError instanceof Error
            ? diffError.message
            : diffError
              ? "Failed to load ADR diff."
              : null
        }
        canReview={canApprove}
        isSubmitting={isSubmitting}
        canPublishGlobal={canPublishGlobal}
        isPublishing={isPublishing}
        onPublishGlobal={handlePublishGlobal}
        onClose={handleCloseDrawer}
        onApprove={() => {
          setApproveError(null);
          setIsApproveModalOpen(true);
        }}
        onReject={() => {
          setRejectError(null);
          setIsRejectModalOpen(true);
        }}
      />

      {selectedItem && isApproveModalOpen && (
        <ADRApproveModal
          open={isApproveModalOpen}
          adrId={selectedItem.id}
          adrTitle={selectedItem.title}
          isSubmitting={approveMutation.isPending}
          error={approveError}
          onClose={() => {
            setApproveError(null);
            setIsApproveModalOpen(false);
          }}
          onConfirm={handleApprove}
        />
      )}

      {selectedItem && isApprovalSuccessOpen && (
        <ADRApprovalSuccessModal
          open={isApprovalSuccessOpen}
          adrId={selectedItem.id}
          onReturn={() => {
            setIsApprovalSuccessOpen(false);
            setSelectedItem(null);
            setActionError(null);
          }}
        />
      )}

      {selectedItem && isRejectModalOpen && (
        <ADRRejectModal
          open={true}
          adrTitle={selectedItem.title}
          adrId={selectedItem.id}
          isSubmitting={rejectMutation.isPending}
          error={rejectError}
          onClose={() => {
            setRejectError(null);
            setIsRejectModalOpen(false);
          }}
          onConfirm={handleReject}
        />
      )}

      {selectedItem && isRejectionSuccessOpen && (
        <ADRRejectionSuccessModal
          open={isRejectionSuccessOpen}
          adrId={selectedItem.id}
          onReturn={() => {
            setIsRejectionSuccessOpen(false);
            setSelectedItem(null);
            setActionError(null);
          }}
        />
      )}
    </div>
  );
}
