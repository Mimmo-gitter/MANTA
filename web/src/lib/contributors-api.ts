import { apiRequest, isApiHttpError } from "@/lib/api-client";
import {
  ERASED_PII_SENTINEL,
  type AnonymizeContributorRequest,
  type AnonymizeContributorResponse,
  type ContributorDirectoryKpis,
  type ContributorStatus,
  type ContributorStatusFilter,
  type ContributorSummaryResponse,
  type ErasureErrorInfo,
  type ErasureReceiptStep,
  type ErasureReceiptSummary,
} from "@/types/contributors";

/** Backend hard cap for GET /api/v1/contributors (`.limit(200)`, no pagination params). */
export const CONTRIBUTORS_API_MAX_RESULTS = 200;

/** Length of the human-typeable pseudonym reference used in the UI and typed confirmation. */
export const PSEUDONYM_SHORT_REF_LENGTH = 12;

/** Audit operation substring for GDPR erasure events (backend records `compliance.contributor.anonymized`). */
export const CONTRIBUTOR_ERASURE_AUDIT_OPERATION = "contributor.anonymized";

// ---------------------------------------------------------------------------
// API functions (all authenticated via apiRequest)
// ---------------------------------------------------------------------------

/** GET /api/v1/contributors — tenant-scoped contributor directory (max 200, no query params). */
export async function listContributors(): Promise<
  ContributorSummaryResponse[]
> {
  return apiRequest<ContributorSummaryResponse[]>("/api/v1/contributors", {
    method: "GET",
  });
}

/** GET /api/v1/contributors/{pseudonym_id} — single tenant-scoped contributor record. */
export async function getContributor(
  pseudonymId: string,
): Promise<ContributorSummaryResponse> {
  return apiRequest<ContributorSummaryResponse>(
    `/api/v1/contributors/${encodeURIComponent(pseudonymId)}`,
    { method: "GET" },
  );
}

/** Build the minimal erasure request body: the pseudonym only, never raw PII. */
export function buildAnonymizeRequest(
  pseudonymId: string,
): AnonymizeContributorRequest {
  const clean = pseudonymId.trim();
  if (!clean) {
    throw new Error("A contributor pseudonym is required to request erasure.");
  }
  return { pseudonym_id: clean };
}

/** POST /api/v1/compliance/anonymize-contributor — irreversible GDPR Art. 17 erasure. */
export async function anonymizeContributor(
  pseudonymId: string,
): Promise<AnonymizeContributorResponse> {
  return apiRequest<AnonymizeContributorResponse>(
    "/api/v1/compliance/anonymize-contributor",
    {
      method: "POST",
      body: JSON.stringify(buildAnonymizeRequest(pseudonymId)),
    },
  );
}

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

/** True when a PII field holds a real value (not null, blank, or the erasure sentinel). */
export function isUsablePii(value: string | null | undefined): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim() !== ERASED_PII_SENTINEL
  );
}

export function getContributorStatus(
  contributor: Pick<ContributorSummaryResponse, "is_erased">,
): ContributorStatus {
  return contributor.is_erased ? "ERASED" : "ACTIVE";
}

/** First 12 hex characters of the pseudonym — short enough to type, long enough to be unique. */
export function getPseudonymShortRef(pseudonymId: string): string {
  return pseudonymId.trim().slice(0, PSEUDONYM_SHORT_REF_LENGTH);
}

/** Case-sensitive exact match of the typed confirmation against the pseudonym reference. */
export function isErasureConfirmationValid(
  typed: string,
  pseudonymId: string,
): boolean {
  const expected = getPseudonymShortRef(pseudonymId);
  return expected.length > 0 && typed === expected;
}

/** Primary display label: name → handle → email, or [DELETED] for erased records. */
export function getContributorDisplayName(
  contributor: ContributorSummaryResponse,
): string {
  if (contributor.is_erased) return ERASED_PII_SENTINEL;
  if (isUsablePii(contributor.raw_name)) return contributor.raw_name.trim();
  if (isUsablePii(contributor.raw_handle))
    return `@${contributor.raw_handle.trim()}`;
  if (isUsablePii(contributor.raw_email)) return contributor.raw_email.trim();
  return "Unnamed contributor";
}

