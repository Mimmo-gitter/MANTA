import { apiRequest } from "@/lib/api-client";
import type { DashboardStateResponse } from "@/types/dashboard-state";

export async function fetchDashboardState(
  projectId: string,
): Promise<DashboardStateResponse> {
  if (!projectId.trim()) {
    throw new Error("Project ID is required to load dashboard state.");
  }

  return apiRequest<DashboardStateResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dashboard-state`,
  );
}
