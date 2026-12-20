import { apiRequest } from "@/lib/api-client";

import type {
  Integration,
  DiscordConnectRequest,
  GitHubConnectRequest,
  JiraConnectRequest,
  SlackConnectRequest,
} from "@/types/integration";

const INTEGRATIONS_ENDPOINT = "/api/v1/integrations";


export function getIntegrations(): Promise<Integration[]> {
  return apiRequest<Integration[]>(INTEGRATIONS_ENDPOINT);
}

export function connectGitHub(
  data: GitHubConnectRequest,
  options?: { signal?: AbortSignal },
): Promise<Integration> {
  return apiRequest<Integration>(`${INTEGRATIONS_ENDPOINT}/github/connect`, {
    method: "POST",
    body: JSON.stringify(data),
    signal: options?.signal,
  });
}

export function connectJira(
  data: JiraConnectRequest,
  options?: { signal?: AbortSignal },
): Promise<Integration> {
  return apiRequest<Integration>(`${INTEGRATIONS_ENDPOINT}/jira/connect`, {
    method: "POST",
    body: JSON.stringify(data),
    signal: options?.signal,
  });
}

export interface JiraProjectOption {
  id: string;
  key: string;
  name: string;
}

export interface JiraProjectMapping {
  id: string;
  integration_id: string;
  integration_active: boolean;
  jira_project_key: string;
  project_id: string;
  project_name: string;
  project_slug: string;
  created_at: string;
}

export function getJiraProjects(integrationId: string): Promise<JiraProjectOption[]> {
  return apiRequest<JiraProjectOption[]>(
    `${INTEGRATIONS_ENDPOINT}/jira/projects?integration_id=${encodeURIComponent(integrationId)}`,
  );
}

export function getJiraProjectMappings(): Promise<JiraProjectMapping[]> {
  return apiRequest<JiraProjectMapping[]>(`${INTEGRATIONS_ENDPOINT}/jira/mappings`);
}

export function createJiraProjectMapping(payload: {
  integration_id: string;
  project_id: string;
  jira_project_key: string;
}): Promise<JiraProjectMapping> {
  return apiRequest<JiraProjectMapping>(`${INTEGRATIONS_ENDPOINT}/jira/mappings`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function deleteJiraProjectMapping(mappingId: string): Promise<void> {
  return apiRequest<void>(
    `${INTEGRATIONS_ENDPOINT}/jira/mappings/${encodeURIComponent(mappingId)}`,
    { method: "DELETE" },
  );
}

export function connectSlack(
  data: SlackConnectRequest,
  options?: { signal?: AbortSignal },
): Promise<Integration> {
  return apiRequest<Integration>(`${INTEGRATIONS_ENDPOINT}/slack/connect`, {
    method: "POST",
    body: JSON.stringify(data),
    signal: options?.signal,
  });
}

export function connectDiscord(
  data: DiscordConnectRequest,
  options?: { signal?: AbortSignal },
): Promise<Integration> {
  return apiRequest<Integration>(`${INTEGRATIONS_ENDPOINT}/discord/connect`, {
    method: "POST",
    body: JSON.stringify(data),
    signal: options?.signal,
  });
}

export function reconnectIntegration(id: string): Promise<Integration> {
  return apiRequest<Integration>(
    `${INTEGRATIONS_ENDPOINT}/${encodeURIComponent(id)}/reconnect`,
    {
      method: "POST",
    },
  );
}

export function deleteIntegration(id: string): Promise<void> {
  return apiRequest<void>(
    `${INTEGRATIONS_ENDPOINT}/${encodeURIComponent(id)}`,
    {
      method: "DELETE",
    },
  );
}
