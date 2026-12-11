import { apiRequest } from "@/lib/api-client";
import type {
  ADRRedactionClass,
  AIProcessingMode,
  TenantADRDenyListConfig,
  TenantADRDenyListEntry,
  TenantSettingsDraft,
  TenantSettingsResponse,
  TenantSettingsUpdatePayload,
  TenantSettingsValidationErrors,
} from "@/types/tenant-settings";

export const TENANT_RETENTION_MIN_DAYS = 7;
export const TENANT_RETENTION_MAX_DAYS = 3650;

export const ADR_DENY_LIST_MIN_LENGTH = 2;
export const ADR_DENY_LIST_MAX_LENGTH = 256;
export const ADR_DENY_LIST_MAX_TERMS = 500;
export const ADR_DENY_LIST_MAX_ENTRIES = 500;

export const NESTED_QUANTIFIER_PATTERN =
  /\([^)]*(?:\+|\*|\{\d+,?\d*\})[^)]*\)(?:\+|\*|\{\d+,?\d*\})/;

export const DEFAULT_TENANT_ADR_DENY_LIST: TenantADRDenyListConfig = {
  version: 1,
  auto_include_tenant_identity: true,
  terms: [],
  entries: [],
};

export interface RedactionClassOption {
  value: ADRRedactionClass;
  label: string;
  placeholder: string;
}

export const ADR_REDACTION_CLASS_OPTIONS: readonly RedactionClassOption[] = [
  {
    value: "COMPANY_NAME",
    label: "Company / Internal Term",
    placeholder: "[REDACTED_COMPANY_NAME]",
  },
  {
    value: "API_TOKEN",
    label: "Secret / Token",
    placeholder: "[REDACTED_API_TOKEN]",
  },
  {
    value: "EMAIL",
    label: "Email Address",
    placeholder: "[REDACTED_EMAIL]",
  },
  {
    value: "IP_ADDRESS",
    label: "IP Address",
    placeholder: "[REDACTED_IP_ADDRESS]",
  },
] as const;

export interface RetentionPresetOption {
  days: number;
  shortLabel: string;
  label: string;
}

export const TENANT_RETENTION_PRESETS: readonly RetentionPresetOption[] = [
  { days: 30, shortLabel: "30d", label: "30 days" },
  { days: 90, shortLabel: "90d", label: "90 days (Default)" },
  { days: 180, shortLabel: "180d", label: "180 days" },
  { days: 365, shortLabel: "1y", label: "365 days" },
  { days: 730, shortLabel: "2y", label: "730 days" },
] as const;

export const REINDEX_POLL_INTERVAL_MS = 2_500;

const ALLOWED_DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export async function getTenantSettings(): Promise<TenantSettingsResponse> {
  return apiRequest<TenantSettingsResponse>("/api/v1/tenants/settings", {
    method: "GET",
  });
}

export async function updateTenantSettings(
  payload: TenantSettingsUpdatePayload,
): Promise<TenantSettingsResponse> {
  return apiRequest<TenantSettingsResponse>("/api/v1/tenants/settings", {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function normalizeAllowedDomain(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase().replace(/^@+/, "");
  return cleaned.length > 0 ? cleaned : null;
}

export function normalizeOptionalText(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function parseRetentionDaysInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) {
    return null;
  }
  return parsed;
}

export function normalizeTenantDenyList(
  raw?: Partial<TenantADRDenyListConfig> | null,
): TenantADRDenyListConfig {
  const seenTerms = new Set<string>();
  const terms: string[] = [];

  for (const item of raw?.terms ?? []) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seenTerms.has(key)) continue;
    seenTerms.add(key);
    terms.push(cleaned);
  }

  const seenEntries = new Set<string>();
  const entries: TenantADRDenyListEntry[] = [];

  for (const entry of raw?.entries ?? []) {
    if (!entry || typeof entry.pattern !== "string") continue;
    const pattern = entry.pattern.trim();
    if (!pattern) continue;
    const match_mode = entry.match_mode === "regex" ? "regex" : "literal";
    const redaction_class: ADRRedactionClass =
      entry.redaction_class === "EMAIL" ||
      entry.redaction_class === "IP_ADDRESS" ||
      entry.redaction_class === "API_TOKEN" ||
      entry.redaction_class === "COMPANY_NAME"
        ? entry.redaction_class
        : "COMPANY_NAME";
    const case_sensitive = Boolean(entry.case_sensitive);
    const dedupKey = JSON.stringify([
      case_sensitive ? pattern : pattern.toLowerCase(),
      match_mode,
      redaction_class,
      case_sensitive,
    ]);
    if (seenEntries.has(dedupKey)) continue;
    seenEntries.add(dedupKey);
    entries.push({
      pattern,
      match_mode,
      redaction_class,
      case_sensitive,
    });
  }

  return {
    version: 1,
    auto_include_tenant_identity: raw?.auto_include_tenant_identity ?? true,
    terms,
    entries,
  };
}

