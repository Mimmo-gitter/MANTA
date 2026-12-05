import { apiRequest, isApiHttpError } from "@/lib/api-client";
import type { ADRSearchParams, ADRSearchResponse } from "@/types/adr-search";

export const ADR_SEARCH_DEFAULT_LIMIT = 20;
export const ADR_CATALOG_DEFAULT_LIMIT = 50;
export const ADR_SEARCH_MIN_LIMIT = 1;
export const ADR_SEARCH_MAX_LIMIT = 50;
export const ADR_SEARCH_REBUILD_POLL_MS = 2_500;

export const MIN_SIMILARITY_OPTIONS = [
  { value: "0", label: "Any similarity (0%)", triggerText: "≥ 0%" },
  { value: "0.35", label: "≥ 0.35 (35%)", triggerText: "≥ 0.35 (35%)" },
  { value: "0.5", label: "≥ 0.50 (50%)", triggerText: "≥ 0.50 (50%)" },
  { value: "0.65", label: "≥ 0.65 (65%)", triggerText: "≥ 0.65 (65%)" },
  { value: "0.8", label: "≥ 0.80 (80%)", triggerText: "≥ 0.80 (80%)" },
] as const;

export const VISIBILITY_OPTIONS = [
  { value: "", label: "All Visibility Scopes", triggerText: "All Scopes" },
  {
    value: "TENANT_PRIVATE",
    label: "TENANT_PRIVATE (Workspace)",
    triggerText: "TENANT_PRIVATE",
  },
  {
    value: "GLOBAL",
    label: "GLOBAL (Organization-Wide)",
    triggerText: "GLOBAL",
  },
] as const;

export const SUGGESTED_SEMANTIC_QUERIES = [
  "guaranteed event delivery",
  "zero-retention llm",
  "pgvector tenant isolation",
  "idempotent retry",
] as const;

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function buildADRSearchQueryString(params: ADRSearchParams): string {
  const searchParams = new URLSearchParams();

  const trimmedQuery = typeof params.q === "string" ? params.q.trim() : "";
  if (trimmedQuery.length > 0) {
    searchParams.set("q", trimmedQuery);
  }

  if (typeof params.limit === "number" && Number.isFinite(params.limit)) {
    const clampedLimit = Math.round(
      clampNumber(params.limit, ADR_SEARCH_MIN_LIMIT, ADR_SEARCH_MAX_LIMIT),
    );
    searchParams.set("limit", String(clampedLimit));
  }

  if (
    trimmedQuery.length > 0 &&
    typeof params.minSimilarity === "number" &&
    Number.isFinite(params.minSimilarity)
  ) {
    const clampedSim = clampNumber(params.minSimilarity, 0, 1);
    if (clampedSim > 0) {
      searchParams.set("min_similarity", String(clampedSim));
    }
  }

  const trimmedPattern =
    typeof params.architecturePattern === "string"
      ? params.architecturePattern.trim()
      : "";
  if (trimmedPattern.length > 0) {
    searchParams.set("architecture_pattern", trimmedPattern);
  }

  const trimmedVisibility =
    typeof params.visibility === "string"
      ? params.visibility.trim().toUpperCase()
      : "";
  if (trimmedVisibility.length > 0) {
    searchParams.set("visibility", trimmedVisibility);
  }

  const trimmedProjectId =
    typeof params.projectId === "string" ? params.projectId.trim() : "";
  if (trimmedProjectId.length > 0) {
    searchParams.set("project_id", trimmedProjectId);
  }

  return searchParams.toString();
}

export async function searchADRs(
  params: ADRSearchParams = {},
): Promise<ADRSearchResponse> {
  const qs = buildADRSearchQueryString(params);
  const endpoint = qs ? `/api/v1/search/adrs?${qs}` : "/api/v1/search/adrs";
  return apiRequest<ADRSearchResponse>(endpoint, { method: "GET" });
}

export function isSearchRebuilding(
  data?: Pick<ADRSearchResponse, "rebuilding" | "reindex_status"> | null,
): boolean {
  if (!data) return false;
  if (data.rebuilding) return true;
  const normalized = data.reindex_status.trim().toLowerCase();
  return normalized === "queued" || normalized === "running";
}

export function formatSimilarityPercent(similarity: number | null): string | null {
  if (similarity === null || !Number.isFinite(similarity)) {
    return null;
  }
  const bounded = clampNumber(similarity, 0, 1);
  return `${Math.round(bounded * 100)}%`;
}

export type SimilarityTier = "high" | "medium" | "low";

export function getSimilarityTier(
  similarity: number | null,
): SimilarityTier | null {
  if (similarity === null || !Number.isFinite(similarity)) {
    return null;
  }
  if (similarity >= 0.8) return "high";
  if (similarity >= 0.6) return "medium";
  return "low";
}

const REDACTED_TOKEN_REGEX = /\[(?:REDACTED|INTERNAL|TENANT)_[A-Z0-9_]+\]/g;

export function extractRedactedTokens(text?: string | null): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const matches = text.match(REDACTED_TOKEN_REGEX) ?? [];
  for (const token of matches) {
    seen.add(token);
  }
  return Array.from(seen);
}

export function formatShortAdrId(id: string): string {
  const cleaned = id.trim();
  if (!cleaned) return "ADR";
  return `ADR-${cleaned.slice(0, 8).toUpperCase()}`;
}

export function formatShortDate(iso?: string | null): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "—";
  return parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

export function formatUtcTimestamp(iso?: string | null): string {
  if (!iso) return "Pending";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Pending";
  const year = parsed.getUTCFullYear();
  const month = String(parsed.getUTCMonth() + 1).padStart(2, "0");
  const day = String(parsed.getUTCDate()).padStart(2, "0");
  const hours = String(parsed.getUTCHours()).padStart(2, "0");
  const minutes = String(parsed.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes} UTC`;
}

export function isServiceUnavailableError(error: unknown): boolean {
  return isApiHttpError(error) && error.status === 503;
}
