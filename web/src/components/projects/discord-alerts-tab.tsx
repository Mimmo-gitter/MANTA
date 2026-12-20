"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  AtSign,
  Check,
  Hash,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Send,
  X,
} from "lucide-react";
import { DiscordMark } from "@/components/integrations/discord-connect-dialog";
import { DiscordChannelPicker } from "@/components/projects/discord-channel-picker";
import { DiscordMappingModal } from "@/components/projects/discord-mapping-modal";
import { RemoveDiscordMappingModal } from "@/components/projects/remove-discord-mapping-modal";
import { usePermissions } from "@/hooks/use-permissions";
import {
  useCreateDiscordMappingMutation,
  useDeleteDiscordMappingMutation,
  useDiscordChannelsQuery,
  useDiscordIntegrationStatusQuery,
  useDiscordMappingsQuery,
  useDiscordMembersQuery,
  useProjectDiscordChannelQuery,
  useSendDiscordTestAlertMutation,
  useSetProjectDiscordChannelMutation,
  useUpdateDiscordMappingMutation,
} from "@/hooks/use-discord-mappings";
import { isApiHttpError } from "@/lib/api-client";
import { formatDiscordMemberInitials } from "@/lib/discord-mappings-api";
import { getPrimaryRoleLabel } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import type {
  DiscordChannelItem,
  DiscordMemberItem,
  GithubDiscordMappingItem,
  GithubDiscordMappingPayload,
} from "@/types/discord-mappings";
import type { ProjectItem } from "@/types/project";

interface DiscordToastState {
  id: number;
  kind: "success" | "error";
  title: string;
  description: string;
}

const AVATAR_TONES = [
  "border-[#5865F2]/40 bg-[#5865F2]/15 text-[#a5b4fc]",
  "border-[#00e599]/35 bg-[#00e599]/12 text-[#00e599]",
  "border-sky-400/35 bg-sky-400/12 text-sky-300",
  "border-amber-400/35 bg-amber-400/12 text-amber-300",
] as const;

