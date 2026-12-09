"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  SCIP_STATUS_POLL_INTERVAL_MS,
  getScipGraph,
  listScipIndexes,
  triggerScipIndex,
} from "@/lib/scip-index-api";
import type { ScipGraphResponse } from "@/types/scip-graph";
import type {
  ScipIndexStatusListResponse,
  TriggerScipIndexRequest,
  TriggerScipIndexResponse,
} from "@/types/scip-index";

export const scipIndexQueryKeys = {
  all: ["scip-indexes"] as const,
  list: (projectId?: string) =>
    ["scip-indexes", projectId?.trim() || "all"] as const,
  graph: (
    projectId: string,
    repositoryId?: string,
    rootSymbol?: string | null,
    depth = 1,
    limit = 200,
  ) =>
    [
      "scip-indexes",
      "graph",
      projectId,
      repositoryId?.trim() || "default",
      rootSymbol?.trim() || "slice",
      depth,
      limit,
    ] as const,
};

export interface UseScipGraphOptions {
  projectId: string;
  repositoryId?: string;
  rootSymbol?: string | null;
  depth?: number;
  limit?: number;
  enabled?: boolean;
}

export function useScipGraphQuery({
  projectId,
  repositoryId,
  rootSymbol,
  depth = 1,
  limit = 200,
  enabled = true,
}: UseScipGraphOptions) {
  return useQuery<ScipGraphResponse>({
    queryKey: scipIndexQueryKeys.graph(
      projectId,
      repositoryId,
      rootSymbol,
      depth,
      limit,
    ),
    queryFn: () =>
      getScipGraph(projectId, {
        repository_id: repositoryId,
        root_symbol: rootSymbol ?? undefined,
        depth,
        limit,
      }),
    enabled: enabled && Boolean(projectId.trim()),
    staleTime: 15_000,
    retry: false,
  });
}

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
