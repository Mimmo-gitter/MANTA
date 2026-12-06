"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";

import {
  dashboardStateQueryKeys,
  useDashboardStates,
} from "@/hooks/use-dashboard-state";
import {
  useDashboardStream,
  type DashboardStreamEvent,
} from "@/hooks/use-dashboard-stream";
import { usePermissions } from "@/hooks/use-permissions";
import { useProjectsQuery } from "@/hooks/use-projects";
import {
  SNAPSHOT_RISK_LIMIT,
  buildRiskAlerts,
  countRisks,
  filterRiskAlerts,
  parseRiskDetectedEvent,
  shouldToastRiskEvent,
} from "@/lib/risks-alerts";
import { acknowledgeRisk } from "@/lib/risk-acknowledge-api";
import {
  applyRiskAcknowledgement,
  getAcknowledgeErrorMessage,
  isStaleStateError,
  parseRiskAcknowledgedEvent,
  toAcknowledgeOutcome,
  toRiskAcknowledgement,
  type AcknowledgeInput,
  type AcknowledgeOutcome,
  type RiskAcknowledgement,
} from "@/lib/risk-acknowledge";
import { getEarliestStreamId } from "@/lib/stream-seq";
import type { DashboardStateResponse } from "@/types/dashboard-state";
import { useAuth } from "@/providers/auth-provider";
import type { ProjectItem } from "@/types/project";
import type {
  RiskAlert,
  RiskCounts,
  RiskEventDetail,
  RiskFilters,
  RiskSnapshotInput,
  RiskToastItem,
} from "@/types/risks-alerts";

const MAX_VISIBLE_TOASTS = 3;
const MAX_TRACKED_RISK_IDS = 200;

