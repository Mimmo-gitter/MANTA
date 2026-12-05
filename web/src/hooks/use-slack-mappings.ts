"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getIntegrations } from "@/lib/integrations-api";
import {
  createSlackMapping,
  deleteSlackMapping,
  getProjectSlackChannel,
  getSlackChannels,
  getSlackMappings,
  getSlackUsers,
  sendProjectSlackTestAlert,
  setProjectSlackChannel,
  updateSlackMapping,
} from "@/lib/slack-mappings-api";
import type { Integration } from "@/types/integration";
import type {
  GithubSlackMappingItem,
  GithubSlackMappingPayload,
  ProjectSlackChannelResponse,
  SlackChannelsListResponse,
  SlackTestAlertResponse,
  SlackUsersListResponse,
} from "@/types/slack-mappings";

export const slackMappingsQueryKeys = {
  all: ["slack-mappings"] as const,
  mappings: () => ["slack-mappings", "list"] as const,
  projectChannel: (projectId: string) =>
    ["slack-mappings", "project-channel", projectId] as const,
  channels: () => ["slack-mappings", "channels"] as const,
  users: () => ["slack-mappings", "users"] as const,
  integrations: () => ["integrations", "list"] as const,
};

export function useSlackIntegrationStatusQuery(enabled: boolean) {
  return useQuery<Integration[]>({
    queryKey: slackMappingsQueryKeys.integrations(),
    queryFn: getIntegrations,
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

export function useProjectSlackChannelQuery(projectId: string, enabled: boolean) {
  return useQuery<ProjectSlackChannelResponse>({
    queryKey: slackMappingsQueryKeys.projectChannel(projectId),
    queryFn: () => getProjectSlackChannel(projectId),
    enabled: enabled && Boolean(projectId),
    staleTime: 15_000,
    retry: false,
  });
}

export function useSlackMappingsQuery(enabled: boolean) {
  return useQuery<GithubSlackMappingItem[]>({
    queryKey: slackMappingsQueryKeys.mappings(),
    queryFn: getSlackMappings,
    enabled,
    staleTime: 15_000,
    retry: false,
  });
}

export function useSlackChannelsQuery(enabled: boolean) {
  return useQuery<SlackChannelsListResponse>({
    queryKey: slackMappingsQueryKeys.channels(),
    queryFn: getSlackChannels,
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export function useSlackUsersQuery(enabled: boolean) {
  return useQuery<SlackUsersListResponse>({
    queryKey: slackMappingsQueryKeys.users(),
    queryFn: getSlackUsers,
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

export function useSetProjectSlackChannelMutation(projectId: string) {
  const queryClient = useQueryClient();

  return useMutation<ProjectSlackChannelResponse, Error, string | null>({
    mutationFn: (slackChannelId) =>
      setProjectSlackChannel(projectId, slackChannelId),
    onSuccess: (updated) => {
      queryClient.setQueryData(
        slackMappingsQueryKeys.projectChannel(projectId),
        updated,
      );
      void queryClient.invalidateQueries({
        queryKey: ["projects"],
      });
    },
  });
}

export function useCreateSlackMappingMutation() {
  const queryClient = useQueryClient();

  return useMutation<GithubSlackMappingItem, Error, GithubSlackMappingPayload>({
    mutationFn: (payload) => createSlackMapping(payload),
    onSuccess: (created) => {
      queryClient.setQueryData<GithubSlackMappingItem[]>(
        slackMappingsQueryKeys.mappings(),
        (prev) => {
          const filtered = (prev ?? []).filter((item) => item.id !== created.id);
          return [...filtered, created].sort((a, b) =>
            a.github_login.localeCompare(b.github_login),
          );
        },
      );
      void queryClient.invalidateQueries({
        queryKey: slackMappingsQueryKeys.mappings(),
      });
    },
  });
}

export function useUpdateSlackMappingMutation() {
  const queryClient = useQueryClient();

  return useMutation<
    GithubSlackMappingItem,
    Error,
    { mappingId: string; payload: GithubSlackMappingPayload }
  >({
    mutationFn: ({ mappingId, payload }) =>
      updateSlackMapping(mappingId, payload),
    onSuccess: (updated) => {
      queryClient.setQueryData<GithubSlackMappingItem[]>(
        slackMappingsQueryKeys.mappings(),
        (prev) =>
          (prev ?? [])
            .map((item) => (item.id === updated.id ? updated : item))
            .sort((a, b) => a.github_login.localeCompare(b.github_login)),
      );
      void queryClient.invalidateQueries({
        queryKey: slackMappingsQueryKeys.mappings(),
      });
    },
  });
}

export function useDeleteSlackMappingMutation() {
  const queryClient = useQueryClient();

  return useMutation<void, Error, string>({
    mutationFn: (mappingId) => deleteSlackMapping(mappingId),
    onSuccess: (_data, mappingId) => {
      queryClient.setQueryData<GithubSlackMappingItem[]>(
        slackMappingsQueryKeys.mappings(),
        (prev) => (prev ?? []).filter((item) => item.id !== mappingId),
      );
      void queryClient.invalidateQueries({
        queryKey: slackMappingsQueryKeys.mappings(),
      });
    },
  });
}

export function useSendSlackTestAlertMutation(projectId: string) {
  return useMutation<SlackTestAlertResponse, Error, string | null | undefined>({
    mutationFn: (slackChannelId) =>
      sendProjectSlackTestAlert(projectId, slackChannelId),
  });
}
