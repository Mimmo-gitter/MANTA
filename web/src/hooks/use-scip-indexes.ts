"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  SCIP_STATUS_POLL_INTERVAL_MS,
  listScipIndexes,
  triggerScipIndex,
} from "@/lib/scip-index-api";
import type {
  ScipIndexStatusListResponse,
  TriggerScipIndexRequest,
  TriggerScipIndexResponse,
} from "@/types/scip-index";

export const scipIndexQueryKeys = {
  all: ["scip-indexes"] as const,
  list: (projectId?: string) =>
    ["scip-indexes", projectId?.trim() || "all"] as const,
};

export function useScipIndexesQuery(
  projectId?: string,
  enabled = true,
  pollActive = false,
) {
  return useQuery<ScipIndexStatusListResponse>({
    queryKey: scipIndexQueryKeys.list(projectId),
    queryFn: () => listScipIndexes(projectId),
    enabled,
    staleTime: 10_000,
    retry: false,
    refetchInterval: pollActive ? SCIP_STATUS_POLL_INTERVAL_MS : false,
    refetchIntervalInBackground: false,
  });
}

export function useTriggerScipIndexMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    TriggerScipIndexResponse,
    Error,
    { repositoryId: string; payload?: TriggerScipIndexRequest }
  >({
    mutationFn: ({ repositoryId, payload }) =>
      triggerScipIndex(repositoryId, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: scipIndexQueryKeys.all,
      });
    },
  });
}
