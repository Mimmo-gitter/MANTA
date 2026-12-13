import { apiRequest } from "@/lib/api-client";
import {
  normalizeGithubLogin,
  validateGithubLogin,
} from "@/lib/slack-mappings-api";
import type {
  DiscordChannelsListResponse,
  DiscordMembersListResponse,
  DiscordTestAlertResponse,
  GithubDiscordMappingItem,
  GithubDiscordMappingPayload,
  ProjectDiscordChannelResponse,
} from "@/types/discord-mappings";

export const DISCORD_SNOWFLAKE_PATTERN = /^\d{17,20}$/;
export const DISCORD_PUBLIC_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

export { normalizeGithubLogin, validateGithubLogin };

export function normalizeDiscordSnowflake(raw: string): string {
  return raw.trim();
}

export function validateDiscordUserId(raw: string): string | null {
  const cleaned = normalizeDiscordSnowflake(raw);
  if (!cleaned) {
    return "Discord member selection or Snowflake User ID is required.";
  }
  if (!DISCORD_SNOWFLAKE_PATTERN.test(cleaned)) {
    return "Discord User ID must be a 17-20 digit Snowflake ID.";
  }
  return null;
}

export function validateDiscordChannelId(raw: string): string | null {
  const cleaned = normalizeDiscordSnowflake(raw);
  if (!cleaned) {
    return "Discord Channel ID is required.";
  }
  if (!DISCORD_SNOWFLAKE_PATTERN.test(cleaned)) {
    return "Discord Channel ID must be a 17-20 digit Snowflake ID.";
  }
  return null;
}

export function validateDiscordGuildId(raw: string): string | null {
  const cleaned = normalizeDiscordSnowflake(raw);
  if (!cleaned) {
    return "Discord Guild (Server) ID is required.";
  }
  if (!DISCORD_SNOWFLAKE_PATTERN.test(cleaned)) {
    return "Discord Guild ID must be a 17-20 digit Snowflake ID.";
  }
  return null;
}

export function validateDiscordPublicKey(raw: string): string | null {
  const cleaned = raw.trim();
  if (!cleaned) {
    return null;
  }
  if (!DISCORD_PUBLIC_KEY_PATTERN.test(cleaned)) {
    return "Discord Application Public Key must be a 64-character hex Ed25519 key.";
  }
  return null;
}

export function findDiscordGithubLoginConflict(
  mappings: readonly GithubDiscordMappingItem[],
  githubLogin: string,
  excludeMappingId?: string,
): GithubDiscordMappingItem | undefined {
  const normalized = normalizeGithubLogin(githubLogin);
  if (!normalized) return undefined;
  return mappings.find(
    (item) =>
      item.id !== excludeMappingId &&
      normalizeGithubLogin(item.github_login) === normalized,
  );
}

export function findDiscordUserConflict(
  mappings: readonly GithubDiscordMappingItem[],
  discordUserId: string,
  excludeMappingId?: string,
): GithubDiscordMappingItem | undefined {
  const normalized = normalizeDiscordSnowflake(discordUserId);
  if (!normalized) return undefined;
  return mappings.find(
    (item) =>
      item.id !== excludeMappingId &&
      normalizeDiscordSnowflake(item.discord_user_id) === normalized,
  );
}

export function formatDiscordMemberInitials(displayNameOrHandle: string): string {
  const cleaned = displayNameOrHandle.trim().replace(/^@+/, "");
  if (!cleaned) return "DC";
  const parts = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function getDiscordMappings(): Promise<GithubDiscordMappingItem[]> {
  return apiRequest<GithubDiscordMappingItem[]>("/api/v1/discord/mappings");
}

export function createDiscordMapping(
  payload: GithubDiscordMappingPayload,
): Promise<GithubDiscordMappingItem> {
  return apiRequest<GithubDiscordMappingItem>("/api/v1/discord/mappings", {
    method: "POST",
    body: JSON.stringify({
      github_login: normalizeGithubLogin(payload.github_login),
      discord_user_id: normalizeDiscordSnowflake(payload.discord_user_id),
    }),
  });
}

export function updateDiscordMapping(
  mappingId: string,
  payload: GithubDiscordMappingPayload,
): Promise<GithubDiscordMappingItem> {
  return apiRequest<GithubDiscordMappingItem>(
    `/api/v1/discord/mappings/${encodeURIComponent(mappingId)}`,
    {
      method: "PUT",
      body: JSON.stringify({
        github_login: normalizeGithubLogin(payload.github_login),
        discord_user_id: normalizeDiscordSnowflake(payload.discord_user_id),
      }),
    },
  );
}

export function deleteDiscordMapping(mappingId: string): Promise<void> {
  return apiRequest<void>(
    `/api/v1/discord/mappings/${encodeURIComponent(mappingId)}`,
    {
      method: "DELETE",
    },
  );
}

export function getProjectDiscordChannel(
  projectId: string,
): Promise<ProjectDiscordChannelResponse> {
  return apiRequest<ProjectDiscordChannelResponse>(
    `/api/v1/discord/projects/${encodeURIComponent(projectId)}/channel`,
  );
}

export function setProjectDiscordChannel(
  projectId: string,
  discordChannelId: string | null,
): Promise<ProjectDiscordChannelResponse> {
  return apiRequest<ProjectDiscordChannelResponse>(
    `/api/v1/discord/projects/${encodeURIComponent(projectId)}/channel`,
    {
      method: "PUT",
      body: JSON.stringify({
        discord_channel_id: discordChannelId
          ? normalizeDiscordSnowflake(discordChannelId)
          : null,
      }),
    },
  );
}

export function getDiscordChannels(): Promise<DiscordChannelsListResponse> {
  return apiRequest<DiscordChannelsListResponse>("/api/v1/discord/channels");
}

export function getDiscordMembers(): Promise<DiscordMembersListResponse> {
  return apiRequest<DiscordMembersListResponse>("/api/v1/discord/members");
}

export function sendProjectDiscordTestAlert(
  projectId: string,
  discordChannelId?: string | null,
): Promise<DiscordTestAlertResponse> {
  return apiRequest<DiscordTestAlertResponse>(
    `/api/v1/discord/projects/${encodeURIComponent(projectId)}/test-alert`,
    {
      method: "POST",
      body: JSON.stringify(
        discordChannelId
          ? { discord_channel_id: normalizeDiscordSnowflake(discordChannelId) }
          : {},
      ),
    },
  );
}
