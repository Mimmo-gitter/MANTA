"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { auditLogQueryKeys } from "@/hooks/use-audit-logs";
import {
  anonymizeContributor,
  getContributor,
  getErasurePreview,
  listContributors,
} from "@/lib/contributors-api";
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
  preview: (pseudonymId: string) =>
    ["contributors", "erasure-preview", pseudonymId] as const,
};

/** Tenant contributor directory (GET /api/v1/contributors). */
export function useContributorsQuery(enabled = true) {
  return useQuery<ContributorSummaryResponse[]>({
    queryKey: contributorQueryKeys.list(),
    queryFn: listContributors,
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

/** Fresh single-record lookup (GET /api/v1/contributors/{pseudonym_id}). */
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

/** Read-only estimate of records affected by GDPR erasure. */
export function useErasurePreviewQuery(
  pseudonymId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: contributorQueryKeys.preview(pseudonymId ?? ""),
    queryFn: () => getErasurePreview(pseudonymId as string),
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
    external_actor_id: ERASED_PII_SENTINEL,
    raw_name: ERASED_PII_SENTINEL,
    raw_email: ERASED_PII_SENTINEL,
    raw_handle: ERASED_PII_SENTINEL,
  };
}

/**
 * Irreversible GDPR Art. 17 erasure.
 * Never automatically retry this destructive request.
 */
export function useAnonymizeContributorMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    AnonymizeContributorResponse,
    Error,
    { pseudonymId: string }
  >({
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
    onSettled: (_data, _error, { pseudonymId }) => {
      void queryClient.invalidateQueries({
        queryKey: contributorQueryKeys.list(),
      });
      void queryClient.invalidateQueries({
        queryKey: contributorQueryKeys.detail(pseudonymId),
      });
      void queryClient.invalidateQueries({ queryKey: auditLogQueryKeys.all });
      void queryClient.invalidateQueries({
        queryKey: contributorQueryKeys.preview(pseudonymId),
      });
    },
  });
}
