export interface ADRSearchResultItem {
  id: string;
  tenant_id: string;
  project_id: string;
  title: string;
  decision_summary: string | null;
  architecture_pattern: string | null;
  visibility: string;
  status: string;
  sanitization_verified: boolean;
  similarity: number | null;
  redaction_count: number;
  source_commit_sha: string | null;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ADRSearchResponse {
  query: string;
  items: ADRSearchResultItem[];
  total: number;
  rebuilding: boolean;
  reindex_status: string;
  reindexed_count: number;
  reindex_total_count: number;
  ai_processing_mode: string;
  active_embedding_dimensions: number;
  active_embedding_model: string;
  available_patterns: string[];
}

export interface ADRSearchParams {
  q?: string;
  limit?: number;
  minSimilarity?: number;
  architecturePattern?: string;
  visibility?: string;
  projectId?: string;
}
