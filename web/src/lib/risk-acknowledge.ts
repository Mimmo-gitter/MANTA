import type {
  DashboardRisk,
  DashboardStateResponse,
} from "@/types/dashboard-state";
import type { RiskStreamEventLike } from "@/types/risks-alerts";
import error from "next/error";

export const RISK_ACKNOWLEDGED_EVENT_TYPE = "risk.acknowledged";

export const MAX_REMEDIATION_NOTE_LENGTH = 300;
/** The sign-off checkbox: "Silence escalation alerts for 24 hours". */
export const ESCALATION_SILENCE_HOURS = 24;

export interface AcknowledgeInput {
  remediationNote: string;
  silenceEscalation: boolean;
}

export interface AcknowledgeRequestBody {
  remediation_note: string;
  silence_escalation_hours: number;
}

export function toAcknowledgeRequestBody(
  input: AcknowledgeInput,
): AcknowledgeRequestBody {
  return {
    remediation_note: input.remediationNote.trim(),
    silence_escalation_hours: input.silenceEscalation
      ? ESCALATION_SILENCE_HOURS
      : 0,
  };
}

/** Returns an error message, or null when the note is acceptable. */
export function validateRemediationNote(note: string): string | null {
  const trimmed = note.trim();
  if (trimmed.length === 0) return "A remediation note is required.";
  if (note.length > MAX_REMEDIATION_NOTE_LENGTH) {
    return `The note must be at most ${MAX_REMEDIATION_NOTE_LENGTH} characters.`;
  }
  return null;
}

/**
 * `POST /api/v1/projects/{project_id}/risks/{risk_id}/acknowledge` response.
 * There is no `acknowledged_at` DB column: the time is the audit record's timestamp,
 * so it is null only for a repeat call when no audit record can be found.
 */
export interface AcknowledgeRiskResponse {
  risk_id: string;
  project_id: string;
  audit_reference?: string | null;
  status: string;
  acknowledged_by: string;
  acknowledged_by_name: string | null;
  acknowledged_at: string | null;
  already_acknowledged: boolean;
}

/** The facts shared by the HTTP response and the `risk.acknowledged` stream event. */
export interface RiskAcknowledgement {
  riskId: string;
  projectId: string;
  acknowledgedBy: string;
  acknowledgedByName: string | null;
  acknowledgedAt: string | null;
}

/** What the UI learns from a SUCCESSFUL acknowledge response (never from a guess). */
export interface AcknowledgeOutcome {
  riskId: string;
  /** Real audit record reference from the backend, e.g. "TX-1A2B3C4D"; null for a repeat call. */
  auditReference: string | null;
  alreadyAcknowledged: boolean;
}

export function toAcknowledgeOutcome(
  response: AcknowledgeRiskResponse,
): AcknowledgeOutcome {
  const reference = response.audit_reference?.trim();
  return {
    riskId: response.risk_id,
    auditReference: reference ? reference : null,
    alreadyAcknowledged: response.already_acknowledged === true,
  };
}

/** Seconds the success banner stays on screen. */
export const ACK_BANNER_SECONDS = 5;

/** Remaining seconds shown in "AUTO-DISMISS IN 4S", given the elapsed milliseconds. */
export function bannerSecondsLeft(elapsedMs: number): number {
  return Math.max(
    0,
    ACK_BANNER_SECONDS - Math.floor(Math.max(0, elapsedMs) / 1000),
  );
}

export function toRiskAcknowledgement(
  response: AcknowledgeRiskResponse,
): RiskAcknowledgement {
  return {
    riskId: response.risk_id,
    projectId: response.project_id,
    acknowledgedBy: response.acknowledged_by,
    acknowledgedByName: response.acknowledged_by_name ?? null,
    acknowledgedAt: response.acknowledged_at,
  };
}

/**
 * Parses a live `risk.acknowledged` event. Returns null for every other event
 * type or a malformed payload.
 */
