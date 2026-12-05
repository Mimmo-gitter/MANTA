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
import { RemoveSlackMappingModal } from "@/components/projects/remove-slack-mapping-modal";
import { SlackChannelPicker } from "@/components/projects/slack-channel-picker";
import { SlackMappingModal } from "@/components/projects/slack-mapping-modal";
import { usePermissions } from "@/hooks/use-permissions";
import {
  useCreateSlackMappingMutation,
  useDeleteSlackMappingMutation,
  useProjectSlackChannelQuery,
  useSendSlackTestAlertMutation,
  useSetProjectSlackChannelMutation,
  useSlackChannelsQuery,
  useSlackIntegrationStatusQuery,
  useSlackMappingsQuery,
  useSlackUsersQuery,
  useUpdateSlackMappingMutation,
} from "@/hooks/use-slack-mappings";
import { isApiHttpError } from "@/lib/api-client";
import { getPrimaryRoleLabel } from "@/lib/permissions";
import { formatSlackUserInitials } from "@/lib/slack-mappings-api";
import { cn } from "@/lib/utils";
import type { ProjectItem } from "@/types/project";
import type {
  GithubSlackMappingItem,
  GithubSlackMappingPayload,
  SlackChannelItem,
  SlackUserItem,
} from "@/types/slack-mappings";

interface SlackToastState {
  id: number;
  kind: "success" | "error";
  title: string;
  description: string;
}