function extractErrorMessage(error: unknown, fallback: string): string {
  if (isApiHttpError(error)) {
    return error.detail || error.message || fallback;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

function formatMappingTimestamp(isoValue: string): string {
  const parsed = new Date(isoValue);
  if (Number.isNaN(parsed.getTime())) {
    return "Synced";
  }
  return parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function DiscordAlertsToast({
  toast,
  onDismiss,
}: {
  toast: DiscordToastState | null;
  onDismiss: () => void;
}) {
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (!toast || paused) {
      return;
    }
    const timer = window.setTimeout(() => {
      onDismiss();
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [toast, paused, onDismiss]);

  if (!toast) {
    return null;
  }

  return (
    <div
      role="region"
      aria-label="Notifications"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setPaused(false);
        }
      }}
      data-testid="discord-alerts-toast"
      className="fixed right-3 top-[60px] z-[80] w-[min(390px,calc(100vw-24px))] sm:right-6"
    >
      <div
        role={toast.kind === "error" ? "alert" : "status"}
        className={cn(
          "flex items-start gap-3 rounded-[10px] border bg-[#0d1422]/95 px-4 py-3 shadow-[0_20px_48px_rgba(0,0,0,0.75)] backdrop-blur-md",
          toast.kind === "success"
            ? "border-[#00e599]/40"
            : "border-[#ef4444]/40",
        )}
      >
        <div
          className={cn(
            "mt-0.5 flex size-[22px] shrink-0 items-center justify-center rounded-full border",
            toast.kind === "success"
              ? "border-[#00e599]/45 bg-[#00e599]/12 text-[#00e599]"
              : "border-[#ef4444]/45 bg-[#ef4444]/12 text-[#f87171]",
          )}
        >
          {toast.kind === "success" ? (
            <Check className="size-[12px]" aria-hidden="true" />
          ) : (
            <AlertCircle className="size-[12px]" aria-hidden="true" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <p className="text-[0.78125rem] font-semibold text-[#f8fafc]">
            {toast.title}
          </p>
          <p className="mt-0.5 text-[0.71875rem] leading-[1.45] text-[#94a3b8]">
            {toast.description}
          </p>
        </div>

        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss notification"
          className="flex size-[22px] shrink-0 items-center justify-center rounded-[5px] text-[#64748b] transition-colors hover:bg-[#182032] hover:text-[#e2e8f0]"
        >
          <X className="size-[13px]" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export function DiscordAlertsTab({ project }: { project: ProjectItem }) {
  const { can, roles } = usePermissions();
  const isTenantAdmin = can("MANAGE_WEBHOOK_INTEGRATIONS");
  const canReadMappings =
    isTenantAdmin ||
    can("REASSIGN_PR_REVIEWER_MOBILE") ||
    can("VIEW_SPRINT_BURNDOWN_WIP");
  const primaryRoleLabel = getPrimaryRoleLabel(roles);

  const switchId = useId();
  const tableTitleId = useId();

  const integrationsQuery = useDiscordIntegrationStatusQuery(isTenantAdmin);
  const projectChannelQuery = useProjectDiscordChannelQuery(
    project.id,
    isTenantAdmin,
  );
  const mappingsQuery = useDiscordMappingsQuery(canReadMappings);
  const channelsQuery = useDiscordChannelsQuery(isTenantAdmin);
  const membersQuery = useDiscordMembersQuery(isTenantAdmin);

  const setChannelMutation = useSetProjectDiscordChannelMutation(project.id);
  const createMappingMutation = useCreateDiscordMappingMutation();
  const updateMappingMutation = useUpdateDiscordMappingMutation();
  const deleteMappingMutation = useDeleteDiscordMappingMutation();
  const testAlertMutation = useSendDiscordTestAlertMutation(project.id);

  const [searchQuery, setSearchQuery] = useState("");
  const [toast, setToast] = useState<DiscordToastState | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const [lastVerifiedAt, setLastVerifiedAt] = useState<string | null>(null);

  const [mappingModalState, setMappingModalState] = useState<{
    open: boolean;
    mode: "add" | "edit";
    target: GithubDiscordMappingItem | null;
    serverError: string | null;
  }>({
    open: false,
    mode: "add",
    target: null,
    serverError: null,
  });

  const [removeModalState, setRemoveModalState] = useState<{
    open: boolean;
    target: GithubDiscordMappingItem | null;
    serverError: string | null;
  }>({
    open: false,
    target: null,
    serverError: null,
  });

  const lastKnownChannelRef = useRef<string | null>(null);
  const configuredChannelId =
    projectChannelQuery.data?.discord_channel_id ?? null;

  useEffect(() => {
    if (configuredChannelId) {
      lastKnownChannelRef.current = configuredChannelId;
    }
  }, [configuredChannelId]);

  const showToast = useCallback(
    (kind: "success" | "error", title: string, description: string) => {
      setToast({
        id: Date.now(),
        kind,
        title,
        description,
      });
      setLiveAnnouncement(`${title}. ${description}`);
    },
    [],
  );

  const discordIntegration = useMemo(
    () =>
      (integrationsQuery.data ?? []).find(
        (item) => item.provider === "discord" && item.is_active,
      ) ?? null,
    [integrationsQuery.data],
  );

  const channels = useMemo<DiscordChannelItem[]>(
    () => channelsQuery.data?.channels ?? [],
    [channelsQuery.data?.channels],
  );

  const members = useMemo<DiscordMemberItem[]>(
    () => membersQuery.data?.members ?? [],
    [membersQuery.data?.members],
  );

  const membersById = useMemo(() => {
    const map = new Map<string, DiscordMemberItem>();
    for (const member of members) {
      map.set(member.id, member);
    }
    return map;
  }, [members]);

  const selectedChannel = useMemo(
    () => channels.find((channel) => channel.id === configuredChannelId) ?? null,
    [channels, configuredChannelId],
  );

  const mappings = useMemo<GithubDiscordMappingItem[]>(
    () => mappingsQuery.data ?? [],
    [mappingsQuery.data],
  );

  const filteredMappings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return mappings;
    }
    return mappings.filter((item) => {
      const profile = membersById.get(item.discord_user_id);
      return (
        item.github_login.toLowerCase().includes(q) ||
        item.discord_user_id.toLowerCase().includes(q) ||
        (profile?.display_name.toLowerCase().includes(q) ?? false) ||
        (profile?.username.toLowerCase().includes(q) ?? false) ||
        (profile?.global_name?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [mappings, searchQuery, membersById]);

  const isCheckingGuild =
    isTenantAdmin && integrationsQuery.isLoading && !integrationsQuery.isError;

  const isGuildConnected = Boolean(
    discordIntegration
      ? channelsQuery.data?.connected !== false
      : integrationsQuery.isError && channelsQuery.data?.connected === true,
  );

  const handleSelectChannel = async (channelId: string) => {
    try {
      const updated = await setChannelMutation.mutateAsync(channelId);
      lastKnownChannelRef.current = updated.discord_channel_id;
      const channelObj = channels.find(
        (item) => item.id === updated.discord_channel_id,
      );
      showToast(
        "success",
        "Discord alert channel updated",
        channelObj
          ? `Alerts for ${project.name} now route to #${channelObj.name} (${channelObj.id}).`
          : `Alerts for ${project.name} now route to ${updated.discord_channel_id ?? channelId}.`,
      );
    } catch (error) {
      showToast(
        "error",
        "Failed to update Discord channel",
        extractErrorMessage(error, "Unable to update project Discord channel."),
      );
    }
  };

  const handleToggleEnabled = async (nextChecked: boolean) => {
    if (!nextChecked) {
      try {
        await setChannelMutation.mutateAsync(null);
        showToast(
          "success",
          "Discord alerts paused",
          `Project Discord alert delivery for ${project.name} has been paused.`,
        );
      } catch (error) {
        showToast(
          "error",
          "Failed to pause Discord alerts",
          extractErrorMessage(error, "Unable to pause project Discord alerts."),
        );
      }
      return;
    }

    const restoreCandidate =
      lastKnownChannelRef.current || channels[0]?.id || null;
    if (!restoreCandidate) {
      showToast(
        "error",
        "Select a Discord channel first",
        "Choose a channel from the selector below to enable Discord alerts.",
      );
      return;
    }

    await handleSelectChannel(restoreCandidate);
  };

  const handleRefreshDirectory = async () => {
    const results = await Promise.all([
      channelsQuery.refetch(),
      membersQuery.refetch(),
      projectChannelQuery.refetch(),
    ]);
    const hasError = results.some((result) => result.isError);
    if (hasError) {
      showToast(
        "error",
        "Unable to refresh Discord directory",
        "Discord API returned an error while refreshing Guild channels or members.",
      );
      return;
    }
    showToast(
      "success",
      "Discord directory refreshed",
      `Synced ${results[0].data?.channels.length ?? 0} channels and ${results[1].data?.members.length ?? 0} members.`,
    );
  };

  const handleSendTestAlert = async () => {
    if (!configuredChannelId) {
      return;
    }
    try {
      const response = await testAlertMutation.mutateAsync(configuredChannelId);
      setLastVerifiedAt(`Verified (${response.latency_ms}ms)`);
      showToast(
        "success",
        selectedChannel
          ? `Test alert sent to #${selectedChannel.name}`
          : `Test alert sent to ${response.discord_channel_id}`,
        `M.A.N.T.A. delivered a test embed (msg ${response.message_id}, ${response.latency_ms}ms).`,
      );
    } catch (error) {
      showToast(
        "error",
        "Discord test alert failed",
        extractErrorMessage(
          error,
          "M.A.N.T.A. could not deliver a test alert to the selected Discord channel.",
        ),
      );
    }
  };

  const handleMappingSubmit = async (payload: GithubDiscordMappingPayload) => {
    try {
      if (mappingModalState.mode === "add") {
        const created = await createMappingMutation.mutateAsync(payload);
        setMappingModalState({
          open: false,
          mode: "add",
          target: null,
          serverError: null,
        });
        showToast(
          "success",
          "GitHub-to-Discord mapping added",
          `@${created.github_login} now mentions Discord user ${created.discord_user_id} in alerts.`,
        );
      } else if (mappingModalState.target) {
        const updated = await updateMappingMutation.mutateAsync({
          mappingId: mappingModalState.target.id,
          payload,
        });
        setMappingModalState({
          open: false,
          mode: "edit",
          target: null,
          serverError: null,
        });
        showToast(
          "success",
          "GitHub-to-Discord mapping updated",
          `@${updated.github_login} is now mapped to Discord user ${updated.discord_user_id}.`,
        );
      }
    } catch (error) {
      setMappingModalState((prev) => ({
        ...prev,
        serverError: extractErrorMessage(
          error,
          "Failed to save GitHub-to-Discord mapping.",
        ),
      }));
    }
  };

  const handleConfirmRemove = async () => {
    const target = removeModalState.target;
    if (!target) {
      return;
    }
    try {
      await deleteMappingMutation.mutateAsync(target.id);
      setRemoveModalState({
        open: false,
        target: null,
        serverError: null,
      });
      showToast(
        "success",
        "Mapping removed",
        `@${target.github_login} will fall back to plain GitHub handles in future Discord alerts.`,
      );
    } catch (error) {
      setRemoveModalState((prev) => ({
        ...prev,
        serverError: extractErrorMessage(
          error,
          "Failed to remove GitHub-to-Discord mapping.",
        ),
      }));
    }
  };

  // Non-admin read-only / restricted view honoring backend split RBAC
  if (!isTenantAdmin) {
    return (
      <div className="space-y-4" data-testid="discord-alerts-readonly">
        <div
          role="status"
          className="flex flex-wrap items-center gap-2.5 rounded-[10px] border border-amber-500/35 bg-amber-500/[0.08] px-4 py-3 text-[0.75rem]"
        >
          <span className="inline-flex items-center rounded-[5px] border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-amber-300">
            READ-ONLY
          </span>
          <span className="inline-flex items-center rounded-[5px] border border-[#2a3446] bg-[#101624] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.05em] text-[#cbd5e1]">
            ROLE: {primaryRoleLabel.toUpperCase()}
          </span>
          <p className="text-[0.75rem] text-[#e2e8f0]">
            Only Tenant Administrators can change Discord alert channels, send
            test alerts, or modify GitHub-to-Discord user mappings.
          </p>
        </div>

        <section className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
          <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-3 border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-base font-semibold text-[#e2e8f0]">
                Discord Alert Channel
              </h2>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#293651] bg-[#182033] px-2.5 py-0.5 font-mono text-[0.6875rem] font-medium text-[#929bad]">
                <Lock className="size-[10px]" aria-hidden="true" />
                Admin Managed
              </span>
            </div>

            <div className="inline-flex items-center gap-1.5 rounded-lg border border-[#252d3d] bg-[#0e121e] px-3 py-1.5 text-[0.71875rem] font-medium text-[#929bad]">
              <Lock className="size-[12px]" aria-hidden="true" />
              <span>Locked</span>
            </div>
          </div>

          <div className="p-5">
            <p className="font-mono text-[0.6875rem] uppercase tracking-[0.06em] text-[#929bad]">
              ALERT CHANNEL (READ-ONLY)
            </p>
            <div className="mt-2.5 flex items-center justify-between gap-3 rounded-lg border border-[#252d3d] bg-[#0e121e] px-3.5 py-2.5">
              <div className="flex items-center gap-2 font-mono text-xs text-[#cbd5e1]">
                <Hash className="size-[13px] text-[#929bad]" aria-hidden="true" />
                <span>Configured by Tenant Administrator</span>
              </div>
              <span className="inline-flex items-center gap-1 font-mono text-[0.6875rem] text-[#929bad]">
                <Lock className="size-[11px]" aria-hidden="true" />
                Locked
              </span>
            </div>
          </div>
        </section>

        <section className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
          <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-3 border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
            <div className="flex items-center gap-2.5">
              <h2
                id={tableTitleId}
                className="text-base font-semibold text-[#e2e8f0]"
              >
                GitHub-to-Discord User Mappings
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full border border-[#293651] bg-[#182033] px-2 py-0.5 font-mono text-[0.6875rem] text-[#929bad]">
                <Lock className="size-[9.5px]" aria-hidden="true" />
                {canReadMappings ? "Read-Only" : "Restricted"}
              </span>
            </div>
          </div>

          {!canReadMappings ? (
            <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
              <div className="flex size-10 items-center justify-center rounded-xl border border-[#293651] bg-[#182033] text-[#929bad]">
                <Lock className="size-[17px]" aria-hidden="true" />
              </div>
              <p className="mt-3.5 text-[0.84375rem] font-semibold text-[#e0e4ef]">
                Discord member mappings require manager or admin permissions
              </p>
              <p className="mt-1 max-w-[460px] text-xs leading-[1.55] text-[#8998b0]">
                GitHub-to-Discord identity mappings are hidden for{" "}
                {primaryRoleLabel} roles.
              </p>
            </div>
          ) : mappingsQuery.isLoading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-[#929bad]">
              <Loader2 className="size-[14px] animate-spin text-[#00e599]" />
              <span>Loading GitHub-to-Discord mappings...</span>
            </div>
          ) : mappings.length === 0 ? (
            <div className="px-6 py-10 text-center text-xs text-[#929bad]">
              No GitHub-to-Discord user mappings configured yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[540px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[#292e3d] bg-[#0e121e] font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.14em] text-[#929bad]">
                    <th className="px-5 py-3">GITHUB CONTRIBUTOR</th>
                    <th className="px-4 py-3">DISCORD USER ID</th>
                    <th className="px-5 py-3">UPDATED</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#252d3d]/70">
                  {mappings.map((mapping) => (
                    <tr
                      key={mapping.id}
                      className="bg-[#191e2b]/65 hover:bg-[#202636]"
                    >
                      <td className="px-5 py-3 font-mono text-xs font-semibold text-[#e1e6f0]">
                        @{mapping.github_login}
                      </td>
                      <td className="px-4 py-3 font-mono text-[0.71875rem] text-[#cbd5e1]">
                        {mapping.discord_user_id}
                      </td>
                      <td className="px-5 py-3 text-[0.71875rem] text-[#929bad]">
                        {formatMappingTimestamp(mapping.updated_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    );
  }

  if (isCheckingGuild) {
    return (
      <div
        className="space-y-4"
        data-testid="discord-alerts-loading"
        aria-busy="true"
      >
        <div className="rounded-[10px] border border-[#182032] bg-[#0c101b] p-5">
          <div className="flex items-center gap-2.5 text-[0.78125rem] text-[#94a3b8]">
            <Loader2 className="size-[15px] animate-spin text-[#00e599]" />
            <span>Loading Discord Guild status and project mappings...</span>
          </div>
        </div>
      </div>
    );
  }

  // Guild not connected yet at Workspace level
  if (!isGuildConnected) {
    return (
      <>
        <DiscordAlertsToast toast={toast} onDismiss={() => setToast(null)} />
        <div className="sr-only" aria-live="polite">
          {liveAnnouncement}
        </div>
        <div className="space-y-4" data-testid="discord-alerts-not-connected">

        <section className="rounded-[10px] border border-[#182032] bg-[#0c101b] p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="flex size-[34px] shrink-0 items-center justify-center rounded-[8px] border border-[#5865F2]/35 bg-[#5865F2]/12">
                <DiscordMark className="size-[18px]" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="text-[0.90625rem] font-semibold text-[#f8fafc]">
                    Discord Alert Channel
                  </h2>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#ef4444]/40 bg-[#ef4444]/10 px-2.5 py-0.5 font-mono text-[0.6875rem] font-medium text-[#f87171]">
                    <span className="size-[6px] rounded-full bg-[#ef4444]" />
                    Guild Not Connected
                  </span>
                </div>
                <p className="mt-1 text-[0.75rem] text-[#94a3b8]">
                  Project-level Discord routing requires an active Guild Bot
                  integration at the workspace level.
                </p>
              </div>
            </div>

            <div className="inline-flex shrink-0 items-center gap-2 opacity-70">
              <input
                type="checkbox"
                role="switch"
                {...({ switch: "" } as Record<string, string>)}
                checked={false}
                disabled
                aria-label="Enable Discord alerts (requires Discord Guild connection)"
                className="manta-switch"
              />
              <span className="text-[0.75rem] font-medium text-[#64748b]">
                Paused
              </span>
            </div>
          </div>

          <div className="mt-4 flex flex-col justify-between gap-4 rounded-[9px] border border-amber-500/35 bg-amber-500/[0.06] p-4 sm:flex-row sm:items-center">
            <div className="flex items-start gap-3.5">
              <div className="flex size-[32px] shrink-0 items-center justify-center rounded-[8px] border border-amber-500/40 bg-amber-500/12 text-amber-300">
                <AlertCircle className="size-[16px]" aria-hidden="true" />
              </div>
              <div>
                <h3 className="text-[0.84375rem] font-semibold text-[#f8fafc]">
                  Connect Discord in Workspace Integrations first
                </h3>
                <p className="mt-1 max-w-[600px] text-[0.75rem] leading-[1.5] text-[#cbd5e1]">
                  Discovering Discord text/announcement channels, fetching Guild
                  members, and dispatching outbound alerts requires an active
                  Discord Bot Token and Guild ID under Administration -&gt;
                  Integrations.
                </p>
                <p className="mt-2 font-mono text-[0.6875rem] text-amber-300">
                  BOT PERMISSIONS: View Channels · Send Messages · Embed Links ·
                  Server Members Intent (for member picker)
                </p>
              </div>
            </div>

            <Link
              href="/integrations"
              data-testid="connect-discord-integrations-link"
              className="inline-flex h-[36px] shrink-0 items-center justify-center gap-2 rounded-[7px] bg-[#00e599] px-4 text-[0.75rem] font-semibold text-[#041016] transition-colors hover:bg-[#19f0a7]"
            >
              <span>Connect Discord in Integrations</span>
              <ArrowRight className="size-[14px]" aria-hidden="true" />
            </Link>
          </div>
        </section>

        <section className="rounded-[10px] border border-[#182032] bg-[#0c101b]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#182032] px-5 py-3.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#cbd5e1]">
                GITHUB-TO-DISCORD USER MAPPINGS
              </h2>
              <span className="rounded-full border border-[#243045] bg-[#111827] px-2.5 py-0.5 font-mono text-[0.6875rem] text-[#94a3b8]">
                Waiting for Discord connection
              </span>
            </div>

            <button
              type="button"
              disabled
              className="inline-flex h-[32px] cursor-not-allowed items-center gap-1.5 rounded-[7px] bg-[#00e599]/30 px-3 text-[0.75rem] font-semibold text-[#041016]/70"
            >
              <Plus className="size-[13px]" aria-hidden="true" />
              <span>Add Mapping</span>
            </button>
          </div>

          <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
            <div className="flex size-[40px] items-center justify-center rounded-[10px] border border-[#243045] bg-[#101624] text-[#94a3b8]">
              <Lock className="size-[17px]" aria-hidden="true" />
            </div>
            <p className="mt-3.5 text-[0.875rem] font-semibold text-[#f8fafc]">
              Discord Guild directory unavailable
            </p>
            <p className="mt-1.5 max-w-[460px] text-[0.75rem] leading-[1.55] text-[#64748b]">
              Once a Tenant Administrator connects a Discord Guild in
              Integrations, GitHub contributors can be mapped to Discord users
              for targeted reviewer pings.
            </p>
          </div>
        </section>
      </div>
      </>
    );
  }

  const isAlertsEnabled = Boolean(configuredChannelId);
  const guildAccountLabel =
    discordIntegration?.external_account_id?.trim() || "Connected Guild";
  const warningMessage =
    channelsQuery.data?.permission_warning ||
    membersQuery.data?.permission_warning ||
    null;

  return (
    <>
      <DiscordAlertsToast toast={toast} onDismiss={() => setToast(null)} />
      <div className="sr-only" aria-live="polite">
        {liveAnnouncement}
      </div>
      <div className="space-y-4" data-testid="discord-alerts-configured">

      {/* Card 1: Discord Alert Channel + Test Alert Trigger */}
      <section className="relative z-20 overflow-visible rounded-xl border border-[#292e3d] bg-[#111522]">
        <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-4 rounded-t-xl border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <DiscordMark className="size-[18px]" />
            <h2 className="text-base font-semibold text-[#e2e8f0]">
              Discord Alert Channel
            </h2>

            {isAlertsEnabled ? (
              <span
                data-testid="discord-channel-status-badge"
                className="inline-flex items-center gap-1.5 rounded-full border border-[#103c32] bg-[#103c32] px-2.5 py-0.5 font-mono text-[0.6875rem] font-medium text-[#00e599]"
              >
                <span className="size-[6px] rounded-full bg-[#00e599]" />
                Connected · Guild {guildAccountLabel}
              </span>
            ) : (
              <span
                data-testid="discord-channel-status-badge"
                className="inline-flex items-center gap-1.5 rounded-full border border-[#f4bd58]/40 bg-[#382d20] px-2.5 py-0.5 font-mono text-[0.6875rem] font-medium text-[#f4bd58]"
              >
                <span className="size-[6px] rounded-full bg-[#f4bd58]" />
                Channel Not Set · Guild {guildAccountLabel}
              </span>
            )}
          </div>

          <div className="inline-flex shrink-0 items-center gap-2">
            <input
              id={switchId}
              type="checkbox"
              role="switch"
              {...({ switch: "" } as Record<string, string>)}
              checked={isAlertsEnabled}
              disabled={setChannelMutation.isPending}
              onChange={(e) => {
                void handleToggleEnabled(e.target.checked);
              }}
              data-testid="discord-alerts-enable-switch"
              className="manta-switch"
            />
            <label
              htmlFor={switchId}
              className={cn(
                "cursor-pointer select-none text-xs font-medium",
                isAlertsEnabled ? "text-[#00e599]" : "text-[#929bad]",
              )}
            >
              {isAlertsEnabled ? "Enabled" : "Paused"}
            </label>
          </div>
        </div>

        <div className="p-5">
          <div>
            <div className="mb-1.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.06em] text-[#929bad]">
              DISCORD ALERT CHANNEL
            </div>

            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <DiscordChannelPicker
                  selectedChannelId={configuredChannelId}
                  channels={channels}
                  permissionWarning={channelsQuery.data?.permission_warning}
                  isLoading={channelsQuery.isFetching}
                  isSaving={setChannelMutation.isPending}
                  onSelectChannel={(channelId) => {
                    void handleSelectChannel(channelId);
                  }}
                  onRefreshChannels={() => {
                    void handleRefreshDirectory();
                  }}
                />
              </div>

              <div className="flex flex-wrap items-center gap-2.5 sm:shrink-0 sm:flex-nowrap">
                <button
                  type="button"
                  onClick={() => {
                    void handleRefreshDirectory();
                  }}
                  disabled={channelsQuery.isFetching || membersQuery.isFetching}
                  data-testid="discord-refresh-channels-button"
                  className="inline-flex h-[40px] items-center justify-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-medium text-[#e2e8f0] transition-colors hover:border-[#3b455e] hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <RefreshCw
                    className={cn(
                      "size-[13px]",
                      (channelsQuery.isFetching || membersQuery.isFetching) &&
                        "animate-spin",
                    )}
                    aria-hidden="true"
                  />
                  <span>Refresh channels</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    void handleSendTestAlert();
                  }}
                  disabled={!isAlertsEnabled || testAlertMutation.isPending}
                  data-testid="discord-send-test-alert-button"
                  className="inline-flex h-[40px] items-center justify-center gap-1.5 rounded-lg border border-[#103c32] bg-[#103c32] px-3.5 text-xs font-semibold text-[#00e599] transition-colors hover:bg-[#144a3d] disabled:cursor-not-allowed disabled:border-[#252d3d] disabled:bg-[#191e2b] disabled:text-[#475569]"
                >
                  {testAlertMutation.isPending ? (
                    <Loader2
                      className="size-[13px] animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Send className="size-[13px]" aria-hidden="true" />
                  )}
                  <span>Send Test Alert</span>
                </button>
              </div>
            </div>
          </div>

          {warningMessage && (
            <div
              role="status"
              data-testid="discord-permission-warning"
              className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-3 py-2 text-[0.71875rem] text-amber-200"
            >
              <AlertTriangle
                className="mt-0.5 size-[13px] shrink-0 text-amber-300"
                aria-hidden="true"
              />
              <span>Discord API notice: {warningMessage}</span>
            </div>
          )}

          <div
            data-testid="discord-delivery-target-bar"
            className="mt-3.5 flex flex-wrap items-center gap-2 rounded-lg border border-[#252d3d] bg-[#0e121e] px-3.5 py-2.5 font-mono text-[0.6875rem]"
          >
            {isAlertsEnabled ? (
              <>
                <span className="rounded border border-[#103c32] bg-[#103c32] px-1.5 py-0.5 text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[#00e599]">
                  DELIVERY TARGET
                </span>
                <span className="font-semibold text-[#e1e6f0]">
                  {configuredChannelId}
                </span>
                <span className="text-[#929bad]">
                  ·{" "}
                  {selectedChannel
                    ? `Channel #${selectedChannel.name} (${selectedChannel.type === 5 ? "Announcement" : "Text"})`
                    : "Channel Snowflake ID saved for Discord dispatch"}{" "}
                  · {lastVerifiedAt ?? "Ready for verification"}
                </span>
              </>
            ) : (
              <>
                <span className="rounded border border-[#f4bd58]/40 bg-[#382d20] px-1.5 py-0.5 text-[0.6875rem] font-bold uppercase tracking-[0.06em] text-[#f4bd58]">
                  SETUP REQUIRED
                </span>
                <span className="text-[#929bad]">
                  No Discord alert channel selected yet · Choose a channel above
                  to activate alerts for {project.name}.
                </span>
              </>
            )}
          </div>
        </div>
      </section>

      {/* Card 2: GitHub-to-Discord User Mappings */}
      <section className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
        <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-3 border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2
              id={tableTitleId}
              className="text-base font-semibold text-[#e2e8f0]"
            >
              GitHub-to-Discord User Mappings
            </h2>
            <span
              data-testid="discord-mappings-count-badge"
              className={cn(
                "rounded-full border px-2 py-0.5 font-mono text-[0.6875rem] font-medium",
                mappings.length > 0
                  ? "border-[#103c32] bg-[#103c32] text-[#00e599]"
                  : "border-[#293651] bg-[#182033] text-[#929bad]",
              )}
            >
              {mappings.length} mapped
            </span>
          </div>

          <div className="flex w-full flex-wrap items-center gap-2.5 sm:w-auto">
            {mappings.length > 0 && (
              <div className="relative w-full sm:w-auto">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-[13px] -translate-y-1/2 text-[#929bad]"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter by GitHub or Discord user..."
                  aria-label="Filter mappings by GitHub or Discord user"
                  data-testid="discord-mappings-search-input"
                  className="h-[32px] w-full rounded-lg border border-[#252d3d] border-solid bg-[#0e121e] pl-8 pr-3 text-[0.71875rem] text-[#e1e6f0] shadow-none placeholder:text-[#69778f] focus:border-[#00e599]/60 focus:outline-none focus:ring-0 sm:w-[220px]"
                />
              </div>
            )}

            <button
              type="button"
              onClick={() =>
                setMappingModalState({
                  open: true,
                  mode: "add",
                  target: null,
                  serverError: null,
                })
              }
              data-testid="discord-add-mapping-button"
              className="inline-flex h-[32px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-3.5 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
            >
              <Plus className="size-[13px]" aria-hidden="true" />
              <span>Add Mapping</span>
            </button>
          </div>
        </div>

        {mappingsQuery.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-[#929bad]">
            <Loader2 className="size-[15px] animate-spin text-[#00e599]" />
            <span>Loading GitHub-to-Discord mappings...</span>
          </div>
        ) : mappingsQuery.isError ? (
          <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
            <p className="text-[0.8125rem] font-semibold text-[#f87171]">
              Failed to load GitHub-to-Discord mappings
            </p>
            <p className="mt-1 text-xs text-[#929bad]">
              {extractErrorMessage(
                mappingsQuery.error,
                "Please retry fetching tenant Discord mappings.",
              )}
            </p>
            <button
              type="button"
              onClick={() => {
                void mappingsQuery.refetch();
              }}
              className="mt-3 inline-flex h-[32px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3 text-xs font-medium text-[#e2e8f0] hover:bg-[#242b3d]"
            >
              Retry
            </button>
          </div>
        ) : mappings.length === 0 ? (
          <div
            data-testid="discord-mappings-empty-state"
            className="flex flex-col items-center justify-center px-6 py-14 text-center"
          >
            <div className="flex size-11 items-center justify-center rounded-xl border border-[#f4bd58]/40 bg-[#382d20] text-[#f4bd58]">
              <AtSign className="size-[18px]" aria-hidden="true" />
            </div>
            <h3 className="mt-4 text-base font-semibold text-[#e0e4ef]">
              No GitHub-to-Discord mappings configured yet
            </h3>
            <p className="mt-1.5 max-w-[490px] text-xs leading-5 text-[#8998b0]">
              Map GitHub usernames to Discord Guild members so M.A.N.T.A. can
              ping the right owners with{" "}
              <code className="font-mono text-[#e1e6f0]">&lt;@user_id&gt;</code>{" "}
              mentions on PR nudges and blocker alerts.
            </p>
            <button
              type="button"
              onClick={() =>
                setMappingModalState({
                  open: true,
                  mode: "add",
                  target: null,
                  serverError: null,
                })
              }
              data-testid="discord-add-first-mapping-button"
              className="mt-5 inline-flex h-[36px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
            >
              <Plus className="size-[14px]" aria-hidden="true" />
              <span>Add First Mapping</span>
            </button>
          </div>
        ) : (
          <>
            <div
              role="region"
              aria-labelledby={tableTitleId}
              tabIndex={0}
              className="overflow-x-auto focus:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
            >
              <table className="w-full min-w-[660px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[#292e3d] bg-[#0e121e] font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.14em] text-[#929bad]">
                    <th className="px-5 py-3.5">GITHUB CONTRIBUTOR</th>
                    <th className="px-4 py-3.5">DISCORD MEMBER</th>
                    <th className="px-4 py-3.5">STATUS</th>
                    <th className="px-5 py-3.5 text-right">ACTIONS</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#252d3d]/70">
                  {filteredMappings.length === 0 ? (
                    <tr>
                      <td
                        colSpan={4}
                        className="px-5 py-10 text-center text-xs text-[#929bad]"
                      >
                        No mappings match &ldquo;{searchQuery.trim()}&rdquo;.
                      </td>
                    </tr>
                  ) : (
                    filteredMappings.map((mapping, idx) => {
                      const discordProfile = membersById.get(
                        mapping.discord_user_id,
                      );
                      const displayLabel =
                        discordProfile?.display_name ||
                        discordProfile?.global_name ||
                        discordProfile?.username ||
                        `Discord User ${mapping.discord_user_id}`;
                      const initials = formatDiscordMemberInitials(displayLabel);
                      const tone = AVATAR_TONES[idx % AVATAR_TONES.length];

                      return (
                        <tr
                          key={mapping.id}
                          data-testid={`discord-mapping-row-${mapping.github_login}`}
                          className="bg-[#191e2b]/65 transition-colors hover:bg-[#202636]"
                        >
                          <td className="px-5 py-3.5 align-middle">
                            <div className="font-mono text-[0.78125rem] font-semibold text-[#e1e6f0]">
                              @{mapping.github_login}
                            </div>
                            <div className="mt-0.5 text-[0.6875rem] text-[#929bad]">
                              Updated {formatMappingTimestamp(mapping.updated_at)}
                            </div>
                          </td>

                          <td className="px-4 py-3.5 align-middle">
                            <div className="flex items-center gap-3">
                              <div
                                className={cn(
                                  "flex size-[28px] shrink-0 items-center justify-center rounded-full border font-mono text-[0.6875rem] font-semibold",
                                  tone,
                                )}
                              >
                                {initials}
                              </div>
                              <div className="min-w-0">
                                <div className="truncate text-[0.78125rem] font-medium text-[#e1e6f0]">
                                  {displayLabel}
                                </div>
                                <div className="truncate font-mono text-[0.6875rem] text-[#929bad]">
                                  {discordProfile?.username
                                    ? `@${discordProfile.username} · ${mapping.discord_user_id}`
                                    : mapping.discord_user_id}
                                </div>
                              </div>
                            </div>
                          </td>

                          <td className="px-4 py-3.5 align-middle">
                            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#103c32] bg-[#103c32] px-2.5 py-0.5 font-mono text-[0.6875rem] font-medium text-[#00e599]">
                              <span className="size-[5px] rounded-full bg-[#00e599]" />
                              Mapped
                            </span>
                          </td>

                          <td className="px-5 py-3.5 text-right align-middle">
                            <div className="inline-flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setMappingModalState({
                                    open: true,
                                    mode: "edit",
                                    target: mapping,
                                    serverError: null,
                                  })
                                }
                                data-testid={`edit-discord-mapping-${mapping.github_login}`}
                                className="inline-flex h-[28px] items-center rounded-md border border-[#292e3d] bg-[#1d2230] px-2.5 text-[0.71875rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#3b455e] hover:text-white"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setRemoveModalState({
                                    open: true,
                                    target: mapping,
                                    serverError: null,
                                  })
                                }
                                data-testid={`remove-discord-mapping-${mapping.github_login}`}
                                className="inline-flex h-[28px] items-center rounded-md border border-[#f87171]/40 bg-[#f87171]/10 px-2.5 text-[0.71875rem] font-medium text-[#fca5a5] transition-colors hover:bg-[#f87171]/20"
                              >
                                Remove
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-2 border-t border-[#292e3d] bg-[#0e121e] px-5 py-3 text-[0.6875rem] text-[#929bad]">
              <span>
                Showing {filteredMappings.length} of {mappings.length} mapped{" "}
                {mappings.length === 1 ? "member" : "members"}
              </span>
              <span>
                Mapped members receive direct &lt;@user_id&gt; mentions
                {selectedChannel ? ` in #${selectedChannel.name}` : ""}
              </span>
            </div>
          </>
        )}
      </section>

      <DiscordMappingModal
        open={mappingModalState.open}
        mode={mappingModalState.mode}
        initialMapping={mappingModalState.target}
        existingMappings={mappings}
        discordMembers={members}
        membersPermissionWarning={membersQuery.data?.permission_warning}
        isSubmitting={
          createMappingMutation.isPending || updateMappingMutation.isPending
        }
        serverError={mappingModalState.serverError}
        onClose={() =>
          setMappingModalState({
            open: false,
            mode: "add",
            target: null,
            serverError: null,
          })
        }
        onSubmit={(payload) => {
          void handleMappingSubmit(payload);
        }}
      />

      <RemoveDiscordMappingModal
        open={removeModalState.open}
        mapping={removeModalState.target}
        discordMember={
          removeModalState.target
            ? (membersById.get(removeModalState.target.discord_user_id) ??
              null)
            : null
        }
        projectName={project.name}
        isSubmitting={deleteMappingMutation.isPending}
        serverError={removeModalState.serverError}
        onClose={() =>
          setRemoveModalState({
            open: false,
            target: null,
            serverError: null,
          })
        }
        onConfirm={() => {
          void handleConfirmRemove();
        }}
      />
      </div>
    </>
  );
}
