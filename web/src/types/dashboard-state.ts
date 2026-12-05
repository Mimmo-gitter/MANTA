export interface DashboardRisk {
  id: string;
  type: string;
  severity: string;
  status: string;
  subject_type: string;
  subject_id: string;
  created_at: string;
  /** Acknowledger (risks.acknowledged_by) and the audit-log time of the acknowledgement. */
  acknowledged_by?: string | null;
  acknowledged_by_name?: string | null;
  acknowledged_at?: string | null;
}

export interface DashboardStateResponse {
  project_id: string;
  generated_at: string;
  dora: {
    project_id: string;
    window: "14d" | "30d";
    authoritative_deployment_signal: string;
    aggregates: {
      lead_time_hours: number | null;
      deployment_frequency_per_day: number | null;
      change_failure_rate_pct: number | null;
      mttr_hours: number | null;
    };
    notes: string[];
    trend: Array<{
      date: string;
      lead_time_hours: number | null;
      deployment_frequency_per_day: number | null;
      change_failure_rate_pct: number | null;
      mttr_hours: number | null;
    }>;
  };
  active_risks: DashboardRisk[];
  last_seq: string;
}
