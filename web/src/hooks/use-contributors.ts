"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { auditLogQueryKeys } from "@/hooks/use-audit-logs";
import {
  anonymizeContributor,
  getContributor,
  listContributors,
} from "../lib/contributors-api";
import {
  ERASED_PII_SENTINEL,
  type AnonymizeContributorResponse,
  type ContributorSummaryResponse,
} from "../types/contributors";

export const contributorQueryKeys = {
  all: ["contributors"] as const,
  list: () => ["contributors", "list"] as const,
  detail: (pseudonymId: string) =>
    ["contributors", "detail", pseudonymId] as const,
};

/** Tenant contributor directory (GET /api/v1/contributors). */
export function useContributorsQuery(enabled = true) {
  return useQuery<ContributorSummaryResponse[]>({
    queryKey: contributorQueryKeys.list(),
    queryFn: listContributors,
    enabled,
    staleTime: 30_000,
    // 403/404 are definitive; do not hammer the API.
    retry: false,
  });
}

/**
 * Fresh single-record lookup (GET /api/v1/contributors/{pseudonym_id}).
 * Only enabled on demand (e.g. verifying status after an erasure with unknown outcome);
 * the directory list already carries every field the drawer displays.
 */
export function useContributorDetailQuery(
  pseudonymId: string | null,
  enabled: boolean,
) {
  return useQuery<ContributorSummaryResponse>({
    queryKey: contributorQueryKeys.detail(pseudonymId ?? ""),
    queryFn: () => getContributor(pseudonymId as string),
    enabled: enabled && Boolean(pseudonymId),
    staleTime: 0,
    retry: false,
  });
}

function applyErasureToRecord(
  record: ContributorSummaryResponse,
  response: AnonymizeContributorResponse,
): ContributorSummaryResponse {
  return {
    ...record,
    is_erased: true,
    erased_at: response.erased_at ?? record.erased_at,
    raw_name: ERASED_PII_SENTINEL,
    raw_email: ERASED_PII_SENTINEL,
    raw_handle: ERASED_PII_SENTINEL,
  };
}

/**
 * Irreversible GDPR Art. 17 erasure (POST /api/v1/compliance/anonymize-contributor).
 *
 * `retry: false` — the client must never automatically repeat a destructive request.
 * Caches are refreshed on success AND on error, because a 5xx/network failure can
 * leave the server-side outcome unknown.
 */
export function useAnonymizeContributorMutation() {
  const queryClient = useQueryClient();

  return useMutation<AnonymizeContributorResponse, Error, { pseudonymId: string }>({
    mutationKey: ["contributors", "anonymize"],
    mutationFn: ({ pseudonymId }) => anonymizeContributor(pseudonymId),
    retry: false,
    onSuccess: (response, { pseudonymId }) => {
      const targetId = response.pseudonym_id || pseudonymId;
      queryClient.setQueryData<ContributorSummaryResponse[]>(
        contributorQueryKeys.list(),
        (current) =>
          current?.map((record) =>
            record.pseudonym_id === targetId
              ? applyErasureToRecord(record, response)
              : record,
          ),
      );
    },
    // Not awaited: the receipt must not wait on (or be blocked by) background refetches.
    onSettled: (_data, _error, { pseudonymId }) => {
      void queryClient.invalidateQueries({ queryKey: contributorQueryKeys.list() });
      void queryClient.invalidateQueries({
        queryKey: contributorQueryKeys.detail(pseudonymId),
      });
      void queryClient.invalidateQueries({ queryKey: auditLogQueryKeys.all });
    },
  });
}
