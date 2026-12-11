export type AuditOutcome = "ALLOWED" | "DENIED";

export type AuditSeverity = "INFO" | "WARNING" | "CRITICAL" | (string & {});

export interface AuditLogEntry {
  id: string;
  tenant_id: string;
  actor_id: string | null;
  actor_email: string | null;
  actor_name: string | null;
  actor: string;
  operation: string;
  action: string;
  entity_type: string;
  entity_id: string;
  target: string;
  outcome: AuditOutcome;
  severity: AuditSeverity;
  component: string;
  trace_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
  payload_before: Record<string, unknown> | null;
  payload_after: Record<string, unknown> | null;
  occurred_at: string;
}

export interface AuditLogListResponse {
  items: AuditLogEntry[];
  total: number;
  limit: number;
  offset: number;
}

export interface AuditLogQueryParams {
  actor?: string;
  operation?: string;
  outcome?: AuditOutcome | "";
  from_date?: string;
  to_date?: string;
  limit?: number;
  offset?: number;
}

export type AuditDiffStatus = "added" | "removed" | "changed" | "unchanged";

export interface AuditPayloadDiffRow {
  path: string;
  status: AuditDiffStatus;
  beforeValue: unknown;
  afterValue: unknown;
}

export interface AuditPayloadDiffSummary {
  rows: AuditPayloadDiffRow[];
  addedCount: number;
  removedCount: number;
  changedCount: number;
  unchangedCount: number;
  hasAnyPayload: boolean;
}

export interface AuditLogWindowSummary {
  totalMatching: number;
  shownCount: number;
  allowedInView: number;
  deniedInView: number;
  uniqueActorsInView: number;
}
