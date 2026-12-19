"use client";

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { FileX2, ListChecks, ScrollText, ShieldCheck } from "lucide-react";
import { GovernancePageHeader } from "@/components/ui/governance-theme";
import { useAuditLogsQuery } from "@/hooks/use-audit-logs";
import {
  useAnonymizeContributorMutation,
  useContributorDetailQuery,
  useContributorsQuery,
} from "@/hooks/use-contributors";
import { usePermissions } from "@/hooks/use-permissions";
import { isApiHttpError } from "@/lib/api-client";
import {
  buildErasureReceipt,
  computeDirectoryKpis,
  CONTRIBUTOR_ERASURE_AUDIT_OPERATION,
  describeErasureError,
  isForbiddenError,
} from "@/lib/contributors-api";
import { getPrimaryRoleLabel } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";
import type {
  ContributorSummaryResponse,
  ErasureAttemptState,
} from "@/types/contributors";
import {
  COMPLIANCE_AUDIT_PAGE_SIZE,
  ComplianceAuditPanel,
  type ComplianceAuditQueryState,
} from "./compliance-audit-panel";
import { ContributorDetailsDrawer } from "./contributor-details-drawer";
import { ContributorsTable } from "./contributors-table";
import { ErasureConfirmationModal } from "./erasure-confirmation-modal";
import { InitiateErasureModal } from "./initiate-erasure-modal";
import { PrivacyAccessRestricted } from "./privacy-access-restricted";
import {
  PrivacyErasureKpi,
  PrivacyErasureKpiSkeleton,
} from "./privacy-erasure-kpi";
import {
  DESTRUCTIVE_BUTTON_CLASS,
  PRIVACY_FOCUS_RING,
} from "./privacy-primitives";

type WorkspaceTab = "contributors" | "audit";

const BREADCRUMBS = [
  { label: "Administration" },
  { label: "Privacy & Compliance" },
];
const PAGE_TITLE = "Privacy & Erasure";

