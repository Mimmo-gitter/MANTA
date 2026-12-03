"use client";

import { useQueries, useQuery } from "@tanstack/react-query";
import { fetchDashboardState } from "@/lib/dashboard-state-api";

export const dashboardStateQueryKeys = {
  all: ["dashboard-state"] as const,
  project: (projectId: string) =>
    [...dashboardStateQueryKeys.all, "project", projectId] as const,
};

export function useDashboardState(params: {
  projectId: string | null;
  enabled?: boolean;
}) {
  const { projectId, enabled = true } = params;

  return useQuery({
    queryKey: dashboardStateQueryKeys.project(projectId ?? ""),
    queryFn: () => {
      if (!projectId) {
        throw new Error("A project must be selected to load dashboard state.");
      }

      return fetchDashboardState(projectId);
    },
    enabled: enabled && Boolean(projectId),
    staleTime: 30_000,
    retry: 1,
  });
}


export function useDashboardStates(projectIds: string[], enabled = true) {
  return useQueries({
    queries: projectIds.map((projectId) => ({
      queryKey: dashboardStateQueryKeys.project(projectId),
      queryFn: () => fetchDashboardState(projectId),
      enabled: enabled && Boolean(projectId),
      staleTime: 30_000,
      retry: 1,
    })),
  });
}