/** Secondary line under the display name, avoiding repeating the primary label. */
export function getContributorSecondaryLabel(
  contributor: ContributorSummaryResponse,
): string | null {
  if (contributor.is_erased) return "PII overwritten";
  const parts: string[] = [];
  const hasName = isUsablePii(contributor.raw_name);
  if (hasName && isUsablePii(contributor.raw_handle)) {
    parts.push(`@${contributor.raw_handle.trim()}`);
  }
  if (
    (hasName || isUsablePii(contributor.raw_handle)) &&
    isUsablePii(contributor.raw_email)
  ) {
    parts.push(contributor.raw_email.trim());
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Render a nullable PII field for detail views. */
export function formatPiiField(
  value: string | null | undefined,
  isErased: boolean,
): string {
  if (isErased) return ERASED_PII_SENTINEL;
  if (typeof value === "string" && value.trim() === ERASED_PII_SENTINEL) {
    return ERASED_PII_SENTINEL;
  }
  return isUsablePii(value) ? value.trim() : "Not provided";
}

const PROVIDER_LABELS: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  jira: "Jira",
  slack: "Slack",
  discord: "Discord",
  bitbucket: "Bitbucket",
};

export function formatProviderLabel(provider: string): string {
  const clean = provider.trim();
  if (!clean) return "Unknown";
  const known = PROVIDER_LABELS[clean.toLowerCase()];
  if (known) return known;
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

export function computeDirectoryKpis(
  contributors: readonly ContributorSummaryResponse[],
): ContributorDirectoryKpis {
  let erased = 0;
  for (const contributor of contributors) {
    if (contributor.is_erased) erased += 1;
  }
  return {
    total: contributors.length,
    active: contributors.length - erased,
    erased,
    possiblyTruncated: contributors.length >= CONTRIBUTORS_API_MAX_RESULTS,
  };
}

export function listDistinctProviders(
  contributors: readonly ContributorSummaryResponse[],
): string[] {
  const seen = new Map<string, string>();
  for (const contributor of contributors) {
    const key = contributor.provider.trim().toLowerCase();
    if (key && !seen.has(key)) seen.set(key, contributor.provider.trim());
  }
  return Array.from(seen.values()).sort((a, b) =>
    formatProviderLabel(a).localeCompare(formatProviderLabel(b)),
  );
}

export interface ContributorFilterState {
  query: string;
  status: ContributorStatusFilter;
  provider: string;
}

/** Client-side search/filter over the loaded records (the API exposes no filter params). */
export function filterContributors(
  contributors: readonly ContributorSummaryResponse[],
  filters: ContributorFilterState,
): ContributorSummaryResponse[] {
  const needle = filters.query.trim().toLowerCase().replace(/^#/, "");
  const providerKey = filters.provider.trim().toLowerCase();

  return contributors.filter((contributor) => {
    if (
      filters.status !== "ALL" &&
      getContributorStatus(contributor) !== filters.status
    ) {
      return false;
    }
    if (
      providerKey &&
      contributor.provider.trim().toLowerCase() !== providerKey
    ) {
      return false;
    }
    if (!needle) return true;

    const haystack = [
      contributor.pseudonym_id,
      ...(contributor.is_erased ? [] : [contributor.external_actor_id]),
      ...[
        contributor.raw_name,
        contributor.raw_email,
        contributor.raw_handle,
      ].filter(isUsablePii),
    ];

    return haystack.some((value) => value.toLowerCase().includes(needle));
  });
}

// ---------------------------------------------------------------------------
// Erasure receipt derivation — strictly from backend response values
// ---------------------------------------------------------------------------

function safeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function plural(
  count: number,
  singular: string,
  pluralForm = `${singular}s`,
): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function countStep(
  id: ErasureReceiptStep["id"],
  label: string,
  description: string,
  count: number,
  unit: string,
  unitPlural?: string,
): ErasureReceiptStep {
  return count > 0
    ? {
        id,
        label,
        description,
        state: "completed",
        meta: plural(count, unit, unitPlural),
      }
    : { id, label, description, state: "none_found", meta: "None found" };
}

/**
 * Translate the backend receipt into display steps.
 *
 * Rules: a queued operation is never shown as completed; counts of 0 are shown as
 * "none found" (not as success); "failed" is never inferred from a false flag.
 */
export function buildErasureReceipt(
  response: AnonymizeContributorResponse,
): ErasureReceiptSummary {
  if (response.status === "ALREADY_ERASED") {
    return {
      tone: "already_erased",
      steps: [],
      completedCount: 0,
      queuedCount: 0,
      notCompletedCount: 0,
    };
  }

  const saltStep: ErasureReceiptStep = response.salt_destroyed
    ? {
        id: "salt",
        label: "Destroy contributor KMS salt",
        description:
          "Cryptographic salt destroyed; pseudonymized linkage invalidated.",
        state: "completed",
      }
    : response.salt_destruction_queued
      ? {
          id: "salt",
          label: "Destroy contributor KMS salt",
          description:
            "KMS unavailable — destruction queued for automatic retry. Not yet completed.",
          state: "queued",
          meta: "Retry queued",
        }
      : {
          id: "salt",
          label: "Destroy contributor KMS salt",
          description:
            "Salt was not destroyed and no retry job was queued. Escalate to platform operations.",
          state: "not_completed",
        };

  const reembedCount = safeCount(response.reembed_jobs_queued);

  const steps: ErasureReceiptStep[] = [
    saltStep,
    {
      id: "postgres",
      label: "Overwrite PostgreSQL personal fields",
      description: `Name, email and handle replaced with ${ERASED_PII_SENTINEL}.`,
      state: response.postgres_pii_overwritten ? "completed" : "not_completed",
    },
    countStep(
      "discord",
      "Scrub Discord identity mappings",
      "GitHub ↔ Discord identity mappings linked to the contributor.",
      safeCount(response.discord_mappings_scrubbed),
      "mapping",
    ),
    countStep(
      "slack",
      "Scrub Slack identity mappings",
      "GitHub ↔ Slack identity mappings linked to the contributor.",
      safeCount(response.slack_mappings_scrubbed),
      "mapping",
    ),
    countStep(
      "metrics",
      "Unlink metric snapshots",
      "Metric snapshots referencing the contributor.",
      safeCount(response.metric_snapshots_unlinked),
      "snapshot",
    ),
    countStep(
      "vectors",
      "Purge ADR vector embeddings",
      "ADRs with author-attributed text scrubbed and embeddings cleared.",
      safeCount(response.vectors_purged),
      "ADR",
    ),
    reembedCount > 0
      ? {
          id: "reembed",
          label: "Re-index purged ADRs",
          description: "Re-embedding runs asynchronously; not yet completed.",
          state: "queued",
          meta: `${plural(reembedCount, "job")} queued`,
        }
      : {
          id: "reembed",
          label: "Re-index purged ADRs",
          description: "No approved ADRs required re-embedding.",
          state: "none_found",
          meta: "None queued",
        },
    countStep(
      "redis",
      "Trim Redis stream entries",
      "Real-time stream entries referencing the contributor.",
      safeCount(response.redis_entries_trimmed),
      "entry",
      "entries",
    ),
    response.audit_log_id
      ? {
          id: "audit",
          label: "Record compliance audit event",
          description: "Immutable audit entry written for tenant verification.",
          state: "completed",
          meta: response.audit_log_id.slice(0, 8),
        }
      : {
          id: "audit",
          label: "Record compliance audit event",
          description: "The backend did not return an audit log identifier.",
          state: "not_completed",
        },
  ];

  let completedCount = 0;
  let queuedCount = 0;
  let notCompletedCount = 0;
  for (const step of steps) {
    if (step.state === "completed") completedCount += 1;
    else if (step.state === "queued") queuedCount += 1;
    else if (step.state === "not_completed" || step.state === "failed")
      notCompletedCount += 1;
  }

  const tone =
    !response.salt_destroyed && !response.salt_destruction_queued
      ? "attention_incomplete"
      : !response.postgres_pii_overwritten || !response.audit_log_id
        ? "attention_incomplete"
        : !response.salt_destroyed
          ? "attention_queued"
          : "completed";

  return { tone, steps, completedCount, queuedCount, notCompletedCount };
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

/** Map a failed erasure request to a clear, non-misleading message. */
export function describeErasureError(error: unknown): ErasureErrorInfo {
  if (isApiHttpError(error)) {
    const base = {
      status: error.status,
      requestId: error.requestId,
    };
    if (error.status === 401) {
      return {
        ...base,
        title: "Session expired",
        message:
          "Your session is no longer valid. Sign in again, then retry the erasure.",
        outcomeUnknown: false,
        forbidden: false,
      };
    }
    if (error.status === 403) {
      return {
        ...base,
        title: "Erasure not permitted",
        message:
          "The server denied this request. Your account lacks the ANONYMIZE_CONTRIBUTOR permission for this tenant.",
        outcomeUnknown: false,
        forbidden: true,
      };
    }
    if (error.status === 404) {
      return {
        ...base,
        title: "Contributor not found",
        message:
          "No contributor with this pseudonym exists in the active tenant. Refresh the directory and try again.",
        outcomeUnknown: false,
        forbidden: false,
      };
    }
    if (error.status === 422) {
      return {
        ...base,
        title: "Request rejected by validation",
        message: error.detail ?? error.message,
        outcomeUnknown: false,
        forbidden: false,
      };
    }
    if (error.status >= 500) {
      return {
        ...base,
        title: "Erasure outcome unknown",
        message:
          "The server returned an error. Some erasure steps may already have been applied. The directory has been refreshed — verify the contributor's status before retrying.",
        outcomeUnknown: true,
        forbidden: false,
      };
    }
    return {
      ...base,
      title: "Erasure request failed",
      message: error.message,
      outcomeUnknown: false,
      forbidden: false,
    };
  }

  const message = error instanceof Error ? error.message : "";
  if (/session has expired/i.test(message)) {
    return {
      title: "Session expired",
      message:
        "Your session expired before the request was sent. Sign in again, then retry.",
      outcomeUnknown: false,
      forbidden: false,
    };
  }

  return {
    title: "Erasure outcome unknown",
    message:
      "The request could not be completed due to a network error. It may or may not have reached the server — verify the contributor's status before retrying.",
    outcomeUnknown: true,
    forbidden: false,
  };
}

export function isForbiddenError(error: unknown): boolean {
  return isApiHttpError(error) && error.status === 403;
}

/** Extract only non-PII, whitelisted metrics from an erasure audit payload. */
export function summarizeErasureAuditPayload(
  payload: Record<string, unknown> | null | undefined,
): string[] {
  if (!payload) return [];
  const parts: string[] = [];
  if (payload.salt_destroyed === true) parts.push("Salt destroyed");
  else if (payload.salt_destruction_queued === true)
    parts.push("Salt retry queued");
  else if (payload.salt_destroyed === false) parts.push("Salt not destroyed");
  if (payload.postgres_pii_overwritten === true) parts.push("PII overwritten");
  const vectors = safeCount(payload.vectors_purged);
  if (vectors > 0) parts.push(`${plural(vectors, "ADR")} purged`);
  const mappings =
    safeCount(payload.discord_mappings_scrubbed) +
    safeCount(payload.slack_mappings_scrubbed);
  if (mappings > 0) parts.push(`${plural(mappings, "mapping")} scrubbed`);
  return parts;
}

export interface ErasurePreviewBreakdown {
  contributor: number;
  salts: number;
  discord_mappings: number;
  slack_mappings: number;
  metric_snapshots: number;
  anonymized_adrs: number;
  adr_sources: number;
}

export interface ErasurePreviewResponse {
  pseudonym_id: string;
  estimated_records: number;
  breakdown?: ErasurePreviewBreakdown;
}

/** GET /api/v1/compliance/erasure-preview/{pseudonym_id} — read-only erasure preview. */
export async function getErasurePreview(
  pseudonymId: string,
): Promise<ErasurePreviewResponse> {
  const clean = pseudonymId.trim();

  if (!clean) {
    throw new Error("A contributor pseudonym is required for erasure preview.");
  }

  return apiRequest<ErasurePreviewResponse>(
    `/api/v1/compliance/erasure-preview/${encodeURIComponent(clean)}`,
    { method: "GET" },
  );
}