export function validateDenyListTermInput(
  rawTerm: string,
  existingTerms: readonly string[],
): string | null {
  const cleaned = rawTerm.trim();
  if (cleaned.length === 0) {
    return "Enter a custom term (2–256 characters) to add to the deny-list.";
  }
  if (cleaned.length < ADR_DENY_LIST_MIN_LENGTH) {
    return `Deny-list term must be at least ${ADR_DENY_LIST_MIN_LENGTH} non-whitespace characters.`;
  }
  if (cleaned.length > ADR_DENY_LIST_MAX_LENGTH) {
    return `Deny-list term must be ${ADR_DENY_LIST_MAX_LENGTH} characters or fewer.`;
  }
  if (existingTerms.length >= ADR_DENY_LIST_MAX_TERMS) {
    return `Maximum of ${ADR_DENY_LIST_MAX_TERMS} custom deny-list terms reached.`;
  }
  const normalizedKey = cleaned.toLowerCase();
  if (existingTerms.some((t) => t.trim().toLowerCase() === normalizedKey)) {
    return `Term "${cleaned}" is already in the deny-list.`;
  }
  return null;
}

export function validateDenyListEntryInput(
  entry: TenantADRDenyListEntry,
  existingEntries: readonly TenantADRDenyListEntry[],
): string | null {
  const cleaned = entry.pattern.trim();
  if (cleaned.length === 0) {
    return "Enter a pattern (2–256 characters) before adding a rule.";
  }
  if (cleaned.length < ADR_DENY_LIST_MIN_LENGTH) {
    return `Pattern must be at least ${ADR_DENY_LIST_MIN_LENGTH} non-whitespace characters.`;
  }
  if (cleaned.length > ADR_DENY_LIST_MAX_LENGTH) {
    return `Pattern must be ${ADR_DENY_LIST_MAX_LENGTH} characters or fewer.`;
  }
  if (existingEntries.length >= ADR_DENY_LIST_MAX_ENTRIES) {
    return `Maximum of ${ADR_DENY_LIST_MAX_ENTRIES} advanced rules reached.`;
  }

  if (entry.match_mode === "regex") {
    if (NESTED_QUANTIFIER_PATTERN.test(cleaned)) {
      return "Unsafe nested quantifier detected in regex pattern (e.g. (a+)+). Simplify the expression.";
    }
    try {
      const compiled = new RegExp(cleaned, entry.case_sensitive ? "" : "i");
      if (compiled.test("")) {
        return "Regex pattern must not match empty strings.";
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : "Syntax error";
      return `Invalid regex pattern: ${detail}`;
    }
  }

  const candidateKey = JSON.stringify([
    entry.case_sensitive ? cleaned : cleaned.toLowerCase(),
    entry.match_mode,
    entry.redaction_class,
    entry.case_sensitive,
  ]);
  const duplicate = existingEntries.some(
    (item) =>
      JSON.stringify([
        item.case_sensitive
          ? item.pattern.trim()
          : item.pattern.trim().toLowerCase(),
        item.match_mode,
        item.redaction_class,
        item.case_sensitive,
      ]) === candidateKey,
  );
  if (duplicate) {
    return "An identical deny-list rule already exists.";
  }

  return null;
}

export function areDenyListsEqual(
  a?: Partial<TenantADRDenyListConfig> | null,
  b?: Partial<TenantADRDenyListConfig> | null,
): boolean {
  const normA = normalizeTenantDenyList(a);
  const normB = normalizeTenantDenyList(b);
  return JSON.stringify(normA) === JSON.stringify(normB);
}

export function createDraftFromSettings(
  settings: TenantSettingsResponse,
): TenantSettingsDraft {
  return {
    name: settings.name,
    allowed_domain: settings.allowed_domain ?? "",
    industry: settings.industry ?? "",
    ai_processing_mode: settings.ai_processing_mode,
    retention_days_input: String(settings.retention_days),
    adr_deny_list: normalizeTenantDenyList(settings.adr_deny_list),
  };
}

export function getEditableSettingsSignature(
  settings: Pick<
    TenantSettingsResponse,
    | "name"
    | "allowed_domain"
    | "industry"
    | "ai_processing_mode"
    | "retention_days"
    | "adr_deny_list"
  >,
): string {
  return JSON.stringify({
    name: settings.name.trim(),
    allowed_domain: normalizeAllowedDomain(settings.allowed_domain),
    industry: normalizeOptionalText(settings.industry),
    ai_processing_mode: settings.ai_processing_mode,
    retention_days: settings.retention_days,
    adr_deny_list: normalizeTenantDenyList(settings.adr_deny_list),
  });
}

export function validateTenantSettingsDraft(
  draft: TenantSettingsDraft,
): TenantSettingsValidationErrors {
  const errors: TenantSettingsValidationErrors = {};

  const trimmedName = draft.name.trim();
  if (trimmedName.length === 0) {
    errors.name = "Organization name is required.";
  } else if (trimmedName.length < 2) {
    errors.name = "Organization name must be at least 2 characters.";
  } else if (trimmedName.length > 255) {
    errors.name = "Organization name must be 255 characters or fewer.";
  }

  const normalizedDomain = normalizeAllowedDomain(draft.allowed_domain);
  if (normalizedDomain !== null) {
    if (normalizedDomain.length > 255) {
      errors.allowed_domain = "Allowed domain must be 255 characters or fewer.";
    } else if (!ALLOWED_DOMAIN_PATTERN.test(normalizedDomain)) {
      errors.allowed_domain =
        "Enter a valid domain such as company.com without https:// or spaces.";
    }
  }

  const normalizedIndustry = normalizeOptionalText(draft.industry);
  if (normalizedIndustry !== null && normalizedIndustry.length > 255) {
    errors.industry = "Industry must be 255 characters or fewer.";
  }

  const parsedRetention = parseRetentionDaysInput(draft.retention_days_input);
  if (parsedRetention === null) {
    errors.retention_days = `Enter a whole number of days between ${TENANT_RETENTION_MIN_DAYS} and ${TENANT_RETENTION_MAX_DAYS}.`;
  } else if (
    parsedRetention < TENANT_RETENTION_MIN_DAYS ||
    parsedRetention > TENANT_RETENTION_MAX_DAYS
  ) {
    errors.retention_days = `Retention period must be between ${TENANT_RETENTION_MIN_DAYS} and ${TENANT_RETENTION_MAX_DAYS} days.`;
  }

  const normalizedDenyList = normalizeTenantDenyList(draft.adr_deny_list);
  if (normalizedDenyList.terms.length > ADR_DENY_LIST_MAX_TERMS) {
    errors.adr_deny_list = `Maximum of ${ADR_DENY_LIST_MAX_TERMS} deny-list terms exceeded.`;
  } else if (normalizedDenyList.entries.length > ADR_DENY_LIST_MAX_ENTRIES) {
    errors.adr_deny_list = `Maximum of ${ADR_DENY_LIST_MAX_ENTRIES} deny-list rules exceeded.`;
  } else {
    for (const term of normalizedDenyList.terms) {
      if (
        term.length < ADR_DENY_LIST_MIN_LENGTH ||
        term.length > ADR_DENY_LIST_MAX_LENGTH
      ) {
        errors.adr_deny_list = `Each deny-list term must be between ${ADR_DENY_LIST_MIN_LENGTH} and ${ADR_DENY_LIST_MAX_LENGTH} characters.`;
        break;
      }
    }
    if (!errors.adr_deny_list) {
      for (const entry of normalizedDenyList.entries) {
        const entryErr = validateDenyListEntryInput(entry, []);
        if (entryErr) {
          errors.adr_deny_list = entryErr;
          break;
        }
      }
    }
  }

  return errors;
}

/**
 * Builds a minimal, diff-only PATCH payload strictly conforming to
 * backend `TenantSettingsUpdateRequest` (`extra="forbid"`, no explicit `null`
 * for required fields `name`, `ai_processing_mode`, `retention_days`).
 */
export function buildTenantSettingsPatch(
  current: TenantSettingsResponse,
  draft: TenantSettingsDraft,
): TenantSettingsUpdatePayload {
  const patch: TenantSettingsUpdatePayload = {};

  const nextName = draft.name.trim();
  if (nextName.length >= 2 && nextName !== current.name) {
    patch.name = nextName;
  }

  const nextDomain = normalizeAllowedDomain(draft.allowed_domain);
  const currentDomain = normalizeAllowedDomain(current.allowed_domain);
  if (nextDomain !== currentDomain) {
    patch.allowed_domain = nextDomain;
  }

  const nextIndustry = normalizeOptionalText(draft.industry);
  const currentIndustry = normalizeOptionalText(current.industry);
  if (nextIndustry !== currentIndustry) {
    patch.industry = nextIndustry;
  }

  if (draft.ai_processing_mode !== current.ai_processing_mode) {
    patch.ai_processing_mode = draft.ai_processing_mode;
  }

  const parsedRetention = parseRetentionDaysInput(draft.retention_days_input);
  if (
    parsedRetention !== null &&
    parsedRetention >= TENANT_RETENTION_MIN_DAYS &&
    parsedRetention <= TENANT_RETENTION_MAX_DAYS &&
    parsedRetention !== current.retention_days
  ) {
    patch.retention_days = parsedRetention;
  }

  const nextDenyList = normalizeTenantDenyList(draft.adr_deny_list);
  const currentDenyList = normalizeTenantDenyList(current.adr_deny_list);
  if (!areDenyListsEqual(nextDenyList, currentDenyList)) {
    patch.adr_deny_list = nextDenyList;
  }

  return patch;
}

export function hasTenantSettingsChanges(
  current: TenantSettingsResponse | undefined,
  draft: TenantSettingsDraft,
): boolean {
  if (!current) return false;
  if (draft.name.trim() !== current.name) return true;
  if (
    normalizeAllowedDomain(draft.allowed_domain) !==
    normalizeAllowedDomain(current.allowed_domain)
  ) {
    return true;
  }
  if (
    normalizeOptionalText(draft.industry) !==
    normalizeOptionalText(current.industry)
  ) {
    return true;
  }
  if (draft.ai_processing_mode !== current.ai_processing_mode) return true;
  if (!areDenyListsEqual(draft.adr_deny_list, current.adr_deny_list)) {
    return true;
  }

  const parsedRetention = parseRetentionDaysInput(draft.retention_days_input);
  if (parsedRetention === null) {
    return draft.retention_days_input.trim() !== String(current.retention_days);
  }
  return parsedRetention !== current.retention_days;
}

export function isReindexActive(
  settings?: Pick<TenantSettingsResponse, "reindexing" | "reindex_status"> | null,
): boolean {
  if (!settings) return false;
  if (settings.reindexing) return true;
  const normalizedStatus = settings.reindex_status.trim().toLowerCase();
  return normalizedStatus === "queued" || normalizedStatus === "running";
}

export function getReindexProgressPercent(
  reindexedCount: number,
  totalCount: number,
): number | null {
  if (!Number.isFinite(totalCount) || totalCount <= 0) {
    return null;
  }
  const safeDone = Math.max(0, Math.min(reindexedCount, totalCount));
  return Math.round((safeDone / totalCount) * 100);
}

export function formatRetentionDuration(days: number): string {
  if (!Number.isFinite(days) || days < 1) {
    return "Invalid retention window";
  }
  if (days < 30) {
    const weeks = Math.round((days / 7) * 10) / 10;
    return `${days} days (~${weeks} ${weeks === 1 ? "week" : "weeks"})`;
  }
  if (days < 365) {
    const months = Math.round((days / 30) * 10) / 10;
    return `${days} days (~${months} ${months === 1 ? "month" : "months"})`;
  }
  const years = Math.round((days / 365) * 10) / 10;
  return `${days} days (~${years} ${years === 1 ? "year" : "years"})`;
}

export function getAiModeLabel(mode: AIProcessingMode): string {
  return mode === "local_only" ? "Local-Only Sovereign" : "Cloud ZDR";
}
