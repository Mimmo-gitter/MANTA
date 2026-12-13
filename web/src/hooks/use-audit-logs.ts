"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { listAuditLogEntries } from "@/lib/audit-log-api";
import type {
  AuditLogListResponse,
  AuditLogQueryParams,
} from "@/types/audit-log";

export const auditLogQueryKeys = {
  all: ["audit-log"] as const,
  list: (params: AuditLogQueryParams) =>
    [
      "audit-log",
      "list",
      {
        actor: params.actor?.trim() || "",
        operation: params.operation?.trim() || "",
        outcome: params.outcome || "",
        from_date: params.from_date || "",
        to_date: params.to_date || "",
        limit: params.limit ?? 25,
        offset: params.offset ?? 0,
      },
    ] as const,
};

/** React Query hook for paginated tenant security audit logs. */
export function useAuditLogsQuery(
  params: AuditLogQueryParams,
  enabled = true,
) {
  return useQuery<AuditLogListResponse>({
    queryKey: auditLogQueryKeys.list(params),
    queryFn: () => listAuditLogEntries(params),
    enabled,
    staleTime: 10_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
}