function rememberBounded(set: Set<string>, value: string) {
  set.add(value);
  if (set.size > MAX_TRACKED_RISK_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export interface UseRisksAlertsResult {
  /** False when the user lacks VIEW_PROJECT_DORA (nothing is requested). */
  hasAccess: boolean;
  projects: ProjectItem[];
  alerts: RiskAlert[];
  visibleAlerts: RiskAlert[];
  counts: RiskCounts;
  /** Risk ids that arrived live (genuinely new) during this session. */
  newRiskIds: ReadonlySet<string>;
  /** Payload details (PR number, idle hours, incident count…) of risks that arrived live. */
  riskDetails: ReadonlyMap<string, RiskEventDetail>;
  toasts: RiskToastItem[];
  dismissToast: (key: string) => void;
  /** Same permission the backend enforces on the acknowledge endpoint. */
  canAcknowledge: boolean;
  /**
   * Acknowledge a risk. Never optimistic: state changes only after the backend confirms.
   * Resolves with the backend-confirmed outcome, or null when nothing was acknowledged
   * (request failed, no access, risk not OPEN, or a request is already in flight).
   */
  acknowledge: (
    alert: Pick<RiskAlert, "id" | "projectId" | "status">,
    input: AcknowledgeInput,
  ) => Promise<AcknowledgeOutcome | null>;
  /** Forget the last acknowledge error of a risk (e.g. when the modal opens). */
  clearAcknowledgeError: (riskId: string) => void;
  /** Risk ids with an acknowledge request in flight. */
  acknowledgingRiskIds: ReadonlySet<string>;
  /** Last acknowledge error per risk id (cleared on the next attempt or on success). */
  acknowledgeErrors: ReadonlyMap<string, string>;
  isLoading: boolean;
  /** The project list or every snapshot failed, so nothing can be shown. */
  isFatalError: boolean;
  errorMessage: string | null;
  failedProjectCount: number;
  isRefreshing: boolean;
  refresh: () => void;
  /** Newest `generated_at` among the loaded snapshots, or null. */
  lastSnapshotAt: string | null;
  /** True when a project returned the maximum number of risks the API allows. */
  isSnapshotLimitReached: boolean;
  stream: ReturnType<typeof useDashboardStream>;
}

export function useRisksAlerts(filters: RiskFilters): UseRisksAlertsResult {
  const { isAuthenticated } = useAuth();
  const { can } = usePermissions();
  const hasAccess = can("VIEW_PROJECT_DORA");
  const enabled = isAuthenticated && hasAccess;
  const queryClient = useQueryClient();

  const projectsQuery = useProjectsQuery(enabled);
  const projects = useMemo(
    () => projectsQuery.data ?? [],
    [projectsQuery.data],
  );
  const projectIds = useMemo(
    () => projects.map((project) => project.id),
    [projects],
  );

  const snapshotQueries = useDashboardStates(
    projectIds,
    enabled && projectIds.length > 0,
  );

  const snapshotsSettled =
    projectIds.length > 0 && snapshotQueries.every((query) => !query.isPending);

  // Only projects whose snapshot loaded are streamed: the stream hook's
  // REPLAY_GAP resync fetches every id it is given, so a forbidden or failing
  // project must not be included.
  const loadedProjectIds = projects
    .filter((_, index) => Boolean(snapshotQueries[index]?.data))
    .map((project) => project.id);

  // The tenant stream is ONE stream; each snapshot carries the tenant-wide tail
  // read before its own DB query. The EARLIEST cursor is the only safe resume
  // point (the maximum could skip events a slower snapshot does not contain).
  const snapshotCursors = snapshotQueries
    .map((query) => query.data?.last_seq)
    .filter((seq): seq is string => typeof seq === "string" && seq.length > 0);

  let earliestSnapshotSeq: string | null = null;
  try {
    earliestSnapshotSeq = snapshotsSettled
      ? getEarliestStreamId(snapshotCursors)
      : null;
  } catch {
    earliestSnapshotSeq = null;
  }

  const snapshotInputs: RiskSnapshotInput[] = [];
  projects.forEach((project, index) => {
    const data = snapshotQueries[index]?.data;
    if (data) {
      snapshotInputs.push({
        projectId: project.id,
        projectName: project.name,
        risks: data.active_risks,
      });
    }
  });

  const snapshotKey = snapshotQueries
    .map((query) => query.dataUpdatedAt)
    .join("|");
  const projectsKey = projectIds.join("|");

  const alerts = useMemo(
    () => buildRiskAlerts(snapshotInputs),
    // snapshotInputs is derived from the query state captured by these keys.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshotKey, projectsKey],
  );

  const counts = useMemo(() => countRisks(alerts), [alerts]);
  const visibleAlerts = useMemo(
    () => filterRiskAlerts(alerts, filters),
    [alerts, filters],
  );

  // --- live `risk.detected` handling -------------------------------------
  const alertsRef = useRef<RiskAlert[]>(alerts);
  const loadedProjectIdsRef = useRef<ReadonlySet<string>>(new Set());
  const floorSeqRef = useRef<string | null>(null);
  const toastedRiskIdsRef = useRef<Set<string>>(new Set());

  const [newRiskIds, setNewRiskIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [riskDetails, setRiskDetails] = useState<
    ReadonlyMap<string, RiskEventDetail>
  >(() => new Map<string, RiskEventDetail>());
  const [toasts, setToasts] = useState<RiskToastItem[]>([]);

  const loadedProjectKey = loadedProjectIds.join("|");

  useEffect(() => {
    alertsRef.current = alerts;
  }, [alerts]);

  useEffect(() => {
    loadedProjectIdsRef.current = new Set(
      loadedProjectKey ? loadedProjectKey.split("|") : [],
    );
  }, [loadedProjectKey]);

  // Captured once, from the first settled load: everything at or before this
  // stream id is already reflected in every loaded snapshot.
  useEffect(() => {
    if (floorSeqRef.current === null && earliestSnapshotSeq) {
      floorSeqRef.current = earliestSnapshotSeq;
    }
  }, [earliestSnapshotSeq]);

  // --- acknowledge ---------------------------------------------------------
  // The snapshot cache is the single source of truth for `alerts`, so both the
  // HTTP response and the `risk.acknowledged` stream event patch it the same
  // (idempotent) way.
  const applyAcknowledgement = useCallback(
    (ack: RiskAcknowledgement) => {
      queryClient.setQueryData<DashboardStateResponse>(
        dashboardStateQueryKeys.project(ack.projectId),
        (current) =>
          current ? applyRiskAcknowledgement(current, ack) : current,
      );
    },
    [queryClient],
  );

  const inFlightAcknowledgeRef = useRef<Set<string>>(new Set());
  const [acknowledgingRiskIds, setAcknowledgingRiskIds] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const [acknowledgeErrors, setAcknowledgeErrors] = useState<
    ReadonlyMap<string, string>
  >(() => new Map<string, string>());

  const acknowledge = useCallback(
    async (
      target: Pick<RiskAlert, "id" | "projectId" | "status">,
      input: AcknowledgeInput,
    ): Promise<AcknowledgeOutcome | null> => {
      if (!hasAccess) return null;
      if (target.status.toUpperCase() !== "OPEN") return null;
      // Synchronous guard: a double click never sends a second request.
      if (inFlightAcknowledgeRef.current.has(target.id)) return null;
      inFlightAcknowledgeRef.current.add(target.id);

      setAcknowledgingRiskIds((previous) => new Set(previous).add(target.id));
      setAcknowledgeErrors((previous) => {
        if (!previous.has(target.id)) return previous;
        const next = new Map(previous);
        next.delete(target.id);
        return next;
      });

      try {
        const response = await acknowledgeRisk(
          target.projectId,
          target.id,
          input,
        );
        applyAcknowledgement(toRiskAcknowledgement(response));
        return toAcknowledgeOutcome(response);
      } catch (error) {
        // The cached risk is left untouched: it stays OPEN.
        setAcknowledgeErrors((previous) =>
          new Map(previous).set(target.id, getAcknowledgeErrorMessage(error)),
        );
        if (isStaleStateError(error)) {
          void queryClient.invalidateQueries({
            queryKey: dashboardStateQueryKeys.project(target.projectId),
          });
        }
        return null;
      } finally {
        inFlightAcknowledgeRef.current.delete(target.id);
        setAcknowledgingRiskIds((previous) => {
          const next = new Set(previous);
          next.delete(target.id);
          return next;
        });
      }
    },
    [applyAcknowledgement, hasAccess, queryClient],
  );

  const clearAcknowledgeError = useCallback((riskId: string) => {
    setAcknowledgeErrors((previous) => {
      if (!previous.has(riskId)) return previous;
      const next = new Map(previous);
      next.delete(riskId);
      return next;
    });
  }, []);

  const handleEvent = useCallback(
    (event: DashboardStreamEvent) => {
      const acknowledged = parseRiskAcknowledgedEvent(event);
      if (acknowledged) {
        // Same guard as risk.detected: only projects with a verified snapshot.
        if (loadedProjectIdsRef.current.has(acknowledged.projectId)) {
          applyAcknowledgement(acknowledged);
        }
        return;
      }

      const detected = parseRiskDetectedEvent(event);
      if (!detected) return;

      // Ignore events for projects this user has no verified snapshot for.
      if (!loadedProjectIdsRef.current.has(detected.projectId)) return;

      const isNew = shouldToastRiskEvent({
        seq: detected.seq,
        riskId: detected.riskId,
        floorSeq: floorSeqRef.current,
        knownRiskIds: new Set(alertsRef.current.map((alert) => alert.id)),
        toastedRiskIds: toastedRiskIdsRef.current,
      });

      if (!isNew) return;

      rememberBounded(toastedRiskIdsRef.current, detected.riskId);

      setNewRiskIds((previous) => {
        const next = new Set(previous);
        next.add(detected.riskId);
        return next;
      });

      const liveDetail = detected.detail;
      if (liveDetail) {
        setRiskDetails((previous) => {
          const next = new Map(previous);
          next.set(detected.riskId, liveDetail);
          if (next.size > MAX_TRACKED_RISK_IDS) {
            const oldest = next.keys().next().value;
            if (oldest !== undefined) next.delete(oldest);
          }
          return next;
        });
      }

      setToasts((previous) =>
        [
          {
            key: detected.seq,
            riskId: detected.riskId,
            projectId: detected.projectId,
            riskType: detected.riskType,
            severity: detected.severity,
            detail: detected.detail,
          },
          ...previous,
        ].slice(0, MAX_VISIBLE_TOASTS),
      );
    },
    [applyAcknowledgement],
  );

  const dismissToast = useCallback((key: string) => {
    setToasts((previous) => previous.filter((toast) => toast.key !== key));
  }, []);

  const stream = useDashboardStream({
    projectIds: loadedProjectIds,
    enabled: enabled && snapshotsSettled && loadedProjectIds.length > 0,
    initialLastSeq: earliestSnapshotSeq ?? undefined,
    onEvent: handleEvent,
  });

  // --- status ------------------------------------------------------------
  const failedProjectCount = snapshotQueries.filter(
    (query) => query.isError && !query.data,
  ).length;

  const isLoading =
    enabled &&
    (projectsQuery.isLoading ||
      (projectIds.length > 0 &&
        snapshotQueries.some((query) => query.isPending)));

  const allSnapshotsFailed =
    projectIds.length > 0 &&
    snapshotQueries.every((query) => query.isError && !query.data);

  const isFatalError =
    enabled && !isLoading && (projectsQuery.isError || allSnapshotsFailed);

  const firstError =
    (projectsQuery.error as Error | null) ??
    (snapshotQueries.find((query) => query.error)?.error as
      | Error
      | undefined) ??
    null;

  const { refetch: refetchProjects } = projectsQuery;

  const refresh = useCallback(() => {
    void refetchProjects();
    snapshotQueries.forEach((query) => {
      void query.refetch();
    });
  }, [refetchProjects, snapshotQueries]);

  const lastSnapshotAt = useMemo(() => {
    let newest: string | null = null;
    let newestTime = Number.NEGATIVE_INFINITY;
    snapshotQueries.forEach((query) => {
      const generatedAt = query.data?.generated_at;
      if (!generatedAt) return;
      const time = Date.parse(generatedAt);
      if (!Number.isNaN(time) && time > newestTime) {
        newestTime = time;
        newest = generatedAt;
      }
    });
    return newest;
    // Keyed on dataUpdatedAt so it recalculates only when a snapshot changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshotKey]);

  const isSnapshotLimitReached = snapshotQueries.some(
    (query) => (query.data?.active_risks.length ?? 0) >= SNAPSHOT_RISK_LIMIT,
  );

  return {
    hasAccess,
    projects,
    alerts,
    visibleAlerts,
    counts,
    newRiskIds,
    riskDetails,
    toasts,
    dismissToast,
    canAcknowledge: hasAccess,
    acknowledge,
    clearAcknowledgeError,
    acknowledgingRiskIds,
    acknowledgeErrors,
    isLoading,
    isFatalError,
    errorMessage: isFatalError
      ? (firstError?.message ?? "Risk data could not be loaded.")
      : null,
    failedProjectCount,
    isRefreshing:
      projectsQuery.isFetching ||
      snapshotQueries.some((query) => query.isFetching),
    refresh,
    lastSnapshotAt,
    isSnapshotLimitReached,
    stream,
  };
}
