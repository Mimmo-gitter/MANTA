export type AIProcessingMode = "local_only" | "cloud_zdr";

export type ADRRedactionClass =
  | "EMAIL"
  | "IP_ADDRESS"
  | "API_TOKEN"
  | "COMPANY_NAME";

export type ADRDenyListMatchMode = "literal" | "regex";

export interface TenantADRDenyListEntry {
  pattern: string;
  match_mode: ADRDenyListMatchMode;
  redaction_class: ADRRedactionClass;
  case_sensitive: boolean;
}

export interface TenantADRDenyListConfig {
  version: 1;
  auto_include_tenant_identity: boolean;
  terms: string[];
  entries: TenantADRDenyListEntry[];
}

export type ReindexStatus =
  | "idle"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | (string & {});

export interface TenantSettingsResponse {
  tenant_id: string;
  slug: string;
  name: string;
  allowed_domain: string | null;
  industry: string | null;
  tier: string;
  status: string;
  max_projects: number;
  ai_processing_mode: AIProcessingMode;
  retention_days: number;
  adr_deny_list?: TenantADRDenyListConfig;
  active_embedding_dimensions: number;
  active_embedding_model: string;
  active_llm_model: string;
  reindexing: boolean;
  reindex_status: ReindexStatus;
  reindexed_count: number;
  reindex_total_count: number;
  reindex_job_id: string | null;
  reindex_error: string | null;
  updated_at: string;
}

/**
 * Partial update payload for PATCH /api/v1/tenants/settings.
 * Backend enforces `extra="forbid"` and rejects explicit `null` for
 * `name`, `ai_processing_mode`, `retention_days`, and `adr_deny_list`.
 */
export interface TenantSettingsUpdatePayload {
  name?: string;
  allowed_domain?: string | null;
  industry?: string | null;
  ai_processing_mode?: AIProcessingMode;
  retention_days?: number;
  adr_deny_list?: TenantADRDenyListConfig;
}

export interface TenantSettingsDraft {
  name: string;
  allowed_domain: string;
  industry: string;
  ai_processing_mode: AIProcessingMode;
  retention_days_input: string;
  adr_deny_list: TenantADRDenyListConfig;
}

export interface TenantSettingsValidationErrors {
  name?: string;
  allowed_domain?: string;
  industry?: string;
  retention_days?: string;
  adr_deny_list?: string;
}
