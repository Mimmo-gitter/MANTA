"use client";

/**
 * Data and timing hooks for the Delivery Analytics (DORA) dashboard:
 * deployment-signal state and a clock.
 */

import { useEffect, useState } from "react";

import { useDeploymentSignalQuery } from "@/hooks/use-projects";
import { readSignalType } from "@/lib/dora/dora-utils";

import type {
  DoraDashboardViewModel,
  DoraSignalState,
} from "../types/dora";

// ==========================================================================
// Deployment signal state
// ==========================================================================

/**
 * Resolves the deployment-signal card state using real API data.
 */
export function useDoraSignal(params: {
  projectId: string | null;
  enabled: boolean;
  dashboard: DoraDashboardViewModel | null;
}): { state: DoraSignalState; refetch: () => void } {
  const { projectId, enabled, dashboard } = params;

  const query = useDeploymentSignalQuery(
    projectId ?? undefined,
    enabled && projectId !== null,
  );

  const refetch = () => {
    void query.refetch();
  };

  if (query.isLoading) {
    return {
      state: { status: "loading" },
      refetch,
    };
  }

  if (query.isError) {
    return {
      state: {
        status: "error",
        message:
          query.error instanceof Error
            ? query.error.message
            : "Unable to load the deployment signal.",
      },
      refetch,
    };
  }

  if (!query.isSuccess) {
    return {
      state: { status: "loading" },
      refetch,
    };
  }

  const type = readSignalType(query.data);

  return {
    state: {
      status: "ready",
      signal: {
        configured: type !== null,
        type,
        sync: dashboard?.signal?.sync ?? null,
      },
    },
    refetch,
  };
}

// ==========================================================================
// Clock
// ==========================================================================

/**
 * Re-renders on an interval so relative timestamps stay fresh.
 */
export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);

    return () => window.clearInterval(id);
  }, [intervalMs]);

  return now;
}