"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  approveADR,
  getADRDiff,
  listADRs,
  publishGlobalADR,
  rejectADR,
  type ADRListParams,
} from "@/lib/adr-governance-api";

import { adrSearchQueryKeys } from "@/hooks/use-adr-search";
import type {
  ADRApproveRequest,
  ADRDecisionResponse,
  ADRRejectRequest,
} from "@/types/adr-governance";

export const adrGovernanceQueryKeys = {
  all: ["adr-governance"] as const,

  list: (params: ADRListParams = {}) =>
    ["adr-governance", "list", params] as const,

  diff: (adrId: string) => ["adr-governance", "diff", adrId] as const,
};

export function useADRsQuery(params: ADRListParams = {}, enabled = true) {
  return useQuery({
    queryKey: adrGovernanceQueryKeys.list(params),
    queryFn: () => listADRs(params),
    enabled,
    staleTime: 15_000,
    retry: false,
  });
}

export function useADRDiffQuery(adrId: string | null) {
  return useQuery({
    queryKey: adrGovernanceQueryKeys.diff(adrId ?? ""),
    queryFn: () => getADRDiff(adrId!),
    enabled: Boolean(adrId),
    staleTime: 15_000,
    retry: false,
  });
}

async function invalidateADRQueries(
  queryClient: ReturnType<typeof useQueryClient>,
  adrId: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: adrGovernanceQueryKeys.all,
    }),
    queryClient.invalidateQueries({
      queryKey: adrGovernanceQueryKeys.diff(adrId),
    }),
    queryClient.invalidateQueries({
      queryKey: adrSearchQueryKeys.all,
    }),
  ]);
}

export function useApproveADRMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      adrId,
      data,
    }: {
      adrId: string;
      data: ADRApproveRequest;
    }): Promise<ADRDecisionResponse> => approveADR(adrId, data),

    onSuccess: async (_response, variables) => {
      await invalidateADRQueries(queryClient, variables.adrId);
    },
  });
}

export function useRejectADRMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      adrId,
      data,
    }: {
      adrId: string;
      data: ADRRejectRequest;
    }): Promise<ADRDecisionResponse> => rejectADR(adrId, data),

    onSuccess: async (_response, variables) => {
      await invalidateADRQueries(queryClient, variables.adrId);
    },
  });
}

export function usePublishGlobalADRMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (adrId: string): Promise<ADRDecisionResponse> =>
      publishGlobalADR(adrId),
    onSuccess: async (_response, adrId) => {
      await invalidateADRQueries(queryClient, adrId);
    },
  });
}
