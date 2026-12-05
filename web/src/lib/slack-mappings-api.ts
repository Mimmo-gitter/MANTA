import { apiRequest } from "@/lib/api-client";
import type {
  GithubSlackMappingItem,
  GithubSlackMappingPayload,
  ProjectSlackChannelResponse,
  SlackChannelsListResponse,
  SlackTestAlertResponse,
  SlackUsersListResponse,
} from "@/types/slack-mappings";

export const GITHUB_LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;
export const SLACK_USER_ID_PATTERN = /^[UW][A-Z0-9]{8,63}$/;
export const SLACK_CHANNEL_ID_PATTERN = /^[CG][A-Z0-9]{8,63}$/;

export function normalizeGithubLogin(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

export function normalizeSlackId(raw: string): string {
  return raw.trim().toUpperCase();
}

export function validateGithubLogin(raw: string): string | null {
  const cleaned = normalizeGithubLogin(raw);
  if (!cleaned) {
    return "GitHub username is required.";
  }
  if (!GITHUB_LOGIN_PATTERN.test(cleaned)) {
    return "Enter a valid GitHub handle (letters, digits, hyphens, up to 39 chars).";
  }
  return null;
}

export function validateSlackUserId(raw: string): string | null {
  const cleaned = normalizeSlackId(raw);
  if (!cleaned) {
    return "Slack member selection or User ID is required.";
  }
  if (!SLACK_USER_ID_PATTERN.test(cleaned)) {
    return "Slack User ID must start with U or W followed by 8+ alphanumeric characters.";
  }
  return null;
}

export function validateSlackChannelId(raw: string): string | null {
  const cleaned = normalizeSlackId(raw);
  if (!cleaned) {
    return "Slack Channel ID is required.";
  }
  if (!SLACK_CHANNEL_ID_PATTERN.test(cleaned)) {
    return "Slack Channel ID must start with C or G followed by 8+ alphanumeric characters.";
  }
  return null;
}

export function findGithubLoginConflict(
  mappings: readonly GithubSlackMappingItem[],
  githubLogin: string,
  excludeMappingId?: string,
): GithubSlackMappingItem | undefined {
  const normalized = normalizeGithubLogin(githubLogin);
  if (!normalized) return undefined;
  return mappings.find(
    (item) =>
      item.id !== excludeMappingId &&
      normalizeGithubLogin(item.github_login) === normalized,
  );
}

export function findSlackUserConflict(
  mappings: readonly GithubSlackMappingItem[],
  slackUserId: string,
  excludeMappingId?: string,
): GithubSlackMappingItem | undefined {
  const normalized = normalizeSlackId(slackUserId);
  if (!normalized) return undefined;
  return mappings.find(
    (item) =>
      item.id !== excludeMappingId &&
      normalizeSlackId(item.slack_user_id) === normalized,
  );
}

export function formatSlackUserInitials(displayNameOrHandle: string): string {
  const cleaned = displayNameOrHandle.trim().replace(/^@+/, "");
  if (!cleaned) return "SL";
  const parts = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function getSlackMappings(): Promise<GithubSlackMappingItem[]> {
  return apiRequest<GithubSlackMappingItem[]>("/api/v1/slack/mappings");
}

export function createSlackMapping(
  payload: GithubSlackMappingPayload,
): Promise<GithubSlackMappingItem> {
  return apiRequest<GithubSlackMappingItem>("/api/v1/slack/mappings", {
    method: "POST",
    body: JSON.stringify({
      github_login: normalizeGithubLogin(payload.github_login),
      slack_user_id: normalizeSlackId(payload.slack_user_id),
    }),
  });
}

export function updateSlackMapping(
  mappingId: string,
  payload: GithubSlackMappingPayload,
): Promise<GithubSlackMappingItem> {
  return apiRequest<GithubSlackMappingItem>(
    `/api/v1/slack/mappings/${encodeURIComponent(mappingId)}`,
    {
      method: "PUT",
      body: JSON.stringify({
        github_login: normalizeGithubLogin(payload.github_login),
        slack_user_id: normalizeSlackId(payload.slack_user_id),
      }),
    },
  );
}

export function deleteSlackMapping(mappingId: string): Promise<void> {
  return apiRequest<void>(
    `/api/v1/slack/mappings/${encodeURIComponent(mappingId)}`,
    {
      method: "DELETE",
    },
  );
}

export function getProjectSlackChannel(
  projectId: string,
): Promise<ProjectSlackChannelResponse> {
  return apiRequest<ProjectSlackChannelResponse>(
    `/api/v1/slack/projects/${encodeURIComponent(projectId)}/channel`,
  );
}

export function setProjectSlackChannel(
  projectId: string,
  slackChannelId: string | null,
): Promise<ProjectSlackChannelResponse> {
  return apiRequest<ProjectSlackChannelResponse>(
    `/api/v1/slack/projects/${encodeURIComponent(projectId)}/channel`,
    {
      method: "PUT",
      body: JSON.stringify({
        slack_channel_id: slackChannelId ? normalizeSlackId(slackChannelId) : null,
      }),
    },
  );
}

export function getSlackChannels(): Promise<SlackChannelsListResponse> {
  return apiRequest<SlackChannelsListResponse>("/api/v1/slack/channels");
}

export function getSlackUsers(): Promise<SlackUsersListResponse> {
  return apiRequest<SlackUsersListResponse>("/api/v1/slack/users");
}

export function sendProjectSlackTestAlert(
  projectId: string,
  slackChannelId?: string | null,
): Promise<SlackTestAlertResponse> {
  return apiRequest<SlackTestAlertResponse>(
    `/api/v1/slack/projects/${encodeURIComponent(projectId)}/test-alert`,
    {
      method: "POST",
      body: JSON.stringify(
        slackChannelId ? { slack_channel_id: normalizeSlackId(slackChannelId) } : {},
      ),
    },
  );
}
