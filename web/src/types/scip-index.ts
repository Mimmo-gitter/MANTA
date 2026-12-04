export type ScipFreshness = "FRESH" | "STALE" | "MISSING";

export type ScipQueuePriority = "default" | "high";

export interface ScipRepositoryStatusItem {
  repository_id: string;
  project_id: string;
  full_name: string;
  default_branch: string;
  commit_sha: string | null;
  latest_commit_sha: string | null;
  freshness: ScipFreshness;
  symbols_count: number;
  indexer_version: string | null;
  indexed_at: string | null;
  graph_loaded_in_ram: boolean;
  scip_protobuf_storage_uri: string | null;
}

export interface ScipIndexStatusListResponse {
  repositories: ScipRepositoryStatusItem[];
  total: number;
}

export interface TriggerScipIndexRequest {
  commit_sha?: string | null;
  priority?: ScipQueuePriority;
  repo_path?: string | null;
}

export interface TriggerScipIndexResponse {
  job_id: string;
  repository_id: string;
  commit_sha: string;
  priority: ScipQueuePriority;
  queue: string;
  status: "queued";
}

export interface ScipStatusSummary {
  totalRepositories: number;
  freshCount: number;
  staleCount: number;
  missingCount: number;
  totalSymbols: number;
  ramLoadedCount: number;
}
