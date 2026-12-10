"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { scipIndexQueryKeys } from "@/hooks/use-scip-indexes";
import {
  analyzeRefactoring,
  extractScipParityConflict,
  listRefactoringSuggestions,
  triggerSuggestionVerification,
} from "@/lib/refactoring-proposals-api";
import type {
  AnalyzeRefactoringRequest,
  RefactoringAnalysisResponse,
  RefactoringSuggestionListResponse,
  RefactoringSuggestionsQueryParams,
  TriggerVerificationResponse,
} from "@/types/refactoring-proposals";

export const refactoringProposalQueryKeys = {
  all: ["refactoring-proposals"] as const,
  list: (params: RefactoringSuggestionsQueryParams) =>
    [
      "refactoring-proposals",
      "list",
      {
        project_id: params.project_id?.trim() || "",
        repository_id: params.repository_id?.trim() || "",
        analysis_id: params.analysis_id?.trim() || "",
        status: params.status?.trim().toUpperCase() || "",
        limit: params.limit ?? 50,
        offset: params.offset ?? 0,
      },
    ] as const,
};

/** React Query hook for listing persisted AI refactoring proposals. */
export function useRefactoringSuggestionsQuery(
  params: RefactoringSuggestionsQueryParams,
  enabled = true,
) {
  return useQuery<RefactoringSuggestionListResponse>({
    queryKey: refactoringProposalQueryKeys.list(params),
    queryFn: () => listRefactoringSuggestions(params),
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

/** Trigger POST /api/v1/refactoring/projects/{project_id}/analyze; invalidates SCIP status on 409 parity conflict. */
export function useAnalyzeRefactoringMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    RefactoringAnalysisResponse,
    Error,
    { projectId: string; payload?: AnalyzeRefactoringRequest }
  >({
    mutationFn: ({ projectId, payload }) =>
      analyzeRefactoring(projectId, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: refactoringProposalQueryKeys.all,
      });
    },
    onError: async (error) => {
      if (extractScipParityConflict(error)) {
        await queryClient.invalidateQueries({
          queryKey: scipIndexQueryKeys.all,
        });
      }
    },
  });
}

/** Trigger sandbox verification on a refactoring suggestion (POST /api/v1/verification/suggestions/{id}/verify). */
export function useTriggerVerificationMutation() {
  const queryClient = useQueryClient();

  return useMutation<TriggerVerificationResponse, Error, string>({
    mutationFn: (suggestionId) => triggerSuggestionVerification(suggestionId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: refactoringProposalQueryKeys.all,
      });
    },
  });
}
