"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { RiskAcknowledgeModal } from "@/components/risks-alerts/risk-acknowledge-modal";
import {
  RiskAcknowledgedBanner,
  type AcknowledgedBannerItem,
} from "@/components/risks-alerts/risk-acknowledged-banner";
import { RiskActiveFilters } from "@/components/risks-alerts/risk-active-filters";
import {
  RiskAlertList,
  RiskAlertListSkeleton,
  RiskEmptyState,
  RiskErrorState,
  RiskNoAccessState,
  RiskNoMatchState,
} from "@/components/risks-alerts/risk-alert-list";
import { RiskDetailPanel } from "@/components/risks-alerts/risk-detail-panel";
import { RiskFiltersBar } from "@/components/risks-alerts/risk-filters";
import { RiskStatusBar } from "@/components/risks-alerts/risk-status-bar";
import { RiskSummaryCards } from "@/components/risks-alerts/risk-summary-cards";
import { RiskToasts } from "@/components/risks-alerts/risk-toasts";
import { RisksAlertsHeader } from "@/components/risks-alerts/risks-alerts-header";
import { usePermissions } from "@/hooks/use-permissions";
import { useRisksAlerts } from "@/hooks/use-risks-alerts";
import { getPrimaryRoleLabel } from "@/lib/permissions";
import type { AcknowledgeInput } from "@/lib/risk-acknowledge";
import {
  DEFAULT_RISK_FILTERS,
  countRisks,
  filterRiskAlerts,
  formatShortRiskId,
  hasActiveFilters,
} from "@/lib/risks-alerts";
import { downloadRisksCsv } from "@/lib/risks-alerts-export";
import {
  buildAcknowledgeSummary,
  findRiskRepository,
  getConfigureAlertRulesHref,
  getStreamPresentation,
} from "@/lib/risks-alerts-presentation";
import { useAuth } from "@/providers/auth-provider";
import type { RiskAlert, RiskFilters } from "@/types/risks-alerts";

const CLOCK_TICK_MS = 30_000;

