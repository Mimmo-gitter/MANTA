/**
 * Contributor directory & GDPR Article 17 erasure contracts (TASK-417-2).
 *
 * Mirrors backend Pydantic schemas:
 * - app/contributors/schemas.py :: ContributorSummaryResponse
 * - app/compliance/schemas.py   :: AnonymizeContributorRequest / AnonymizeContributorResponse
 */

/** PII sentinel written by the backend into erased PostgreSQL columns. */
export const ERASED_PII_SENTINEL = "[DELETED]";

/** GET /api/v1/contributors (array item) and GET /api/v1/contributors/{pseudonym_id}. */
export interface ContributorSummaryResponse {
  /** 64-char lowercase hex HMAC-SHA256 pseudonym. */
  pseudonym_id: string;
  tenant_id: string;
  provider: string;
  external_actor_id: string;
  raw_name: string | null;
  raw_email: string | null;
  raw_handle: string | null;
  is_erased: boolean;
  erased_at: string | null;
}

/** POST /api/v1/compliance/anonymize-contributor request body. */
export interface AnonymizeContributorRequest {
  pseudonym_id?: string;
  contributor_id?: string;
  user_id?: string;
  email?: string;
  github_handle?: string;
  reason?: string;
}

export type AnonymizeContributorStatus = "ERASED" | "ALREADY_ERASED";

/**
 * POST /api/v1/compliance/anonymize-contributor response.
 *
 * NOTE: the backend models the cascade results as integer row/job COUNTS
 * (`discord_mappings_scrubbed`, `slack_mappings_scrubbed`, `metric_snapshots_unlinked`,
 * `vectors_purged`, `redis_entries_trimmed`, `reembed_jobs_queued`) and
 * `audit_log_id` as nullable. Only the salt / PostgreSQL flags are booleans.
 */
export interface AnonymizeContributorResponse {
  pseudonym_id: string;
  tenant_id: string;
  status: AnonymizeContributorStatus;
  erased_at: string;
  salt_destroyed: boolean;
  salt_destruction_queued: boolean;
  postgres_pii_overwritten: boolean;
  discord_mappings_scrubbed: number;
  slack_mappings_scrubbed: number;
  metric_snapshots_unlinked: number;
  vectors_purged: number;
  redis_entries_trimmed: number;
  reembed_jobs_queued: number;
  audit_log_id: string | null;
  detail: string;
}

export type ContributorStatus = "ACTIVE" | "ERASED";

export type ContributorStatusFilter = "ALL" | ContributorStatus;

/** Receipt step states. "failed" is reserved for explicit failures; never inferred. */
export type ErasureStepState =
  | "completed"
  | "queued"
  | "not_completed"
  | "none_found"
  | "failed";

export interface ErasureReceiptStep {
  id:
    | "salt"
    | "postgres"
    | "discord"
    | "slack"
    | "metrics"
    | "vectors"
    | "reembed"
    | "redis"
    | "audit";
  label: string;
  description: string;
  state: ErasureStepState;
  /** Short value shown on the right, e.g. a count. */
  meta?: string;
}

export type ErasureOutcomeTone =
  | "completed"
  | "attention_queued"
  | "attention_incomplete"
  | "already_erased";

export interface ErasureReceiptSummary {
  tone: ErasureOutcomeTone;
  steps: ErasureReceiptStep[];
  completedCount: number;
  queuedCount: number;
  notCompletedCount: number;
}

export interface ContributorDirectoryKpis {
  total: number;
  active: number;
  erased: number;
  /** True when the API returned its hard cap (200) and more records may exist. */
  possiblyTruncated: boolean;
}

/** Client-side outcome of a mutation, retained until the admin closes it. */
export type ErasureAttemptState =
  | { kind: "success"; response: AnonymizeContributorResponse }
  | { kind: "error"; error: ErasureErrorInfo };

export interface ErasureErrorInfo {
  title: string;
  message: string;
  status?: number;
  requestId?: string;
  /** True when the server outcome is unknown (network / 5xx) and must be re-verified. */
  outcomeUnknown: boolean;
  /** True when the backend denied the operation (HTTP 403). */
  forbidden: boolean;
}
