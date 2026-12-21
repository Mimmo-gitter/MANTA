import type { DashboardRisk } from "@/types/dashboard-state";

export type RiskSeverityLevel = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

export type SeverityFilter = "ALL" | "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

/** OPEN is shown to the user as "Unacknowledged". RESOLVED is never loaded. */
export type StatusFilter = "OPEN" | "ACKNOWLEDGED" | "ALL";

export interface RiskCounts {
  /** OPEN + ACKNOWLEDGED risks (everything the snapshot reports as active). */
  active: number;
  CRITICAL: number;
  HIGH: number;
  MEDIUM: number;
  LOW: number;
}

/**
 * A backend risk record enriched with the project it was loaded from.
 * `projectId` comes from the snapshot the risk was returned in (the backend
 * `DashboardRisk` payload does not repeat it). `projectName` is only set when
 * the project list contains the project.
 */
export interface RiskAlert extends DashboardRisk {
  projectId: string;
  projectName: string | null;
}

export interface RiskFilters {
  search: string;
  severity: SeverityFilter;
  /** "ALL" or a real project id from the project list. */
  projectId: string;
  status: StatusFilter;
}

export interface RiskSnapshotInput {
  projectId: string;
  projectName: string | null;
  risks: DashboardRisk[];
}

/** Structural subset of a WebSocket stream event (see use-dashboard-stream). */
export interface RiskStreamEventLike {
  seq: string;
  event_type: string;
  project_id: string | null;
  data: Record<string, unknown>;
}

/** Extra facts that only exist in the live `risk.detected` event payload. */
export type RiskEventDetail =
  | {
      kind: "stale_pr";
      prNumber: number | null;
      prTitle: string | null;
      idleHours: number | null;
      /** `repository_id` of the live payload: matches a linked repository id. */
      repositoryId: string | null;
      /** Stale threshold (hours) in force when the risk was detected. */
      thresholdHours: number | null;
      /** ISO time of the last recorded activity on the pull request. */
      lastActivityAt: string | null;
    }
  | {
      kind: "incident_spike";
      incidentCount: number | null;
      windowMinutes: number | null;
      /** Incident count that triggers a spike. */
      thresholdCount: number | null;
      /** ISO start of the counting window. */
      windowStart: string | null;
    };

export interface RiskDetectedEvent {
  /** Redis Stream id of the event (tenant-wide ordering). */
  seq: string;
  riskId: string;
  projectId: string;
  riskType: string;
  severity: string;
  subjectType: string;
  subjectId: string;
  detail: RiskEventDetail | null;
}

export interface RiskToastItem {
  /** Stream sequence id; unique per event. */
  key: string;
  riskId: string;
  projectId: string;
  riskType: string;
  severity: string;
  detail: RiskEventDetail | null;
}
