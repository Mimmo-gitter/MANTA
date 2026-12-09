import { apiRequest, isApiHttpError } from "@/lib/api-client";
import type {
  ScipCallerLookupParams,
  ScipCallerLookupResponse,
  ScipGraphQueryParams,
  ScipGraphResponse,
} from "@/types/scip-graph";
import type {
  ScipFreshness,
  ScipIndexStatusListResponse,
  ScipRepositoryStatusItem,
  ScipStatusSummary,
  TriggerScipIndexRequest,
  TriggerScipIndexResponse,
} from "@/types/scip-index";

export const SCIP_STATUS_POLL_INTERVAL_MS = 3_000;

const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

export async function listScipIndexes(
  projectId?: string,
): Promise<ScipIndexStatusListResponse> {
  const cleanedProjectId =
    typeof projectId === "string" ? projectId.trim() : "";
  const query = cleanedProjectId
    ? `?project_id=${encodeURIComponent(cleanedProjectId)}`
    : "";
  return apiRequest<ScipIndexStatusListResponse>(
    `/api/v1/refactoring/scip-indexes${query}`,
    { method: "GET" },
  );
}

export async function triggerScipIndex(
  repositoryId: string,
  payload: TriggerScipIndexRequest = {},
): Promise<TriggerScipIndexResponse> {
  const normalizedSha = normalizeCommitShaInput(payload.commit_sha);
  const body: TriggerScipIndexRequest = {
    priority: payload.priority === "high" ? "high" : "default",
  };
  if (normalizedSha !== null) {
    body.commit_sha = normalizedSha;
  }
  if (typeof payload.repo_path === "string" && payload.repo_path.trim()) {
    body.repo_path = payload.repo_path.trim();
  }

  return apiRequest<TriggerScipIndexResponse>(
    `/api/v1/refactoring/repositories/${encodeURIComponent(repositoryId)}/scip-index`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function normalizeCommitShaInput(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  return cleaned.length > 0 ? cleaned.slice(0, 40) : null;
}

export function validateCommitShaInput(raw?: string | null): string | null {
  const normalized = normalizeCommitShaInput(raw);
  if (normalized === null) return null;
  if (!COMMIT_SHA_PATTERN.test(normalized)) {
    return "Commit SHA must contain 7 to 40 hexadecimal characters (0–9, a–f).";
  }
  return null;
}

export function formatShortSha(sha?: string | null, length = 7): string {
  if (typeof sha !== "string") return "None";
  const cleaned = sha.trim();
  if (!cleaned) return "None";
  return cleaned.slice(0, length);
}

export function formatSymbolCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  return Math.trunc(count).toLocaleString("en-US");
}

export function formatRelativeIndexedAt(
  iso?: string | null,
  nowMs = Date.now(),
): string {
  if (!iso) return "Never indexed";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Never indexed";

  const diffSeconds = Math.max(
    0,
    Math.floor((nowMs - parsed.getTime()) / 1000),
  );
  if (diffSeconds < 60) return "Just now";
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return formatUtcTimestamp(iso);
}

export function formatUtcTimestamp(iso?: string | null): string {
  if (!iso) return "Never indexed";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Never indexed";
  const year = parsed.getUTCFullYear();
  const month = String(parsed.getUTCMonth() + 1).padStart(2, "0");
  const day = String(parsed.getUTCDate()).padStart(2, "0");
  const hours = String(parsed.getUTCHours()).padStart(2, "0");
  const minutes = String(parsed.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes} UTC`;
}

export function computeScipSummary(
  repositories: readonly ScipRepositoryStatusItem[],
): ScipStatusSummary {
  let freshCount = 0;
  let staleCount = 0;
  let missingCount = 0;
  let totalSymbols = 0;
  let ramLoadedCount = 0;

  for (const repo of repositories) {
    if (repo.freshness === "FRESH") freshCount += 1;
    else if (repo.freshness === "STALE") staleCount += 1;
    else missingCount += 1;

    if (Number.isFinite(repo.symbols_count) && repo.symbols_count > 0) {
      totalSymbols += Math.trunc(repo.symbols_count);
    }
    if (repo.graph_loaded_in_ram) {
      ramLoadedCount += 1;
    }
  }

  return {
    totalRepositories: repositories.length,
    freshCount,
    staleCount,
    missingCount,
    totalSymbols,
    ramLoadedCount,
  };
}

export interface ScipRepositoryFilterCriteria {
  search?: string;
  projectId?: string;
  freshness?: ScipFreshness | "ALL";
}

export function filterScipRepositories(
  repositories: readonly ScipRepositoryStatusItem[],
  criteria: ScipRepositoryFilterCriteria,
): ScipRepositoryStatusItem[] {
  const term = (criteria.search ?? "").trim().toLowerCase();
  const targetProject = (criteria.projectId ?? "").trim();
  const freshness = criteria.freshness ?? "ALL";

  return repositories.filter((repo) => {
    if (targetProject && repo.project_id !== targetProject) {
      return false;
    }
    if (freshness !== "ALL" && repo.freshness !== freshness) {
      return false;
    }
    if (!term) return true;

    const hay = [
      repo.full_name,
      repo.default_branch,
      repo.commit_sha ?? "",
      repo.latest_commit_sha ?? "",
      repo.indexer_version ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(term);
  });
}

function clampPositiveInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

export async function getScipGraph(
  projectId: string,
  params: ScipGraphQueryParams = {},
): Promise<ScipGraphResponse> {
  const search = new URLSearchParams();
  const repoId =
    typeof params.repository_id === "string" ? params.repository_id.trim() : "";
  const rootSymbol =
    typeof params.root_symbol === "string" ? params.root_symbol.trim() : "";

  if (repoId) {
    search.set("repository_id", repoId);
  }
  if (rootSymbol) {
    search.set("root_symbol", rootSymbol);
  }
  search.set("depth", String(clampPositiveInt(params.depth, 1, 1, 4)));
  search.set("limit", String(clampPositiveInt(params.limit, 200, 1, 500)));

  return apiRequest<ScipGraphResponse>(
    `/api/v1/refactoring/projects/${encodeURIComponent(projectId)}/scip-graph?${search.toString()}`,
    { method: "GET" },
  );
}

export async function getScipSymbolCallers(
  repositoryId: string,
  params: ScipCallerLookupParams,
): Promise<ScipCallerLookupResponse> {
  const search = new URLSearchParams();
  search.set("symbol", params.symbol.trim());
  search.set("depth", String(clampPositiveInt(params.depth, 1, 1, 4)));
  search.set("limit", String(clampPositiveInt(params.limit, 100, 1, 500)));

  return apiRequest<ScipCallerLookupResponse>(
    `/api/v1/refactoring/repositories/${encodeURIComponent(repositoryId)}/scip-index/callers?${search.toString()}`,
    { method: "GET" },
  );
}

export function isForbiddenError(error: unknown): boolean {
  return isApiHttpError(error) && error.status === 403;
}
