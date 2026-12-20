import { apiRequest } from "@/lib/api-client";

import type { FlowMetricsResponse, ProjectSprint } from "@/types/sprint-wip";

interface FetchSprintWipParams {
  projectId: string;
  sprintId: string | null;
}

export async function fetchSprintWipFromApi({
  projectId,
  sprintId,
}: FetchSprintWipParams): Promise<FlowMetricsResponse> {
  const params = new URLSearchParams();

  if (sprintId) {
    params.set("sprint_id", sprintId);
  }

  const query = params.toString();

  const path =
    `/api/v1/projects/${encodeURIComponent(projectId)}/flow-metrics` +
    (query ? `?${query}` : "");

  return apiRequest<FlowMetricsResponse>(path);
}

interface FetchProjectSprintsParams {
  projectId: string;
}

export async function fetchProjectSprintsFromApi({
  projectId,
}: FetchProjectSprintsParams): Promise<ProjectSprint[]> {
  return apiRequest<ProjectSprint[]>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/sprints`,
  );
}