const AVATAR_TONES = [
  "border-[#00e599]/35 bg-[#00e599]/12 text-[#00e599]",
  "border-sky-400/35 bg-sky-400/12 text-sky-300",
  "border-violet-400/35 bg-violet-400/12 text-violet-300",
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

function SlackAlertsToast({
  toast,
  onDismiss,
}: {
  toast: SlackToastState | null;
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
      data-testid="slack-alerts-toast"
      className="fixed right-6 top-6 z-50 w-[min(390px,calc(100vw-32px))]"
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
          <p className="text-[12.5px] font-semibold text-[#f8fafc]">
            {toast.title}
          </p>
          <p className="mt-0.5 text-[11.5px] leading-[1.45] text-[#94a3b8]">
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

export function SlackAlertsTab({ project }: { project: ProjectItem }) {
  const { can, roles } = usePermissions();
  const isTenantAdmin = can("MANAGE_WEBHOOK_INTEGRATIONS");
  const primaryRoleLabel = getPrimaryRoleLabel(roles);

  const switchId = useId();
  const tableTitleId = useId();

  const integrationsQuery = useSlackIntegrationStatusQuery(isTenantAdmin);
  const projectChannelQuery = useProjectSlackChannelQuery(
    project.id,
    isTenantAdmin,
  );
  const mappingsQuery = useSlackMappingsQuery(isTenantAdmin);
  const channelsQuery = useSlackChannelsQuery(isTenantAdmin);
  const usersQuery = useSlackUsersQuery(isTenantAdmin);

  const setChannelMutation = useSetProjectSlackChannelMutation(project.id);
  const createMappingMutation = useCreateSlackMappingMutation();
  const updateMappingMutation = useUpdateSlackMappingMutation();
  const deleteMappingMutation = useDeleteSlackMappingMutation();
  const testAlertMutation = useSendSlackTestAlertMutation(project.id);

  const [searchQuery, setSearchQuery] = useState("");
  const [toast, setToast] = useState<SlackToastState | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const [lastVerifiedAt, setLastVerifiedAt] = useState<string | null>(null);

  const [mappingModalState, setMappingModalState] = useState<{
    open: boolean;
    mode: "add" | "edit";
    target: GithubSlackMappingItem | null;
    serverError: string | null;
  }>({
    open: false,
    mode: "add",
    target: null,
    serverError: null,
  });

  const [removeModalState, setRemoveModalState] = useState<{
    open: boolean;
    target: GithubSlackMappingItem | null;
    serverError: string | null;
  }>({
    open: false,
    target: null,
    serverError: null,
  });

  const lastKnownChannelRef = useRef<string | null>(null);

  const configuredChannelId = projectChannelQuery.data?.slack_channel_id ?? null;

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

  const slackIntegration = useMemo(
    () =>
      (integrationsQuery.data ?? []).find(
        (item) => item.provider === "slack" && item.is_active,
      ) ?? null,
    [integrationsQuery.data],
  );

  const channels = useMemo<SlackChannelItem[]>(
    () => channelsQuery.data?.channels ?? [],
    [channelsQuery.data?.channels],
  );

  const users = useMemo<SlackUserItem[]>(
    () => usersQuery.data?.users ?? [],
    [usersQuery.data?.users],
  );

  const usersById = useMemo(() => {
    const map = new Map<string, SlackUserItem>();
    for (const user of users) {
      map.set(user.id, user);
    }
    return map;
  }, [users]);

  const selectedChannel = useMemo(
    () => channels.find((channel) => channel.id === configuredChannelId) ?? null,
    [channels, configuredChannelId],
  );

  const mappings = useMemo<GithubSlackMappingItem[]>(
    () => mappingsQuery.data ?? [],
    [mappingsQuery.data],
  );

  const filteredMappings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return mappings;
    }
    return mappings.filter((item) => {
      const profile = usersById.get(item.slack_user_id);
      return (
        item.github_login.toLowerCase().includes(q) ||
        item.slack_user_id.toLowerCase().includes(q) ||
        (profile?.display_name.toLowerCase().includes(q) ?? false) ||
        (profile?.real_name.toLowerCase().includes(q) ?? false) ||
        (profile?.username.toLowerCase().includes(q) ?? false)
      );
    });
  }, [mappings, searchQuery, usersById]);

  const isCheckingWorkspace =
    isTenantAdmin && integrationsQuery.isLoading && !integrationsQuery.isError;

  const isWorkspaceConnected = Boolean(
    slackIntegration
      ? channelsQuery.data?.connected !== false
      : integrationsQuery.isError && channelsQuery.data?.connected === true,
  );

  const handleSelectChannel = async (channelId: string) => {
    try {
      const updated = await setChannelMutation.mutateAsync(channelId);
      lastKnownChannelRef.current = updated.slack_channel_id;
      const channelObj = channels.find(
        (item) => item.id === updated.slack_channel_id,
      );
      showToast(
        "success",
        "Slack alert channel updated",
        channelObj
          ? `Alerts for ${project.name} now route to #${channelObj.name} (${channelObj.id}).`
          : `Alerts for ${project.name} now route to ${updated.slack_channel_id ?? channelId}.`,
      );
    } catch (error) {
      showToast(
        "error",
        "Failed to update Slack channel",
        extractErrorMessage(error, "Unable to update project Slack channel."),
      );
    }
  };

  const handleToggleEnabled = async (nextChecked: boolean) => {
    if (!nextChecked) {
      try {
        await setChannelMutation.mutateAsync(null);
        showToast(
          "success",
          "Slack alerts paused",
          `Project alert delivery for ${project.name} has been paused.`,
        );
      } catch (error) {
        showToast(
          "error",
          "Failed to pause Slack alerts",
          extractErrorMessage(error, "Unable to pause project Slack alerts."),
        );
      }
      return;
    }

    const restoreCandidate =
      lastKnownChannelRef.current || channels[0]?.id || null;
    if (!restoreCandidate) {
      showToast(
        "error",
        "Select a Slack channel first",
        "Choose a channel from the selector below to enable Slack alerts.",
      );
      return;
    }

    await handleSelectChannel(restoreCandidate);
  };

  const handleRefreshDirectory = async () => {
    const results = await Promise.all([
      channelsQuery.refetch(),
      usersQuery.refetch(),
      projectChannelQuery.refetch(),
    ]);
    const hasError = results.some((result) => result.isError);
    if (hasError) {
      showToast(
        "error",
        "Unable to refresh Slack directory",
        "Slack API returned an error while refreshing channels or members.",
      );
      return;
    }
    showToast(
      "success",
      "Slack directory refreshed",
      `Synced ${results[0].data?.channels.length ?? 0} channels and ${results[1].data?.users.length ?? 0} members.`,
    );
  };

  const handleSendTestAlert = async () => {
    if (!configuredChannelId) {
      return;
    }
    try {
      const response = await testAlertMutation.mutateAsync(configuredChannelId);
      setLastVerifiedAt("Verified just now");
      showToast(
        "success",
        selectedChannel
          ? `Test alert sent to #${selectedChannel.name}`
          : `Test alert sent to ${response.slack_channel_id}`,
        `M.A.N.T.A. verified bot posting permissions (delivery ${response.latency_ms ?? 0}ms).`,
      );
    } catch (error) {
      showToast(
        "error",
        "Slack test alert failed",
        extractErrorMessage(
          error,
          "M.A.N.T.A. could not deliver a test alert to the selected Slack channel.",
        ),
      );
    }
  };

  const handleMappingSubmit = async (payload: GithubSlackMappingPayload) => {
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
          "GitHub-to-Slack mapping added",
          `@${created.github_login} now mentions ${created.slack_user_id} in Slack alerts.`,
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
          "GitHub-to-Slack mapping updated",
          `@${updated.github_login} is now mapped to ${updated.slack_user_id}.`,
        );
      }
    } catch (error) {
      setMappingModalState((prev) => ({
        ...prev,
        serverError: extractErrorMessage(
          error,
          "Failed to save GitHub-to-Slack mapping.",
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
        `@${target.github_login} will fall back to plain GitHub handles in future Slack alerts.`,
      );
    } catch (error) {
      setRemoveModalState((prev) => ({
        ...prev,
        serverError: extractErrorMessage(
          error,
          "Failed to remove GitHub-to-Slack mapping.",
        ),
      }));
    }
  };

  // State 7H: Non-admin read-only mode — zero requests made to /api/v1/slack/*
  if (!isTenantAdmin) {
    return (
      <div className="space-y-4" data-testid="slack-alerts-readonly">
        <div
          role="status"
          className="flex flex-wrap items-center gap-2.5 rounded-[10px] border border-amber-500/35 bg-amber-500/[0.08] px-4 py-3 text-[12px]"
        >
          <span className="inline-flex items-center rounded-[5px] border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-amber-300">
            READ-ONLY
          </span>
          <span className="inline-flex items-center rounded-[5px] border border-[#2a3446] bg-[#101624] px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-[#cbd5e1]">
            ROLE: {primaryRoleLabel.toUpperCase()}
          </span>
          <p className="text-[12px] text-[#e2e8f0]">
            Only Tenant Administrators can change Slack alert channels, send test
            alerts, or edit GitHub-to-Slack member mappings.
          </p>
        </div>

        <section className="rounded-[10px] border border-[#182032] bg-[#0c101b] p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-[14.5px] font-semibold text-[#f8fafc]">
                  Slack Alert Channel
                </h2>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#243045] bg-[#111827] px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[#94a3b8]">
                  <Lock className="size-[10px]" aria-hidden="true" />
                  Admin Managed
                </span>
              </div>
              <p className="mt-1 font-mono text-[10.5px] uppercase tracking-[0.06em] text-[#64748b]">
                ALERT CHANNEL (READ-ONLY)
              </p>
            </div>

            <div className="inline-flex items-center gap-1.5 rounded-[7px] border border-[#1e2636] bg-[#111622] px-3 py-1.5 text-[11.5px] font-medium text-[#94a3b8]">
              <Lock className="size-[12px]" aria-hidden="true" />
              <span>Locked</span>
            </div>
          </div>

          <div className="mt-3.5 flex items-center justify-between gap-3 rounded-[8px] border border-[#1e2636] bg-[#070a12] px-3.5 py-2.5">
            <div className="flex items-center gap-2 font-mono text-[12px] text-[#cbd5e1]">
              <Hash className="size-[13px] text-[#64748b]" aria-hidden="true" />
              <span>Configured by Tenant Administrator</span>
            </div>
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[#64748b]">
              <Lock className="size-[11px]" aria-hidden="true" />
              Locked
            </span>
          </div>

          <p className="mt-2.5 text-[11.5px] text-[#64748b]">
            Contact a Tenant Administrator if alerts for{" "}
            <span className="font-medium text-[#cbd5e1]">{project.name}</span>{" "}
            need to be routed to another Slack channel.
          </p>
        </section>

        <section className="rounded-[10px] border border-[#182032] bg-[#0c101b]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#182032] px-5 py-3.5">
            <div className="flex items-center gap-2.5">
              <h2
                id={tableTitleId}
                className="font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-[#cbd5e1]"
              >
                GITHUB-TO-SLACK MEMBER MAPPINGS
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full border border-[#243045] bg-[#111827] px-2 py-0.5 font-mono text-[10px] text-[#94a3b8]">
                <Lock className="size-[9.5px]" aria-hidden="true" />
                Restricted
              </span>
            </div>

            <div className="relative w-full sm:w-[240px]">
              <input
                type="text"
                disabled
                aria-label="Filter mappings (disabled for non-admin role)"
                placeholder="Filter by GitHub or Slack user..."
                className="h-[32px] w-full cursor-not-allowed rounded-[6px] border border-[#1e2636] bg-[#070a12] px-3 text-[11.5px] text-[#475569] placeholder:text-[#475569]"
              />
            </div>
          </div>

          <div
            role="region"
            aria-labelledby={tableTitleId}
            tabIndex={0}
            className="flex flex-col items-center justify-center px-6 py-12 text-center focus:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
          >
            <div className="flex size-[40px] items-center justify-center rounded-[10px] border border-[#243045] bg-[#101624] text-[#94a3b8]">
              <Lock className="size-[17px]" aria-hidden="true" />
            </div>
            <p className="mt-3.5 text-[13.5px] font-semibold text-[#f8fafc]">
              Member mapping directory is restricted to Tenant Admins
            </p>
            <p className="mt-1 max-w-[460px] text-[12px] leading-[1.55] text-[#64748b]">
              GitHub-to-Slack identity mappings contain workspace directory
              links managed exclusively by Tenant Administrators.
            </p>
          </div>

          <div className="flex items-center justify-between border-t border-[#182032] px-5 py-2.5 text-[11px] text-[#64748b]">
            <span>Read-only for {primaryRoleLabel} role</span>
            <span>Editing restricted to Tenant Admin</span>
          </div>
        </section>
      </div>
    );
  }

  // Initial connection check skeleton
  if (isCheckingWorkspace) {
    return (
      <div
        className="space-y-4"
        data-testid="slack-alerts-loading"
        aria-busy="true"
      >
        <div className="rounded-[10px] border border-[#182032] bg-[#0c101b] p-5">
          <div className="flex items-center gap-2.5 text-[12.5px] text-[#94a3b8]">
            <Loader2 className="size-[15px] animate-spin text-[#00e599]" />
            <span>Loading Slack workspace status and project mappings...</span>
          </div>
        </div>
      </div>
    );
  }

  // State 7G: Workspace Slack integration is not connected
  if (!isWorkspaceConnected) {
    return (
      <div className="space-y-4" data-testid="slack-alerts-not-connected">
        <SlackAlertsToast toast={toast} onDismiss={() => setToast(null)} />
        <div className="sr-only" aria-live="polite">
          {liveAnnouncement}
        </div>

        <section className="rounded-[10px] border border-[#182032] bg-[#0c101b] p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="flex size-[34px] shrink-0 items-center justify-center rounded-[8px] border border-[#00e599]/30 bg-[#00e599]/10 text-[#00e599]">
                <Hash className="size-[16px]" aria-hidden="true" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="text-[14.5px] font-semibold text-[#f8fafc]">
                    Slack Alert Channel
                  </h2>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#ef4444]/40 bg-[#ef4444]/10 px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[#f87171]">
                    <span className="size-[6px] rounded-full bg-[#ef4444]" />
                    Workspace Not Connected
                  </span>
                </div>
                <p className="mt-1 text-[12px] text-[#94a3b8]">
                  Project-level Slack routing depends on an active workspace
                  Slack Bot connection.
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
                aria-label="Enable Slack alerts (requires workspace Slack connection)"
                className="manta-switch"
              />
              <span className="text-[12px] font-medium text-[#64748b]">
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
                <h3 className="text-[13.5px] font-semibold text-[#f8fafc]">
                  Connect Slack at the Workspace level first
                </h3>
                <p className="mt-1 max-w-[600px] text-[12px] leading-[1.5] text-[#cbd5e1]">
                  Listing project alert channels and looking up Slack workspace
                  members requires an active Slack Bot OAuth token configured
                  under Administration -&gt; Integrations.
                </p>
                <p className="mt-2 font-mono text-[10.5px] text-amber-300">
                  REQUIRED OAUTH SCOPES: channels:read · groups:read ·
                  users:read · chat:write
                </p>
              </div>
            </div>

            <Link
              href="/integrations"
              data-testid="connect-slack-integrations-link"
              className="inline-flex h-[36px] shrink-0 items-center justify-center gap-2 rounded-[7px] bg-[#00e599] px-4 text-[12px] font-semibold text-[#041016] transition-colors hover:bg-[#19f0a7]"
            >
              <span>Connect Slack in Integrations</span>
              <ArrowRight className="size-[14px]" aria-hidden="true" />
            </Link>
          </div>
        </section>

        <section className="rounded-[10px] border border-[#182032] bg-[#0c101b]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#182032] px-5 py-3.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-[#cbd5e1]">
                GITHUB-TO-SLACK MEMBER MAPPINGS
              </h2>
              <span className="rounded-full border border-[#243045] bg-[#111827] px-2.5 py-0.5 font-mono text-[10.5px] text-[#94a3b8]">
                Waiting for Slack connection
              </span>
            </div>

            <button
              type="button"
              disabled
              className="inline-flex h-[32px] cursor-not-allowed items-center gap-1.5 rounded-[7px] bg-[#00e599]/30 px-3 text-[12px] font-semibold text-[#041016]/70"
            >
              <Plus className="size-[13px]" aria-hidden="true" />
              <span>Add Mapping</span>
            </button>
          </div>

          <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
            <div className="flex size-[40px] items-center justify-center rounded-[10px] border border-[#243045] bg-[#101624] text-[#94a3b8]">
              <Lock className="size-[17px]" aria-hidden="true" />
            </div>
            <p className="mt-3.5 text-[14px] font-semibold text-[#f8fafc]">
              Slack member directory unavailable
            </p>
            <p className="mt-1.5 max-w-[460px] text-[12px] leading-[1.55] text-[#64748b]">
              Once a Tenant Administrator connects Slack in Workspace
              Integrations, contributors can be mapped directly to Slack users
              here.
            </p>
          </div>
        </section>
      </div>
    );
  }

  // States 7A / 7B / 7F: Workspace Slack is connected (Tenant Admin)
  const isAlertsEnabled = Boolean(configuredChannelId);
  const workspaceAccountName =
    slackIntegration?.external_account_id?.trim() || "Slack Workspace";
  const scopeWarningMessage =
    channelsQuery.data?.scope_warning || usersQuery.data?.scope_warning || null;

  return (
    <div className="space-y-4" data-testid="slack-alerts-configured">
      <SlackAlertsToast toast={toast} onDismiss={() => setToast(null)} />
      <div className="sr-only" aria-live="polite">
        {liveAnnouncement}
      </div>

      {/* Card 1: Slack Alert Channel */}
      <section className="rounded-[10px] border border-[#182032] bg-[#0c101b] p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="flex size-[34px] shrink-0 items-center justify-center rounded-[8px] border border-[#00e599]/30 bg-[#00e599]/10 text-[#00e599]">
              <Hash className="size-[16px]" aria-hidden="true" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-[14.5px] font-semibold text-[#f8fafc]">
                  Slack Alert Channel
                </h2>

                {isAlertsEnabled ? (
                  <span
                    data-testid="slack-channel-status-badge"
                    className="inline-flex items-center gap-1.5 rounded-full border border-[#00e599]/35 bg-[#00e599]/10 px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[#00e599]"
                  >
                    <span className="size-[6px] rounded-full bg-[#00e599]" />
                    Connected · {workspaceAccountName}
                  </span>
                ) : (
                  <span
                    data-testid="slack-channel-status-badge"
                    className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-amber-300"
                  >
                    <span className="size-[6px] rounded-full bg-amber-400" />
                    Channel Not Set
                  </span>
                )}
              </div>

              <p className="mt-1 text-[12px] text-[#94a3b8]">
                Route stale PR review nudges, WIP congestion alerts, and scope
                creep notifications to a project channel.
              </p>
            </div>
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
              data-testid="slack-alerts-enable-switch"
              className="manta-switch"
            />
            <label
              htmlFor={switchId}
              className={cn(
                "cursor-pointer select-none text-[12px] font-medium",
                isAlertsEnabled ? "text-[#00e599]" : "text-[#64748b]",
              )}
            >
              {isAlertsEnabled ? "Enabled" : "Paused"}
            </label>
          </div>
        </div>

        <div className="mt-4">
          <div className="mb-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-[#64748b]">
            ALERT CHANNEL
          </div>

          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <SlackChannelPicker
                selectedChannelId={configuredChannelId}
                channels={channels}
                scopeWarning={channelsQuery.data?.scope_warning}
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

            <div className="flex shrink-0 items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  void handleRefreshDirectory();
                }}
                disabled={channelsQuery.isFetching || usersQuery.isFetching}
                data-testid="slack-refresh-channels-button"
                className="inline-flex h-[40px] items-center justify-center gap-1.5 rounded-[7px] border border-[#243045] bg-[#101624] px-3.5 text-[12px] font-medium text-[#e2e8f0] transition-colors hover:border-[#334155] hover:bg-[#161e30] disabled:cursor-not-allowed disabled:opacity-60"
              >
                <RefreshCw
                  className={cn(
                    "size-[13px]",
                    (channelsQuery.isFetching || usersQuery.isFetching) &&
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
                data-testid="slack-send-test-alert-button"
                className="inline-flex h-[40px] items-center justify-center gap-1.5 rounded-[7px] border border-[#00e599]/50 bg-[#00e599]/10 px-3.5 text-[12px] font-semibold text-[#00e599] transition-colors hover:bg-[#00e599]/20 disabled:cursor-not-allowed disabled:border-[#1e2636] disabled:bg-[#101624] disabled:text-[#475569]"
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

        {scopeWarningMessage && (
          <div
            role="status"
            data-testid="slack-scope-warning"
            className="mt-3 flex items-start gap-2 rounded-[7px] border border-amber-500/30 bg-amber-500/[0.07] px-3 py-2 text-[11.5px] text-amber-200"
          >
            <AlertTriangle
              className="mt-0.5 size-[13px] shrink-0 text-amber-300"
              aria-hidden="true"
            />
            <span>{scopeWarningMessage}</span>
          </div>
        )}

        {/* Delivery Target / Setup Required status bar */}
        <div
          data-testid="slack-delivery-target-bar"
          className="mt-3 flex flex-wrap items-center gap-2 rounded-[8px] border border-[#182032] bg-[#070a12] px-3.5 py-2.5 font-mono text-[11px]"
        >
          {isAlertsEnabled ? (
            <>
              <span className="rounded-[4px] border border-[#00e599]/35 bg-[#00e599]/12 px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.06em] text-[#00e599]">
                DELIVERY TARGET
              </span>
              <span className="font-semibold text-[#f8fafc]">
                {configuredChannelId}
              </span>
              <span className="text-[#94a3b8]">
                ·{" "}
                {selectedChannel
                  ? selectedChannel.is_member
                    ? `Bot is a member of #${selectedChannel.name}`
                    : `Target #${selectedChannel.name} (${selectedChannel.is_private ? "invite bot to deliver private channel alerts" : "ready for dispatch"})`
                  : "Channel ID saved for Slack dispatch"}{" "}
                · {lastVerifiedAt ?? "Ready for verification"}
              </span>
            </>
          ) : (
            <>
              <span className="rounded-[4px] border border-amber-500/40 bg-amber-500/12 px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.06em] text-amber-300">
                SETUP REQUIRED
              </span>
              <span className="text-[#94a3b8]">
                No alert channel selected yet · Choose a channel above to
                activate Slack delivery for {project.name}.
              </span>
            </>
          )}
        </div>
      </section>

      {/* Card 2: GitHub-to-Slack Member Mappings */}
      <section className="rounded-[10px] border border-[#182032] bg-[#0c101b]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#182032] px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2
              id={tableTitleId}
              className="font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-[#cbd5e1]"
            >
              GITHUB-TO-SLACK MEMBER MAPPINGS
            </h2>
            <span
              data-testid="slack-mappings-count-badge"
              className={cn(
                "rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium",
                mappings.length > 0
                  ? "border-[#00e599]/35 bg-[#00e599]/10 text-[#00e599]"
                  : "border-[#243045] bg-[#111827] text-[#94a3b8]",
              )}
            >
              {mappings.length} mapped
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {mappings.length > 0 && (
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-[13px] -translate-y-1/2 text-[#64748b]"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter by GitHub or Slack user..."
                  aria-label="Filter mappings by GitHub or Slack user"
                  data-testid="slack-mappings-search-input"
                  className="h-[32px] w-[220px] rounded-[6px] border border-[#1e2636] bg-[#070a12] pl-8 pr-3 text-[11.5px] text-[#f8fafc] placeholder:text-[#475569] focus:border-[#00e599]/60 focus:outline-none"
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
              data-testid="slack-add-mapping-button"
              className="inline-flex h-[32px] items-center gap-1.5 rounded-[7px] bg-[#00e599] px-3 text-[12px] font-semibold text-[#041016] transition-colors hover:bg-[#19f0a7]"
            >
              <Plus className="size-[13px]" aria-hidden="true" />
              <span>Add Mapping</span>
            </button>
          </div>
        </div>

        {mappingsQuery.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[12.5px] text-[#94a3b8]">
            <Loader2 className="size-[15px] animate-spin text-[#00e599]" />
            <span>Loading GitHub-to-Slack mappings...</span>
          </div>
        ) : mappingsQuery.isError ? (
          <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
            <p className="text-[13px] font-semibold text-[#f87171]">
              Failed to load GitHub-to-Slack mappings
            </p>
            <p className="mt-1 text-[12px] text-[#94a3b8]">
              {extractErrorMessage(
                mappingsQuery.error,
                "Please retry fetching tenant identity mappings.",
              )}
            </p>
            <button
              type="button"
              onClick={() => {
                void mappingsQuery.refetch();
              }}
              className="mt-3 inline-flex h-[32px] items-center gap-1.5 rounded-[7px] border border-[#243045] bg-[#101624] px-3 text-[12px] font-medium text-[#e2e8f0] hover:bg-[#161e30]"
            >
              Retry
            </button>
          </div>
        ) : mappings.length === 0 ? (
          /* State 7F: Empty State */
          <div
            data-testid="slack-mappings-empty-state"
            className="flex flex-col items-center justify-center px-6 py-14 text-center"
          >
            <div className="flex size-[44px] items-center justify-center rounded-[10px] border border-amber-500/40 bg-amber-500/10 text-amber-300">
              <AtSign className="size-[18px]" aria-hidden="true" />
            </div>
            <h3 className="mt-4 text-[14.5px] font-semibold text-[#f8fafc]">
              No GitHub-to-Slack mappings configured yet
            </h3>
            <p className="mt-1.5 max-w-[490px] text-[12px] leading-[1.55] text-[#94a3b8]">
              Map GitHub usernames to Slack members so M.A.N.T.A. can @mention
              the right owners on stale PRs and scope creep alerts. Without a
              mapping, alerts fall back to plain GitHub handles.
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
              data-testid="slack-add-first-mapping-button"
              className="mt-5 inline-flex h-[36px] items-center gap-1.5 rounded-[7px] bg-[#00e599] px-4 text-[12.5px] font-semibold text-[#041016] transition-colors hover:bg-[#19f0a7]"
            >
              <Plus className="size-[14px]" aria-hidden="true" />
              <span>Add First Mapping</span>
            </button>
          </div>
        ) : (
          /* State 7A: Populated Mappings Table */
          <>
            <div
              role="region"
              aria-labelledby={tableTitleId}
              tabIndex={0}
              className="overflow-x-auto focus:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
            >
              <table className="w-full min-w-[660px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[#182032] font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-[#64748b]">
                    <th className="px-5 py-2.5">GITHUB CONTRIBUTOR</th>
                    <th className="px-4 py-2.5">SLACK MEMBER</th>
                    <th className="px-4 py-2.5">STATUS</th>
                    <th className="px-5 py-2.5 text-right">ACTIONS</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#141c2c]">
                  {filteredMappings.length === 0 ? (
                    <tr>
                      <td
                        colSpan={4}
                        className="px-5 py-10 text-center text-[12px] text-[#64748b]"
                      >
                        No mappings match &ldquo;{searchQuery.trim()}&rdquo;.
                      </td>
                    </tr>
                  ) : (
                    filteredMappings.map((mapping, idx) => {
                      const slackProfile = usersById.get(mapping.slack_user_id);
                      const displayLabel =
                        slackProfile?.display_name ||
                        slackProfile?.real_name ||
                        slackProfile?.username ||
                        `Slack User ${mapping.slack_user_id}`;
                      const initials = formatSlackUserInitials(displayLabel);
                      const tone = AVATAR_TONES[idx % AVATAR_TONES.length];

                      return (
                        <tr
                          key={mapping.id}
                          data-testid={`slack-mapping-row-${mapping.github_login}`}
                          className="transition-colors hover:bg-[#101624]/60"
                        >
                          <td className="px-5 py-3.5 align-middle">
                            <div className="font-mono text-[12.5px] font-semibold text-[#f8fafc]">
                              @{mapping.github_login}
                            </div>
                            <div className="mt-0.5 text-[11px] text-[#64748b]">
                              Updated {formatMappingTimestamp(mapping.updated_at)}
                            </div>
                          </td>

                          <td className="px-4 py-3.5 align-middle">
                            <div className="flex items-center gap-3">
                              <div
                                className={cn(
                                  "flex size-[28px] shrink-0 items-center justify-center rounded-full border font-mono text-[10.5px] font-semibold",
                                  tone,
                                )}
                              >
                                {initials}
                              </div>
                              <div className="min-w-0">
                                <div className="truncate text-[12.5px] font-medium text-[#f8fafc]">
                                  {displayLabel}
                                </div>
                                <div className="truncate font-mono text-[10.5px] text-[#64748b]">
                                  {slackProfile?.username
                                    ? `@${slackProfile.username} · ${mapping.slack_user_id}`
                                    : mapping.slack_user_id}
                                </div>
                              </div>
                            </div>
                          </td>

                          <td className="px-4 py-3.5 align-middle">
                            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#00e599]/35 bg-[#00e599]/10 px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[#00e599]">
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
                                data-testid={`edit-mapping-${mapping.github_login}`}
                                className="inline-flex h-[28px] items-center rounded-[6px] border border-[#243045] bg-[#101624] px-2.5 text-[11.5px] font-medium text-[#e2e8f0] transition-colors hover:border-[#334155] hover:bg-[#172034]"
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
                                data-testid={`remove-mapping-${mapping.github_login}`}
                                className="inline-flex h-[28px] items-center rounded-[6px] border border-[#ef4444]/40 bg-[#ef4444]/[0.08] px-2.5 text-[11.5px] font-medium text-[#fca5a5] transition-colors hover:bg-[#ef4444]/20"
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

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#182032] px-5 py-2.5 text-[11px] text-[#64748b]">
              <span>
                Showing {filteredMappings.length} of {mappings.length} mapped{" "}
                {mappings.length === 1 ? "member" : "members"}
              </span>
              <span>
                Mapped members receive direct @mentions
                {selectedChannel ? ` in #${selectedChannel.name}` : ""}
              </span>
            </div>
          </>
        )}
      </section>

      <SlackMappingModal
        open={mappingModalState.open}
        mode={mappingModalState.mode}
        initialMapping={mappingModalState.target}
        existingMappings={mappings}
        slackUsers={users}
        usersScopeWarning={usersQuery.data?.scope_warning}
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

      <RemoveSlackMappingModal
        open={removeModalState.open}
        mapping={removeModalState.target}
        slackUser={
          removeModalState.target
            ? (usersById.get(removeModalState.target.slack_user_id) ?? null)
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
  );
}
