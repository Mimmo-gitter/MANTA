"use client";

import { useQuery } from "@tanstack/react-query";
import {
  ADR_SEARCH_REBUILD_POLL_MS,
  buildADRSearchQueryString,
  isSearchRebuilding,
  searchADRs,
} from "@/lib/adr-search-api";
import type { ADRSearchParams, ADRSearchResponse } from "@/types/adr-search";

export const adrSearchQueryKeys = {
  all: ["adr-search"] as const,
  query: (params: ADRSearchParams) =>
    ["adr-search", buildADRSearchQueryString(params)] as const,
};

export function useADRSearchQuery(
  params: ADRSearchParams,
  enabled = true,
) {
  return useQuery<ADRSearchResponse>({
    queryKey: adrSearchQueryKeys.query(params),
    queryFn: () => searchADRs(params),
    enabled,
    staleTime: 10_000,
    retry: false,
    refetchInterval: (query) =>
      isSearchRebuilding(query.state.data) ? ADR_SEARCH_REBUILD_POLL_MS : false,
    refetchIntervalInBackground: false,
  });
}