/** Tenant Admin GDPR Article 17 contributor erasure workspace (TASK-417-2). */
export function PrivacyErasureWorkspace() {
  const { tenantName } = useAuth();
  const { can, roles } = usePermissions();
  const canViewDirectory = can("MANAGE_TENANT_USERS_AND_ROLES");
  const canErase = can("ANONYMIZE_CONTRIBUTOR");
  const canViewAudit = can("VIEW_AUDIT_LOG");

  const contributorsQuery = useContributorsQuery(canViewDirectory);
  const anonymizeMutation = useAnonymizeContributorMutation();

  const [activeTab, setActiveTab] = useState<WorkspaceTab>("contributors");
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const [drawerSnapshot, setDrawerSnapshot] =
    useState<ContributorSummaryResponse | null>(null);
  const [initiateOpen, setInitiateOpen] = useState(false);
  const [confirmTarget, setConfirmTarget] =
    useState<ContributorSummaryResponse | null>(null);
  const [confirmSession, setConfirmSession] = useState(0);
  const [attempts, setAttempts] = useState<Record<string, ErasureAttemptState>>(
    {},
  );
  const [attentionIds, setAttentionIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [verifyRequested, setVerifyRequested] = useState(false);
  const [auditQueryState, setAuditQueryState] =
    useState<ComplianceAuditQueryState>({
      actor: "",
      outcome: "",
      page: 0,
    });

  // Synchronous guard against double submission (state updates are async).
  const inFlightRef = useRef(false);
  const tabRefs = useRef<Record<WorkspaceTab, HTMLButtonElement | null>>({
    contributors: null,
    audit: null,
  });

  const directoryForbidden =
    !canViewDirectory ||
    (contributorsQuery.isError && isForbiddenError(contributorsQuery.error));

  const contributors = useMemo(
    () => contributorsQuery.data ?? [],
    [contributorsQuery.data],
  );
  const activeContributors = useMemo(
    () => contributors.filter((c) => !c.is_erased),
    [contributors],
  );
  const kpis = useMemo(
    () => computeDirectoryKpis(contributors),
    [contributors],
  );

  const tenantLabel = tenantName?.trim() || "Tenant name unavailable";
  const isInitialLoading = contributorsQuery.isPending && canViewDirectory;

  const auditParams = useMemo(
    () => ({
      operation: CONTRIBUTOR_ERASURE_AUDIT_OPERATION,
      actor: auditQueryState.actor || undefined,
      outcome: auditQueryState.outcome || undefined,
      limit: COMPLIANCE_AUDIT_PAGE_SIZE,
      offset: auditQueryState.page * COMPLIANCE_AUDIT_PAGE_SIZE,
    }),
    [auditQueryState],
  );
  const auditQuery = useAuditLogsQuery(
    auditParams,
    canViewAudit && !directoryForbidden,
  );

  const drawerContributor = useMemo(() => {
    if (!drawerId) return null;
    return (
      contributors.find((c) => c.pseudonym_id === drawerId) ?? drawerSnapshot
    );
  }, [contributors, drawerId, drawerSnapshot]);

  const detailQuery = useContributorDetailQuery(drawerId, verifyRequested);

  const isSubmitting = anonymizeMutation.isPending;

  const openDrawer = useCallback((contributor: ContributorSummaryResponse) => {
    setDrawerId(contributor.pseudonym_id);
    setDrawerSnapshot(contributor);
    setVerifyRequested(false);
  }, []);

  const closeDrawer = useCallback(() => {
    if (inFlightRef.current) return;
    setAttempts((prev) => {
      if (!drawerId || !(drawerId in prev)) return prev;
      const next = { ...prev };
      delete next[drawerId];
      return next;
    });
    setDrawerId(null);
    setVerifyRequested(false);
  }, [drawerId]);

  const requestConfirmation = useCallback(
    (contributor: ContributorSummaryResponse) => {
      if (!canErase || contributor.is_erased || inFlightRef.current) return;
      // Ensure the drawer is mounted beneath the confirmation dialog (top-layer order).
      if (drawerId !== contributor.pseudonym_id) openDrawer(contributor);
      setConfirmSession((n) => n + 1);
      setConfirmTarget(contributor);
    },
    [canErase, drawerId, openDrawer],
  );

  const cancelConfirmation = useCallback(() => {
    if (inFlightRef.current) return;
    setConfirmTarget(null);
  }, []);

  const executeErasure = useCallback(
    (contributor: ContributorSummaryResponse) => {
      if (inFlightRef.current || anonymizeMutation.isPending || !canErase)
        return;
      inFlightRef.current = true;
      const pseudonymId = contributor.pseudonym_id;

      setVerifyRequested(false);
      setAttempts((prev) => {
        const next = { ...prev };
        delete next[pseudonymId];
        return next;
      });

      anonymizeMutation.mutate(
        { pseudonymId },
        {
          onSuccess: (response) => {
            setAttempts((prev) => ({
              ...prev,
              [pseudonymId]: { kind: "success", response },
            }));
            const tone = buildErasureReceipt(response).tone;
            if (
              tone === "attention_queued" ||
              tone === "attention_incomplete"
            ) {
              setAttentionIds((prev) => new Set(prev).add(pseudonymId));
            }
          },
          onError: (error) => {
            setAttempts((prev) => ({
              ...prev,
              [pseudonymId]: {
                kind: "error",
                error: describeErasureError(error),
              },
            }));
          },
          onSettled: () => {
            inFlightRef.current = false;
            setConfirmTarget(null);
          },
        },
      );
    },
    [anonymizeMutation, canErase],
  );

  const handleVerify = useCallback(() => {
    if (verifyRequested) {
      void detailQuery.refetch();
    } else {
      setVerifyRequested(true);
    }
  }, [detailQuery, verifyRequested]);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!canViewAudit) return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const next: WorkspaceTab =
        activeTab === "contributors" ? "audit" : "contributors";
      setActiveTab(next);
      tabRefs.current[next]?.focus();
    }
  };

  const verificationErrorMessage = detailQuery.error
    ? isApiHttpError(detailQuery.error) && detailQuery.error.status === 404
      ? "Contributor no longer exists in this tenant."
      : detailQuery.error.message
    : null;

  if (directoryForbidden) {
    return (
      <div
        data-testid="privacy-erasure-workspace"
        className="min-h-full p-4 sm:p-6 lg:p-8"
      >
        <GovernancePageHeader breadcrumbs={BREADCRUMBS} title={PAGE_TITLE} />
        <PrivacyAccessRestricted
          currentRoleLabel={getPrimaryRoleLabel(roles)}
          deniedByServer={canViewDirectory}
        />
      </div>
    );
  }

  const attempt = drawerId ? (attempts[drawerId] ?? null) : null;

  return (
    <div
      data-testid="privacy-erasure-workspace"
      className="min-h-full space-y-5 p-4 sm:p-6 lg:p-8"
    >
      <GovernancePageHeader
        breadcrumbs={BREADCRUMBS}
        title={PAGE_TITLE}
        subtitle="Manage contributor data-erasure requests and monitor tenant-scoped compliance operations."
        action={
          canErase ? (
            <button
              type="button"
              onClick={() => setInitiateOpen(true)}
              disabled={
                isInitialLoading ||
                activeContributors.length === 0 ||
                isSubmitting
              }
              title={
                !isInitialLoading && activeContributors.length === 0
                  ? "No active contributors to erase"
                  : undefined
              }
              data-testid="initiate-erasure-button"
              className={cn(DESTRUCTIVE_BUTTON_CLASS, "h-10")}
            >
              <FileX2 className="size-4" aria-hidden="true" />
              Initiate Erasure
            </button>
          ) : undefined
        }
      />

      <div
        role="note"
        className="flex items-start gap-3 rounded-xl border border-[#38bdf8]/45 bg-[#0f1f2c] px-4 py-3 text-[0.84375rem] leading-5 text-[#e2e8f0]"
      >
        <ShieldCheck
          className="mt-0.5 size-4 shrink-0 text-[#38bdf8]"
          aria-hidden="true"
        />
        <p>
          Personal data is handled within the active tenant boundary. Erasure
          operations are sensitive and require explicit administrator
          confirmation.
        </p>
      </div>

      {isInitialLoading ? (
        <PrivacyErasureKpiSkeleton />
      ) : (
        <PrivacyErasureKpi
          kpis={kpis}
          sessionAttentionCount={attentionIds.size}
        />
      )}

      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-[#262d3d]">
        <div
          role="tablist"
          aria-label="Privacy workspace sections"
          className="flex max-w-full gap-1 overflow-x-auto"
        >
          {[
            {
              id: "contributors" as const,
              label: "Contributors",
              icon: ListChecks,
              count: isInitialLoading ? null : contributors.length,
            },
            ...(canViewAudit
              ? [
                  {
                    id: "audit" as const,
                    label: "Compliance Audit",
                    icon: ScrollText,
                    count: auditQuery.data ? auditQuery.data.total : null,
                  },
                ]
              : []),
          ].map((tab) => {
            const selected = activeTab === tab.id;
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  tabRefs.current[tab.id] = node;
                }}
                type="button"
                role="tab"
                id={`privacy-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls={`privacy-tabpanel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={handleTabKeyDown}
                data-testid={`privacy-tab-${tab.id}`}
                className={cn(
                  "-mb-px inline-flex items-center gap-2 border-b-2 px-4 pb-3 pt-2 text-[0.875rem] font-medium transition-colors",
                  PRIVACY_FOCUS_RING,
                  selected
                    ? "border-[#00e599] text-[#00e599]"
                    : "border-transparent text-[#94a3b8] hover:text-[#e2e8f0]",
                )}
              >
                <Icon className="size-4" aria-hidden="true" />
                {tab.label}
                {tab.count !== null && (
                  <span
                    className={cn(
                      "rounded-md px-1.5 py-0.5 font-mono text-[0.6875rem]",
                      selected
                        ? "bg-[#0f3327] text-[#00e599]"
                        : "bg-[#262d3d] text-[#94a3b8]",
                    )}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div
        role="tabpanel"
        id="privacy-tabpanel-contributors"
        aria-labelledby="privacy-tab-contributors"
        hidden={activeTab !== "contributors"}
      >
        <ContributorsTable
          contributors={contributors}
          isLoading={isInitialLoading}
          isFetching={contributorsQuery.isFetching}
          error={contributorsQuery.isError ? contributorsQuery.error : null}
          onRetry={() => void contributorsQuery.refetch()}
          selectedId={drawerId}
          onInspect={openDrawer}
        />
      </div>

      {canViewAudit && (
        <div
          role="tabpanel"
          id="privacy-tabpanel-audit"
          aria-labelledby="privacy-tab-audit"
          hidden={activeTab !== "audit"}
        >
          <ComplianceAuditPanel
            canView={canViewAudit}
            data={auditQuery.data}
            isPending={auditQuery.isPending}
            isFetching={auditQuery.isFetching}
            error={auditQuery.isError ? auditQuery.error : null}
            query={auditQueryState}
            onQueryChange={setAuditQueryState}
            onRefresh={() => void auditQuery.refetch()}
          />
        </div>
      )}

      {/* Render order matters: the drawer must enter the top layer before the confirmation. */}
      <ContributorDetailsDrawer
        open={Boolean(drawerId && drawerContributor)}
        contributor={drawerContributor}
        tenantName={tenantName}
        attempt={attempt}
        isSubmitting={isSubmitting}
        canErase={canErase}
        canViewAudit={canViewAudit}
        tenantLabel={tenantLabel}
        verification={{
          isFetching: detailQuery.isFetching,
          result: verifyRequested ? (detailQuery.data ?? null) : null,
          errorMessage: verifyRequested ? verificationErrorMessage : null,
          onVerify: handleVerify,
        }}
        onClose={closeDrawer}
        onRequestErasure={requestConfirmation}
        onViewAudit={() => {
          closeDrawer();
          setActiveTab("audit");
        }}
      />

      {canErase && (
        <>
          <InitiateErasureModal
            open={initiateOpen}
            activeContributors={activeContributors}
            initialPseudonymId={drawerId}
            tenantName={tenantName}
            tenantLabel={tenantLabel}
            onCancel={() => setInitiateOpen(false)}
            onContinue={(contributor) => {
              setInitiateOpen(false);
              requestConfirmation(contributor);
            }}
          />
          <ErasureConfirmationModal
            key={confirmSession}
            open={Boolean(confirmTarget)}
            contributor={confirmTarget}
            tenantName={tenantName}
            tenantLabel={tenantLabel}
            isSubmitting={isSubmitting}
            onCancel={cancelConfirmation}
            onConfirm={executeErasure}
          />
        </>
      )}
    </div>
  );
}
