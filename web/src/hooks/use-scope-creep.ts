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
  list: (filters: ScopeAlertFilters) => ["scope-creep", "list", filters] as const,
  detail: (changeId: string) => ["scope-creep", "detail", changeId] as const,
  history: (changeId: string) => ["scope-creep", "history", changeId] as const,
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
    // Keep the table on screen while a new filter/page loads (no skeleton flash).
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    retry: 1,
  });
}

export function useScopeAlert(changeId: string | null) {
  const { isAuthenticated } = useAuth();
  return useQuery({
    queryKey: scopeCreepQueryKeys.detail(changeId ?? "none"),
    queryFn: () => fetchScopeAlert(changeId as string),
    enabled: isAuthenticated && Boolean(changeId),
    staleTime: 10_000,
    retry: 1,
  });
}

export function useScopeAlertHistory(changeId: string | null, enabled: boolean) {
  const { isAuthenticated } = useAuth();
  return useQuery({
    queryKey: scopeCreepQueryKeys.history(changeId ?? "none"),
    queryFn: () => fetchScopeAlertHistory(changeId as string),
    enabled: isAuthenticated && enabled && Boolean(changeId),
    staleTime: 10_000,
    retry: 1,
  });
}

/**
 * Mark as reviewed. Never optimistic: the cache is updated from the server's
 * confirmed response only, then lists/history are refetched.
 */
export function useReviewScopeAlert() {
  const queryClient = useQueryClient();
  return useMutation<ScopeReviewResponse, unknown, string>({
    mutationFn: (changeId: string) => reviewScopeAlert(changeId),
    onSuccess: (response) => {
      queryClient.setQueryData<ScopeAlertDetail>(
        scopeCreepQueryKeys.detail(response.alert.id),
        response.alert,
      );
      void queryClient.invalidateQueries({ queryKey: scopeCreepQueryKeys.lists() });
      void queryClient.invalidateQueries({
        queryKey: scopeCreepQueryKeys.history(response.alert.id),
      });
    },
  });
}

/**
 * Live updates over the existing tenant WebSocket (no second connection).
 * `scope_creep.*` events for accessible projects refetch lists and the affected
 * alert; REPLAY_GAP reloads the current list and resumes from its `last_seq`.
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
      if (!isScopeCreepEvent(event.event_type)) return;
      const allowed = projectKey ? projectKey.split("|") : [];
      if (event.project_id && !allowed.includes(event.project_id)) return;
      void queryClient.invalidateQueries({ queryKey: scopeCreepQueryKeys.lists() });
      const changeId = event.data?.requirement_change_id;
      if (typeof changeId === "string") {
        void queryClient.invalidateQueries({
          queryKey: scopeCreepQueryKeys.detail(changeId),
        });
        void queryClient.invalidateQueries({
          queryKey: scopeCreepQueryKeys.history(changeId),
        });
      }
    },
    [projectKey, queryClient],
  );

  const handleReplayGap = useCallback(async () => {
    void queryClient.invalidateQueries({ queryKey: scopeCreepQueryKeys.all });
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