export default function RisksAlertsPage() {
  const { can, roles } = usePermissions();
  const { displayName } = useAuth();
  const canEditProjects = can("MANAGE_WEBHOOK_INTEGRATIONS");

  const [filters, setFilters] = useState<RiskFilters>(DEFAULT_RISK_FILTERS);
  const [selectedRiskId, setSelectedRiskId] = useState<string | null>(null);
  const [acknowledgeTargetId, setAcknowledgeTargetId] = useState<string | null>(
    null,
  );
  const [ackBanner, setAckBanner] = useState<AcknowledgedBannerItem | null>(
    null,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  const risks = useRisksAlerts(filters);
  const { alerts, projects, stream } = risks;

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const streamPresentation = useMemo(
    () => getStreamPresentation(stream.status, stream.isResyncing),
    [stream.status, stream.isResyncing],
  );

  const statusCounts = useMemo(() => {
    const open = alerts.filter((a) => a.status.toUpperCase() === "OPEN").length;
    const acknowledged = alerts.filter(
      (a) => a.status.toUpperCase() === "ACKNOWLEDGED",
    ).length;
    return { open, acknowledged, all: alerts.length };
  }, [alerts]);

  const openCounts = useMemo(() => {
    const open = alerts.filter((a) => a.status.toUpperCase() === "OPEN");
    return {
      CRITICAL: countRisks(open).CRITICAL,
      HIGH: countRisks(open).HIGH,
      MEDIUM: countRisks(open).MEDIUM,
    };
  }, [alerts]);

  // Denominator of "Showing X of Y": alerts inside the chosen status scope.
  const scopeCount = useMemo(
    () =>
      filterRiskAlerts(alerts, {
        ...DEFAULT_RISK_FILTERS,
        status: filters.status,
      }).length,
    [alerts, filters.status],
  );

  const projectNames = useMemo(
    () =>
      new Map(projects.map((project) => [project.id, project.name] as const)),
    [projects],
  );
  const availableRiskIds = useMemo(
    () => new Set(alerts.map((alert) => alert.id)),
    [alerts],
  );

  const selectedAlert: RiskAlert | null = useMemo(
    () => alerts.find((alert) => alert.id === selectedRiskId) ?? null,
    [alerts, selectedRiskId],
  );

  const closeDrawer = useCallback(() => setSelectedRiskId(null), []);
  const openAlert = useCallback(
    (alert: RiskAlert) => setSelectedRiskId(alert.id),
    [],
  );
  const openByRiskId = useCallback(
    (riskId: string) => setSelectedRiskId(riskId),
    [],
  );

  // --- acknowledge confirmation modal ---------------------------------------
  // The modal only exists for a risk that is still OPEN: when the risk is
  // acknowledged (here or by someone else, via the stream) it closes by itself.
  const acknowledgeTarget = useMemo(() => {
    const alert = alerts.find(
      (candidate) => candidate.id === acknowledgeTargetId,
    );
    return alert && alert.status.toUpperCase() === "OPEN" ? alert : null;
  }, [alerts, acknowledgeTargetId]);

  const acknowledgeSummary = useMemo(() => {
    if (!acknowledgeTarget) return null;
    const project =
      projects.find((p) => p.id === acknowledgeTarget.projectId) ?? null;
    const detail = risks.riskDetails.get(acknowledgeTarget.id) ?? null;
    const repositories = project?.repositories ?? [];
    const repository =
      findRiskRepository(detail, repositories) ??
      (repositories.length === 1 ? repositories[0] : null);
    return buildAcknowledgeSummary({
      id: acknowledgeTarget.id,
      type: acknowledgeTarget.type,
      subjectType: acknowledgeTarget.subject_type,
      detail,
      createdAt: acknowledgeTarget.created_at,
      nowMs,
      staleThresholdHours: project?.pr_stale_threshold_hours ?? null,
      repository,
      repositoryCount: repositories.length,
    });
    // `nowMs` is intentionally excluded: the modal facts must not tick while it is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acknowledgeTarget, projects, risks.riskDetails]);

  const { clearAcknowledgeError, acknowledge } = risks;

  const requestAcknowledge = useCallback(
    (alert: RiskAlert) => {
      clearAcknowledgeError(alert.id);
      setAcknowledgeTargetId(alert.id);
    },
    [clearAcknowledgeError],
  );

  const cancelAcknowledge = useCallback(() => {
    if (acknowledgeTargetId) clearAcknowledgeError(acknowledgeTargetId);
    setAcknowledgeTargetId(null);
  }, [acknowledgeTargetId, clearAcknowledgeError]);

  const confirmAcknowledge = useCallback(
    async (input: AcknowledgeInput) => {
      if (!acknowledgeTarget) return;
      const outcome = await acknowledge(acknowledgeTarget, input);
      if (!outcome) return; // failure: the modal stays open with the error
      setAcknowledgeTargetId(null);
      // Only a backend-confirmed acknowledgement produces the notification.
      const detail = risks.riskDetails.get(acknowledgeTarget.id) ?? null;
      setAckBanner((previous) => ({
        id: (previous?.id ?? 0) + 1,
        reference:
          detail?.kind === "stale_pr" && detail.prNumber !== null
            ? `#${detail.prNumber}`
            : formatShortRiskId(acknowledgeTarget.id),
        auditReference: outcome.auditReference,
        actorName: displayName || null,
      }));
    },
    [acknowledge, acknowledgeTarget, displayName, risks.riskDetails],
  );

  // Must be stable: the banner restarts its timers when this identity changes.
  const dismissAckBanner = useCallback(() => setAckBanner(null), []);

  const configureHref = canEditProjects
    ? getConfigureAlertRulesHref(projects, filters.projectId)
    : null;

  const drawerSettingsHref =
    canEditProjects && selectedAlert
      ? getConfigureAlertRulesHref(projects, selectedAlert.projectId)
      : null;

  const handleExport = useCallback(() => {
    downloadRisksCsv(risks.visibleAlerts);
  }, [risks.visibleAlerts]);

  if (!risks.hasAccess) {
    return (
      <div className="flex w-full flex-col gap-[20px] px-[20px] py-[24px] lg:px-[32px]">
        <RiskNoAccessState />
      </div>
    );
  }

  let feed: React.ReactNode;
  if (risks.isLoading) {
    feed = <RiskAlertListSkeleton />;
  } else if (risks.isFatalError) {
    feed = (
      <RiskErrorState
        message={risks.errorMessage}
        onRetry={risks.refresh}
        isRetrying={risks.isRefreshing}
      />
    );
  } else if (projects.length === 0) {
    feed = <RiskEmptyState hasProjects={false} />;
  } else if (risks.visibleAlerts.length > 0) {
    feed = (
      <RiskAlertList
        alerts={risks.visibleAlerts}
        newRiskIds={risks.newRiskIds}
        selectedRiskId={selectedRiskId}
        nowMs={nowMs}
        onOpen={openAlert}
        canAcknowledge={risks.canAcknowledge}
        acknowledgingRiskIds={risks.acknowledgingRiskIds}
        acknowledgeErrors={risks.acknowledgeErrors}
        onAcknowledge={requestAcknowledge}
        riskDetails={risks.riskDetails}
      />
    );
  } else if (hasActiveFilters(filters)) {
    feed = (
      <RiskNoMatchState onClear={() => setFilters(DEFAULT_RISK_FILTERS)} />
    );
  } else {
    feed = <RiskEmptyState hasProjects />;
  }

  return (
    <div
      data-testid="risks-alerts-page"
      className="flex w-full min-w-0 flex-col gap-[16px] px-[20px] py-[24px] lg:px-[24px]"
    >
      <RiskAcknowledgedBanner banner={ackBanner} onDismiss={dismissAckBanner} />

      <RisksAlertsHeader
        stream={streamPresentation}
        exportCount={risks.visibleAlerts.length}
        onExport={handleExport}
        configureHref={configureHref}
      />

      <RiskSummaryCards
        counts={risks.counts}
        openCounts={openCounts}
        activeSeverity={filters.severity}
        stream={streamPresentation}
        isLoading={risks.isLoading}
        onSelectSeverity={(severity) =>
          setFilters((prev) => ({ ...prev, severity }))
        }
      />

      <div
        data-testid="risk-filter-panel"
        className="flex w-full flex-col gap-[12px] rounded-[8px] bg-[#131722] p-[12px]"
      >
        <RiskFiltersBar
          filters={filters}
          onChange={setFilters}
          projects={projects}
          counts={risks.counts}
          statusCounts={statusCounts}
          disabled={risks.isLoading || risks.isFatalError}
        />

        <RiskActiveFilters
          filters={filters}
          onChange={setFilters}
          projects={projects}
          shownCount={risks.visibleAlerts.length}
          scopeCount={scopeCount}
        />
      </div>

      {feed}

      <RiskStatusBar
        stream={streamPresentation}
        projectCount={projects.length}
        lastSnapshotAt={risks.lastSnapshotAt}
        isRefreshing={risks.isRefreshing}
        failedProjectCount={risks.failedProjectCount}
        isSnapshotLimitReached={risks.isSnapshotLimitReached}
        onRefresh={risks.refresh}
      />

      <RiskDetailPanel
        alert={selectedAlert}
        project={
          selectedAlert
            ? (projects.find(
                (project) => project.id === selectedAlert.projectId,
              ) ?? null)
            : null
        }
        detail={
          selectedAlert
            ? (risks.riskDetails.get(selectedAlert.id) ?? null)
            : null
        }
        isLive={streamPresentation.tone === "live"}
        open={selectedAlert !== null}
        nowMs={nowMs}
        onClose={closeDrawer}
        settingsHref={drawerSettingsHref}
        canAcknowledge={risks.canAcknowledge}
        isAcknowledging={
          selectedAlert
            ? risks.acknowledgingRiskIds.has(selectedAlert.id)
            : false
        }
        acknowledgeError={
          selectedAlert
            ? (risks.acknowledgeErrors.get(selectedAlert.id) ?? null)
            : null
        }
        onAcknowledge={requestAcknowledge}
      />

      <RiskAcknowledgeModal
        open={acknowledgeTarget !== null}
        summary={acknowledgeSummary}
        owner={{ name: displayName, role: getPrimaryRoleLabel(roles) }}
        isSubmitting={
          acknowledgeTarget
            ? risks.acknowledgingRiskIds.has(acknowledgeTarget.id)
            : false
        }
        errorMessage={
          acknowledgeTarget
            ? (risks.acknowledgeErrors.get(acknowledgeTarget.id) ?? null)
            : null
        }
        onCancel={cancelAcknowledge}
        onConfirm={confirmAcknowledge}
      />

      <RiskToasts
        toasts={risks.toasts}
        projectNames={projectNames}
        availableRiskIds={availableRiskIds}
        onDismiss={risks.dismissToast}
        onOpen={openByRiskId}
      />
    </div>
  );
}
