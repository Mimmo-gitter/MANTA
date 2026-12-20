"use client";

import { useCallback, useMemo } from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import {
  useDashboardStream,
  type DashboardStreamEvent,
} from "@/hooks/use-dashboard-stream";
import { usePermissions } from "@/hooks/use-permissions";
import { isScopeCreepEvent } from "@/lib/scope-creep";
import {
  fetchScopeAlert,
  fetchScopeAlertHistory,
  fetchScopeAlerts,
  reviewScopeAlert,
} from "@/lib/scope-creep-api";
import { useAuth } from "@/providers/auth-provider";
import type {
  ScopeAlertDetail,
  ScopeAlertFilters,
  ScopeAlertListResponse,
  ScopeReviewResponse,
} from "@/types/scope-creep";

export const scopeCreepQueryKeys = {
  all: ["scope-creep"] as const,
  lists: () => ["scope-creep", "list"] as const,
  list: (filters: ScopeAlertFilters) =>
    ["scope-creep", "list", filters] as const,
  detail: (projectId: string, riskId: string) =>
    ["scope-creep", "detail", projectId, riskId] as const,
  history: (projectId: string, riskId: string) =>
    ["scope-creep", "history", projectId, riskId] as const,
};

/** Same permission the backend enforces on every Scope Creep endpoint. */
export function useScopeCreepAccess(): boolean {
  const { can } = usePermissions();
  return can("RECEIVE_SCOPE_CREEP_ALERT");
}

export function useScopeAlerts(filters: ScopeAlertFilters, enabled = true) {
  const { isAuthenticated } = useAuth();

  return useQuery({
    queryKey: scopeCreepQueryKeys.list(filters),
    queryFn: () => fetchScopeAlerts(filters),
    enabled: enabled && isAuthenticated,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    retry: 1,
  });
}

export function useScopeAlert(projectId: string | null, riskId: string | null) {
  const { isAuthenticated } = useAuth();

  return useQuery({
    queryKey: scopeCreepQueryKeys.detail(projectId ?? "none", riskId ?? "none"),
    queryFn: () => fetchScopeAlert(projectId!, riskId!),
    enabled:
      isAuthenticated &&
      Boolean(projectId) &&
      projectId !== "ALL" &&
      Boolean(riskId),
    staleTime: 10_000,
    retry: 1,
  });
}

/**
 * Fetches chronological history for a scope creep alert when enabled.
 */
export function useScopeAlertHistory(
  projectId: string | null,
  riskId: string | null,
  enabled: boolean,
) {
  const { isAuthenticated } = useAuth();
  return useQuery({
    queryKey: scopeCreepQueryKeys.history(projectId ?? "none", riskId ?? "none"),
    queryFn: () => fetchScopeAlertHistory(projectId!, riskId!),
    enabled: isAuthenticated && enabled && Boolean(projectId) && Boolean(riskId),
    staleTime: 10_000,
    retry: 1,
  });
}

export interface ReviewScopeAlertVariables {
  projectId: string;
  riskId: string;
  decision: "CONFIRMED" | "DISMISSED";
}

/**
 * Review is never optimistic. The list and detail are refreshed
 * after the backend confirms the decision.
 */
export function useReviewScopeAlert() {
  const queryClient = useQueryClient();

  return useMutation<ScopeReviewResponse, unknown, ReviewScopeAlertVariables>({
    mutationFn: ({ projectId, riskId, decision }) =>
      reviewScopeAlert(projectId, riskId, decision),

    onSuccess: (response, variables) => {
      void queryClient.invalidateQueries({
        queryKey: scopeCreepQueryKeys.lists(),
      });

      void queryClient.invalidateQueries({
        queryKey: scopeCreepQueryKeys.detail(
          variables.projectId,
          response.alert.id,
        ),
      });

      void queryClient.invalidateQueries({
        queryKey: scopeCreepQueryKeys.history(
          variables.projectId,
          response.alert.id,
        ),
      });
    },
  });
}

/**
 * Live updates over the existing tenant WebSocket.
 * Scope Creep events invalidate lists. Detail is refreshed through
 * list selection because the event provides requirement_change_id,
 * while the detail endpoint requires risk_id.
 */
export function useScopeCreepStream(
  data: ScopeAlertListResponse | undefined,
  enabled: boolean,
  refetchList: () => Promise<{ data?: ScopeAlertListResponse }>,
) {
  const queryClient = useQueryClient();

  const projectIds = useMemo(
    () => (data?.facets.projects ?? []).map((project) => project.id),
    [data?.facets.projects],
  );

  const projectKey = projectIds.join("|");

  const handleEvent = useCallback(
    (event: DashboardStreamEvent) => {
      const isScopeRisk =
        event.event_type === "risk.detected" &&
        event.data?.risk_type === "POSSIBLE_SCOPE_CHANGE";
      if (!isScopeCreepEvent(event.event_type) && !isScopeRisk) return;

      const allowed = projectKey ? projectKey.split("|") : [];

      if (event.project_id && !allowed.includes(event.project_id)) return;

      void queryClient.invalidateQueries({
        queryKey: scopeCreepQueryKeys.lists(),
      });
    },
    [projectKey, queryClient],
  );

  const handleReplayGap = useCallback(async () => {
    void queryClient.invalidateQueries({
      queryKey: scopeCreepQueryKeys.all,
    });

    const result = await refetchList();
    return result.data?.last_seq ?? null;
  }, [queryClient, refetchList]);

  return useDashboardStream({
    projectIds,
    enabled: enabled && projectIds.length > 0,
    initialLastSeq: data?.last_seq,
    onEvent: handleEvent,
    onReplayGap: handleReplayGap,
  });
}
