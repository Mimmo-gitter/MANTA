"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { useAuth } from "@/providers/auth-provider";
import { getUserManager } from "@/lib/auth";
import { buildTenantAlertStreamUrl } from "@/lib/runtime-config";
import { fetchDashboardState } from "@/lib/dashboard-state-api";
import { dashboardStateQueryKeys } from "@/hooks/use-dashboard-state";
import { compareStreamIds, getEarliestStreamId } from "@/lib/stream-seq";

import { projectDoraMetricsKeys } from "@/hooks/use-project-dora-metrics";

export interface DashboardStreamEvent {
  type: "event";
  seq: string;
  event_id: string | null;
  event_type: string;
  schema_version: string;
  tenant_id: string;
  project_id: string | null;
  occurred_at: string | null;
  data: Record<string, unknown>;
  trace_id: string | null;
}

interface ReplayGapMessage {
  type: "REPLAY_GAP";
  code: "REPLAY_GAP";
  latest_seq: string;
  action: "RESYNC_DASHBOARD_STATE";
}

type StreamMessage = DashboardStreamEvent | ReplayGapMessage;

type ConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "error";

interface UseDashboardStreamOptions {
  projectIds: string[];
  enabled?: boolean;
  initialLastSeq?: string;
  onEvent?: (event: DashboardStreamEvent) => void;
  /**
   * Custom REPLAY_GAP resynchronization. When provided it replaces the default
   * dashboard-state refetch (which needs VIEW_PROJECT_DORA): the caller reloads its
   * own snapshot and returns that snapshot's stream cursor (or null to keep the
   * current cursor). Used by pages whose data is not part of the dashboard state.
   */
  onReplayGap?: () => Promise<string | null | undefined>;
}

interface UseDashboardStreamResult {
  status: ConnectionStatus;
  lastSeq: string | null;
  error: string | null;
  /** True while a REPLAY_GAP resynchronization is fetching fresh snapshots. */
  isResyncing: boolean;
}

const RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 30000;

const MAX_PROCESSED_SEQUENCES = 5000;

function rememberProcessedSeq(
  seq: string,
  processedSeqs: Set<string>,
): boolean {
  if (processedSeqs.has(seq)) {
    return false;
  }

  processedSeqs.add(seq);

  // Keep the cache bounded to avoid unbounded memory growth.
  if (processedSeqs.size > MAX_PROCESSED_SEQUENCES) {
    const oldestSeq = processedSeqs.values().next().value;

    if (oldestSeq !== undefined) {
      processedSeqs.delete(oldestSeq);
    }
  }

  return true;
}

