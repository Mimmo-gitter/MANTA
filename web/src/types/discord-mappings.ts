export interface GithubDiscordMappingItem {
  id: string;
  github_login: string;
  discord_user_id: string;
  created_at: string;
  updated_at: string;
}

export interface GithubDiscordMappingPayload {
  github_login: string;
  discord_user_id: string;
}

export interface ProjectDiscordChannelResponse {
  project_id: string;
  discord_channel_id: string | null;
}

export interface DiscordChannelItem {
  id: string;
  name: string;
  type: number;
  parent_id: string | null;
  position: number | null;
}

export interface DiscordChannelsListResponse {
  connected: boolean;
  channels: DiscordChannelItem[];
  permission_warning?: string | null;
}

export interface DiscordMemberItem {
  id: string;
  username: string;
  global_name: string | null;
  nick: string | null;
  display_name: string;
}

export interface DiscordMembersListResponse {
  connected: boolean;
  members: DiscordMemberItem[];
  permission_warning?: string | null;
}

export interface DiscordTestAlertResponse {
  ok: boolean;
  project_id: string;
  discord_channel_id: string;
  message_id: string;
  latency_ms: number;
}
