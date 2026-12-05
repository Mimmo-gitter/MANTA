export interface GithubSlackMappingItem {
  id: string;
  github_login: string;
  slack_user_id: string;
  created_at: string;
  updated_at: string;
}

export interface GithubSlackMappingPayload {
  github_login: string;
  slack_user_id: string;
}

export interface ProjectSlackChannelResponse {
  project_id: string;
  slack_channel_id: string | null;
}

export interface SlackChannelItem {
  id: string;
  name: string;
  is_private: boolean;
  is_member: boolean;
  num_members: number | null;
}

export interface SlackChannelsListResponse {
  connected: boolean;
  channels: SlackChannelItem[];
  scope_warning?: string | null;
}

export interface SlackUserItem {
  id: string;
  username: string;
  real_name: string;
  display_name: string;
  email: string | null;
}

export interface SlackUsersListResponse {
  connected: boolean;
  users: SlackUserItem[];
  scope_warning?: string | null;
}

export interface SlackTestAlertResponse {
  ok: boolean;
  project_id: string;
  slack_channel_id: string;
  message_ts: string;
  latency_ms: number;
}