export function parseRiskAcknowledgedEvent(
  event: RiskStreamEventLike,
): RiskAcknowledgement | null {
  if (event.event_type !== RISK_ACKNOWLEDGED_EVENT_TYPE) return null;

  const data = event.data;
  if (!data || typeof data !== "object") return null;

  const riskId = data.risk_id;
  const projectId = event.project_id ?? data.project_id;
  const acknowledgedBy = data.acknowledged_by;
  const acknowledgedAt = data.acknowledged_at;

  if (typeof riskId !== "string" || riskId.length === 0) return null;
  if (typeof projectId !== "string" || projectId.length === 0) return null;
  if (typeof acknowledgedBy !== "string" || acknowledgedBy.length === 0)
    return null;
  if (
    typeof acknowledgedAt !== "string" ||
    Number.isNaN(Date.parse(acknowledgedAt))
  ) {
    return null;
  }

  return {
    riskId,
    projectId,
    acknowledgedBy,
    acknowledgedByName:
      typeof data.acknowledged_by_name === "string" &&
      data.acknowledged_by_name.trim().length > 0
        ? data.acknowledged_by_name
        : null,
    acknowledgedAt,
  };
}

function isAlreadyApplied(
  risk: DashboardRisk,
  ack: RiskAcknowledgement,
): boolean {
  return (
    risk.status.toUpperCase() === "ACKNOWLEDGED" &&
    risk.acknowledged_by === ack.acknowledgedBy &&
    (ack.acknowledgedAt === null ||
      risk.acknowledged_at === ack.acknowledgedAt) &&
    (risk.acknowledged_by_name ?? null) === ack.acknowledgedByName
  );
}

/**
 * Pure, idempotent patch of a dashboard snapshot. Applying the same
 * acknowledgement twice (HTTP response + stream event) returns the SAME object
 * the second time, so no extra render is triggered. Only OPEN/ACKNOWLEDGED risks
 * are touched: a risk in any other state is never moved to ACKNOWLEDGED.
 */
export function applyRiskAcknowledgement(
  state: DashboardStateResponse,
  ack: RiskAcknowledgement,
): DashboardStateResponse {
  let changed = false;
  const activeRisks = state.active_risks.map((risk) => {
    if (risk.id !== ack.riskId) return risk;
    const status = risk.status.toUpperCase();
    if (status !== "OPEN" && status !== "ACKNOWLEDGED") return risk;
    if (isAlreadyApplied(risk, ack)) return risk;
    changed = true;
    return {
      ...risk,
      status: "ACKNOWLEDGED",
      acknowledged_by: ack.acknowledgedBy,
      acknowledged_by_name: ack.acknowledgedByName,
      // Keep a known time when a repeat response carries none.
      acknowledged_at: ack.acknowledgedAt ?? risk.acknowledged_at ?? null,
    };
  });

  return changed ? { ...state, active_risks: activeRisks } : state;
}

function httpStatusOf(error: unknown): number | null {
  if (error instanceof Error && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  return null;
}

/** True when the HTTP error means the local state is stale and should be refetched. */
export function isStaleStateError(error: unknown): boolean {
  const status = httpStatusOf(error);
  return status === 404 || status === 409;
}

export function getAcknowledgeErrorMessage(error: unknown): string {
  const status = httpStatusOf(error);
  if (status === 401) return "Your session has expired. Please log in again.";
  if (status === 403)
    return "You don't have permission to acknowledge this risk.";
  if (status === 404) {
    // FastAPI answers "Not Found" when the route itself does not exist.
    if (
      error instanceof Error &&
      error.message.trim().toLowerCase() === "not found"
    ) {
      return "Acknowledge endpoint not found on the server. Update and restart the backend.";
    }
    return "This risk no longer exists. The list has been refreshed.";
  }
  if (status === 409) {
    return "This risk was resolved and can no longer be acknowledged.";
  }
  if (status !== null && status >= 500) {
    return "The server could not acknowledge this risk. Please try again.";
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return "The risk could not be acknowledged. Please try again.";
}
