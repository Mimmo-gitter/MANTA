"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  getVerificationRunDetail,
  listVerificationRuns,
} from "@/lib/verification-api";
import type {
  VerificationRunDetailResponse,
  VerificationRunListResponse,
  VerificationRunsQueryParams,
} from "@/types/verification";

export const verificationQueryKeys = {
  all: ["verification"] as const,
  list: (params: VerificationRunsQueryParams) =>
    [
      "verification",
      "runs",
      {
        repository_id: params.repository_id?.trim() || "",
        project_id: params.project_id?.trim() || "",
        verdict: params.verdict || "",
        limit: params.limit ?? 25,
        offset: params.offset ?? 0,
      },
    ] as const,
  detail: (runId: string) => ["verification", "run", runId] as const,
};

/** React Query hook for listing verification sandbox runs. */
export function useVerificationRunsQuery(
  params: VerificationRunsQueryParams,
  enabled = true,
) {
  return useQuery<VerificationRunListResponse>({
    queryKey: verificationQueryKeys.list(params),
    queryFn: () => listVerificationRuns(params),
    enabled,
    staleTime: 10_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/** React Query hook for loading Architecture §9.5 evidence matrix of one run. */
export function useVerificationRunDetailQuery(
  runId: string,
  enabled = true,
) {
  return useQuery<VerificationRunDetailResponse>({
    queryKey: verificationQueryKeys.detail(runId),
    queryFn: () => getVerificationRunDetail(runId),
    enabled: enabled && Boolean(runId.trim()),
    staleTime: 10_000,
    retry: false,
  });
}
