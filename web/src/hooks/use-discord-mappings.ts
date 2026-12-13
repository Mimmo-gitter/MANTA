"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getIntegrations } from "@/lib/integrations-api";
import {
  createDiscordMapping,
  deleteDiscordMapping,
  getDiscordChannels,
  getDiscordMappings,
  getDiscordMembers,
  getProjectDiscordChannel,
  sendProjectDiscordTestAlert,
  setProjectDiscordChannel,
  updateDiscordMapping,
} from "@/lib/discord-mappings-api";
import type {
  DiscordChannelsListResponse,
  DiscordMembersListResponse,
  DiscordTestAlertResponse,
  GithubDiscordMappingItem,
  GithubDiscordMappingPayload,
  ProjectDiscordChannelResponse,
} from "@/types/discord-mappings";
import type { Integration } from "@/types/integration";

export const discordMappingsQueryKeys = {
  all: ["discord-mappings"] as const,
  mappings: () => ["discord-mappings", "list"] as const,
  projectChannel: (projectId: string) =>
    ["discord-mappings", "project-channel", projectId] as const,
  channels: () => ["discord-mappings", "channels"] as const,
  members: () => ["discord-mappings", "members"] as const,
  integrations: () => ["integrations", "list"] as const,
};

export function useDiscordIntegrationStatusQuery(enabled: boolean) {
  return useQuery<Integration[]>({
    queryKey: discordMappingsQueryKeys.integrations(),
    queryFn: getIntegrations,
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

export function useProjectDiscordChannelQuery(projectId: string, enabled: boolean) {
  return useQuery<ProjectDiscordChannelResponse>({
    queryKey: discordMappingsQueryKeys.projectChannel(projectId),
    queryFn: () => getProjectDiscordChannel(projectId),
    enabled: enabled && Boolean(projectId),
    staleTime: 15_000,
    retry: false,
  });
}

export function useDiscordMappingsQuery(enabled: boolean) {
  return useQuery<GithubDiscordMappingItem[]>({
    queryKey: discordMappingsQueryKeys.mappings(),
    queryFn: getDiscordMappings,
    enabled,
    staleTime: 15_000,
    retry: false,
  });
}

export function useDiscordChannelsQuery(enabled: boolean) {
  return useQuery<DiscordChannelsListResponse>({
    queryKey: discordMappingsQueryKeys.channels(),
    queryFn: getDiscordChannels,
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export function useDiscordMembersQuery(enabled: boolean) {
  return useQuery<DiscordMembersListResponse>({
    queryKey: discordMappingsQueryKeys.members(),
    queryFn: getDiscordMembers,
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export function useSetProjectDiscordChannelMutation(projectId: string) {
  const queryClient = useQueryClient();

  return useMutation<ProjectDiscordChannelResponse, Error, string | null>({
    mutationFn: (discordChannelId) =>
      setProjectDiscordChannel(projectId, discordChannelId),
    onSuccess: (updated) => {
      queryClient.setQueryData(
        discordMappingsQueryKeys.projectChannel(projectId),
        updated,
      );
      void queryClient.invalidateQueries({
        queryKey: ["projects"],
      });
    },
  });
}

export function useCreateDiscordMappingMutation() {
  const queryClient = useQueryClient();

  return useMutation<GithubDiscordMappingItem, Error, GithubDiscordMappingPayload>({
    mutationFn: (payload) => createDiscordMapping(payload),
    onSuccess: (created) => {
      queryClient.setQueryData<GithubDiscordMappingItem[]>(
        discordMappingsQueryKeys.mappings(),
        (prev) => {
          const filtered = (prev ?? []).filter((item) => item.id !== created.id);
          return [...filtered, created].sort((a, b) =>
            a.github_login.localeCompare(b.github_login),
          );
        },
      );
      void queryClient.invalidateQueries({
        queryKey: discordMappingsQueryKeys.mappings(),
      });
    },
  });
}

export function useUpdateDiscordMappingMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    GithubDiscordMappingItem,
    Error,
    { mappingId: string; payload: GithubDiscordMappingPayload }
  >({
    mutationFn: ({ mappingId, payload }) =>
      updateDiscordMapping(mappingId, payload),
    onSuccess: (updated) => {
      queryClient.setQueryData<GithubDiscordMappingItem[]>(
        discordMappingsQueryKeys.mappings(),
        (prev) =>
          (prev ?? [])
            .map((item) => (item.id === updated.id ? updated : item))
            .sort((a, b) => a.github_login.localeCompare(b.github_login)),
      );
      void queryClient.invalidateQueries({
        queryKey: discordMappingsQueryKeys.mappings(),
      });
    },
  });
}

export function useDeleteDiscordMappingMutation() {
  const queryClient = useQueryClient();

  return useMutation<void, Error, string>({
    mutationFn: (mappingId) => deleteDiscordMapping(mappingId),
    onSuccess: (_data, mappingId) => {
      queryClient.setQueryData<GithubDiscordMappingItem[]>(
        discordMappingsQueryKeys.mappings(),
        (prev) => (prev ?? []).filter((item) => item.id !== mappingId),
      );
      void queryClient.invalidateQueries({
        queryKey: discordMappingsQueryKeys.mappings(),
      });
    },
  });
}

export function useSendDiscordTestAlertMutation(projectId: string) {
  return useMutation<DiscordTestAlertResponse, Error, string | null | undefined>({
    mutationFn: (discordChannelId) =>
      sendProjectDiscordTestAlert(projectId, discordChannelId),
  });
}
