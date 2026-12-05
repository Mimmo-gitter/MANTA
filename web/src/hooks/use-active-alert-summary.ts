"use client";

import { useDashboardStates } from "@/hooks/use-dashboard-state";
import { usePermissions } from "@/hooks/use-permissions";
import { useProjectsQuery } from "@/hooks/use-projects";
import {
  buildRiskAlerts,
  countOpenAlerts,
  countRisks,
  isOpenRisk,
} from "@/lib/risks-alerts";
import { useAuth } from "@/providers/auth-provider";
import type { RiskAlert, RiskSnapshotInput } from "@/types/risks-alerts";

const RECENT_ALERT_LIMIT = 3;

export interface ActiveAlertSummary {
  /** OPEN (unacknowledged) alerts. Drives the red indicators. */
  openCount: number;
  /** OPEN + ACKNOWLEDGED alerts: the "Active Risks" total of the page. */
  activeCount: number;
  criticalOpenCount: number;
  /** Newest OPEN alerts, for the header dropdown. */
  recentOpenAlerts: RiskAlert[];
  isLoading: boolean;
}

/**
 * Read-only alert summary for the shell (header bell + sidebar dot).
 *
 * It shares the React Query cache (project list + dashboard-state snapshots)
 * with the Risks & Alerts page and the Overview page, and deliberately opens
 * NO WebSocket: pages that mount `useDashboardStream` invalidate these same
 * query keys, which updates the shell. On pages without a stream the data is
 * refreshed on mount/focus once it is older than the 30s stale time.
 */
export function useActiveAlertSummary(): ActiveAlertSummary {
  const { isAuthenticated } = useAuth();
  const { can } = usePermissions();
  const enabled = isAuthenticated && can("VIEW_PROJECT_DORA");

  const projectsQuery = useProjectsQuery(enabled);
  const projects = projectsQuery.data ?? [];
  const projectIds = projects.map((project) => project.id);

  const snapshotQueries = useDashboardStates(
    projectIds,
    enabled && projectIds.length > 0,
  );

  const inputs: RiskSnapshotInput[] = [];
  projects.forEach((project, index) => {
    const data = snapshotQueries[index]?.data;
    if (data) {
      inputs.push({
        projectId: project.id,
        projectName: project.name,
        risks: data.active_risks,
      });
    }
  });

  const alerts = buildRiskAlerts(inputs);
  const openAlerts = alerts.filter(isOpenRisk);

  return {
    openCount: countOpenAlerts(alerts),
    activeCount: countRisks(alerts).active,
    criticalOpenCount: countRisks(openAlerts).CRITICAL,
    recentOpenAlerts: openAlerts.slice(0, RECENT_ALERT_LIMIT),
    isLoading:
      projectsQuery.isLoading ||
      (projectIds.length > 0 && snapshotQueries.some((q) => q.isPending)),
  };
}