export function useDashboardStream({
  projectIds,
  enabled = true,
  initialLastSeq,
  onEvent,
  onReplayGap,
}: UseDashboardStreamOptions): UseDashboardStreamResult {
  const { tenantId, isAuthenticated } = useAuth();
  const queryClient = useQueryClient();

  const [status, setStatus] = useState<ConnectionStatus>("idle");
  const [lastSeq, setLastSeq] = useState<string | null>(initialLastSeq ?? null);
  const [error, setError] = useState<string | null>(null);
  const [isResyncing, setIsResyncing] = useState(false);

  const lastSeqRef = useRef<string | null>(initialLastSeq ?? null);
  const onEventRef = useRef(onEvent);
  const onReplayGapRef = useRef(onReplayGap);

  const processedSeqsRef = useRef(new Set<string>());
  const processedTenantIdRef = useRef<string | null>(null);

  // A stable key prevents reconnecting when the caller creates a new array.
  const projectIdsKey = [...new Set(projectIds)].sort().join("|");

  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  useEffect(() => {
    onReplayGapRef.current = onReplayGap;
  }, [onReplayGap]);

  // Use the initial snapshot cursor only if no cursor has been established yet.
  useEffect(() => {
    if (initialLastSeq && !lastSeqRef.current) {
      lastSeqRef.current = initialLastSeq;
      setLastSeq(initialLastSeq);
    }
  }, [initialLastSeq]);

  const updateLastSeq = useCallback((seq: string) => {
    const currentSeq = lastSeqRef.current;

    // Never move the stream cursor backwards when processing events.
    if (currentSeq && compareStreamIds(seq, currentSeq) <= 0) {
      return;
    }

    lastSeqRef.current = seq;
    setLastSeq(seq);
  }, []);

  useEffect(() => {
    const activeProjectIds = projectIdsKey ? projectIdsKey.split("|") : [];

    if (
      !enabled ||
      !isAuthenticated ||
      !tenantId ||
      activeProjectIds.length === 0
    ) {
      setStatus("idle");
      return;
    }

    const activeTenantId = tenantId;

    // Sequence IDs belong to a tenant stream.
    // Do not reuse deduplication history across different tenants.
    if (processedTenantIdRef.current !== activeTenantId) {
      processedSeqsRef.current.clear();
      processedTenantIdRef.current = activeTenantId;
    }

    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let currentSocket: WebSocket | null = null;
    let reconnectAttempts = 0;
    let resyncInProgress = false;

    const clearReconnectTimer = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer) {
        return;
      }

      setStatus("reconnecting");

      const delay = Math.min(
        RECONNECT_DELAY_MS * 2 ** reconnectAttempts,
        MAX_RECONNECT_DELAY_MS,
      );

      reconnectAttempts += 1;

      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delay);
    };

    const resyncDashboard = async () => {
      if (resyncInProgress || disposed) {
        return;
      }

      resyncInProgress = true;
      setIsResyncing(true);

      const customResync = onReplayGapRef.current;
      if (customResync) {
        try {
          const cursor = await customResync();
          if (disposed) {
            return;
          }
          if (cursor) {
            // A resync intentionally resets the resume cursor.
            lastSeqRef.current = cursor;
            setLastSeq(cursor);
            if (currentSocket?.readyState === WebSocket.OPEN) {
              currentSocket.send(
                JSON.stringify({ type: "resume", last_seq: cursor }),
              );
            }
          }
        } catch (cause) {
          if (!disposed) {
            setError(
              cause instanceof Error
                ? cause.message
                : "Failed to synchronize after a replay gap.",
            );
            setStatus("error");
          }
        } finally {
          resyncInProgress = false;
          setIsResyncing(false);
        }
        return;
      }

      try {
        const snapshots = await Promise.all(
          activeProjectIds.map((projectId) => fetchDashboardState(projectId)),
        );

        if (disposed) {
          return;
        }

        snapshots.forEach((snapshot) => {
          queryClient.setQueryData(
            dashboardStateQueryKeys.project(snapshot.project_id),
            snapshot,
          );
        });

        // Refresh DORA metrics after recovering the dashboard snapshot
        await Promise.all(
          snapshots.map((snapshot) =>
            queryClient.invalidateQueries({
              queryKey: projectDoraMetricsKeys.project(snapshot.project_id),
            }),
          ),
        );

        // Use the earliest snapshot cursor so replay cannot skip events
        // that occurred while the snapshots were being fetched.
        const earliestSeq = getEarliestStreamId(
          snapshots.map((snapshot) => snapshot.last_seq),
        );

        if (earliestSeq) {
          // A resync intentionally resets the resume cursor.
          // This is different from processing a regular stream event.
          lastSeqRef.current = earliestSeq;
          setLastSeq(earliestSeq);

          if (currentSocket?.readyState === WebSocket.OPEN) {
            currentSocket.send(
              JSON.stringify({
                type: "resume",
                last_seq: earliestSeq,
              }),
            );
          }
        }
      } catch (cause) {
        if (!disposed) {
          setError(
            cause instanceof Error
              ? cause.message
              : "Failed to synchronize dashboard state.",
          );
          setStatus("error");
        }
      } finally {
        resyncInProgress = false;
        // Reset unconditionally: if the effect was torn down mid-resync the
        // flag would otherwise stay true forever.
        setIsResyncing(false);
      }
    };

    const handleMessage = (raw: MessageEvent) => {
      let message: StreamMessage;

      try {
        message = JSON.parse(String(raw.data)) as StreamMessage;
      } catch {
        setError("Received an invalid WebSocket message.");
        return;
      }

      if (message.type === "REPLAY_GAP") {
        void resyncDashboard();
        return;
      }

      if (message.type === "event") {
        // Keep the resume cursor monotonic.
        updateLastSeq(message.seq);

        // Ignore events that have already been processed.
        // This prevents duplicate UI notifications after replay/reconnect.
        const isNewEvent = rememberProcessedSeq(
          message.seq,
          processedSeqsRef.current,
        );

        if (!isNewEvent) {
          return;
        }

        if (
          message.project_id &&
          activeProjectIds.includes(message.project_id)
        ) {
          // Refresh the dashboard snapshot.
          void queryClient.invalidateQueries({
            queryKey: dashboardStateQueryKeys.project(message.project_id),
          });

          // Refresh DORA metrics for both 14d and 30d windows.
          void queryClient.invalidateQueries({
            queryKey: projectDoraMetricsKeys.project(message.project_id),
          });
        } else if (!message.project_id) {
          // Tenant-wide event: refresh all dashboard snapshots and DORA metrics.
          void queryClient.invalidateQueries({
            queryKey: dashboardStateQueryKeys.all,
          });

          void queryClient.invalidateQueries({
            queryKey: projectDoraMetricsKeys.all,
          });
        }

        onEventRef.current?.(message);
      }
    };

    async function connect() {
      if (disposed) {
        return;
      }

      clearReconnectTimer();

      try {
        setStatus("connecting");
        setError(null);

        const manager = getUserManager();
        let user = await manager.getUser();

        if (!user?.access_token || user.expired) {
          user = await manager.signinSilent();
        }

        if (disposed) {
          return;
        }

        const accessToken = user?.access_token;

        if (typeof accessToken !== "string" || accessToken.length === 0) {
          throw new Error("No valid access token available.");
        }

        const url = buildTenantAlertStreamUrl(activeTenantId, {
          lastSeq: lastSeqRef.current ?? undefined,
        });

        // Pass the token through the WebSocket subprotocol,
        // not through the URL query string.
        const socket = new WebSocket(url, ["bearer", accessToken]);

        currentSocket = socket;

        socket.onopen = () => {
          reconnectAttempts = 0;
          setStatus("connected");
          setError(null);
        };

        socket.onmessage = handleMessage;

        socket.onerror = () => {
          if (disposed) {
            return;
          }

          setError("WebSocket connection error.");
          setStatus("error");
        };

        socket.onclose = () => {
          if (disposed) {
            return;
          }

          setStatus("disconnected");
          scheduleReconnect();
        };
      } catch (cause) {
        if (disposed) {
          return;
        }

        setError(
          cause instanceof Error
            ? cause.message
            : "Unable to establish WebSocket connection.",
        );

        scheduleReconnect();
      }
    }

    void connect();

    return () => {
      disposed = true;
      clearReconnectTimer();

      currentSocket?.close();
      currentSocket = null;
    };
  }, [
    enabled,
    isAuthenticated,
    tenantId,
    projectIdsKey,
    queryClient,
    updateLastSeq,
  ]);

  return {
    status,
    lastSeq,
    error,
    isResyncing,
  };
}
