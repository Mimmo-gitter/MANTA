"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { AlertCircle, ArrowLeft, Plus, RefreshCw } from "lucide-react";
import { usePermissions } from "@/hooks/use-permissions";
import {
  useProjectQuery,
  useProjectsQuery,
  useUpdateProjectMutation,
} from "@/hooks/use-projects";
import { isUuid } from "@/lib/projects-api";
import { ArchiveProjectModal } from "@/components/projects/archive-project-modal";
import { LinkedRepositoriesTab } from "@/components/projects/linked-repositories-tab";
import { DeploymentSignalTab } from "@/components/projects/deployment-signal-tab";
import { DiscordAlertsTab } from "@/components/projects/discord-alerts-tab";
import { HealthSourcesTab } from "@/components/projects/health-sources-tab";
import { TeamMembersTab } from "@/components/projects/team-members-tab";
import { SlackAlertsTab } from "@/components/projects/slack-alerts-tab";
import { DiscordMark } from "@/components/integrations/discord-connect-dialog";
import {
  GovernancePageHeader,
  type GovernancePageHelp,
} from "@/components/ui/governance-theme";

type SettingsTabId =
  | "repositories"
  | "deployment-signal"
  | "health-sources"
  | "chat-alerts"
  | "general"
  | "team-members";

type ChatAlertProvider = "slack" | "discord";

const TAB_LABELS: Record<SettingsTabId, string> = {
  repositories: "Linked Repositories",
  "deployment-signal": "Deployment Signal",
  "health-sources": "Health Sources",
  "chat-alerts": "Chat Alerts",
  general: "General Settings",
  "team-members": "Team Members",
};

const TAB_HELP: Record<SettingsTabId, GovernancePageHelp> = {
  repositories: {
    summary:
      "Connect and manage GitHub repositories tracked under this project.",
    points: [
      {
        label: "Webhook Ingestion",
        detail:
          "Linked repositories stream pull request, commit, and deployment activity.",
      },
      {
        label: "SCIP Indexing",
        detail:
          "Repositories connected here automatically appear in Refactoring & Verification.",
      },
    ],
  },
  "deployment-signal": {
    summary:
      "Select the authoritative production deployment signal used to calculate DORA Lead Time and Change Failure Rate.",
    points: [
      {
        label: "Strict Production Boundary",
        detail:
          "Pull request merges are never treated as deployments — only verified production signals count.",
      },
      {
        label: "Three Supported Signals",
        detail:
          "Use GitHub Deployments, ArgoCD webhook, or the Direct Deployment API.",
      },
    ],
  },
  "health-sources": {
    summary:
      "Connect uptime monitors to measure incident duration and Mean Time to Recovery (MTTR).",
    points: [
      {
        label: "HMAC Signing",
        detail:
          "Incoming PASS/FAIL health payloads are verified with X-Health-Signature-256.",
      },
      {
        label: "Incident Sessions",
        detail:
          "Open FAIL probes close automatically when the next PASS probe arrives.",
      },
    ],
  },
  "chat-alerts": {
    summary:
      "Configure Slack or Discord alert channels and map GitHub handles to chat users.",
    points: [
      {
        label: "Channel Routing",
        detail:
          "Choose the destination channel for stale PR nudges, WIP alerts, and risk notifications.",
      },
      {
        label: "Identity Mapping",
        detail:
          "Link GitHub logins to Slack or Discord user IDs for accurate mentions.",
      },
    ],
  },
  general: {
    summary:
      "Manage project name, slug, delivery thresholds, and archive status.",
    points: [
      {
        label: "Thresholds",
        detail:
          "Set SLA review hours, per-developer WIP limit, and stale PR alert windows.",
      },
      {
        label: "Slug Changes",
        detail:
          "Updating the URL slug redirects future links to the new project settings path.",
      },
    ],
  },
  "team-members": {
    summary: "Manage developers assigned to this project and their allocation.",
    points: [
      {
        label: "Project Assignment",
        detail: "Assign active Developers from your workspace to this project.",
      },
      {
        label: "DORA Access",
        detail: "Assigned Developers can access this project's DORA metrics.",
      },
    ],
  },
};

function parseSettingsTab(rawTab: string | null): SettingsTabId {
  if (
    rawTab === "repositories" ||
    rawTab === "deployment-signal" ||
    rawTab === "health-sources" ||
    rawTab === "general" ||
    rawTab === "team-members"
  ) {
    return rawTab;
  }
  if (
    rawTab === "chat-alerts" ||
    rawTab === "slack-alerts" ||
    rawTab === "discord-alerts"
  ) {
    return "chat-alerts";
  }
  return "repositories";
}

function parseChatAlertProvider(
  rawTab: string | null,
  rawProvider: string | null,
): ChatAlertProvider {
  if (rawTab === "discord-alerts" || rawProvider === "discord") {
    return "discord";
  }
  return "slack";
}

function ProjectSettingsContent() {
  const params = useParams<{ slug: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const slugParam = params?.slug ?? "";
  const rawTabParam = searchParams.get("tab");
  const rawProviderParam = searchParams.get("provider");
  const urlTab = parseSettingsTab(rawTabParam);
  const urlProvider = parseChatAlertProvider(rawTabParam, rawProviderParam);
  const { can } = usePermissions();
  const isTenantAdmin = can("MANAGE_WEBHOOK_INTEGRATIONS");

  const [activeTab, setActiveTab] = useState<SettingsTabId>(urlTab);
  const [chatProvider, setChatProvider] =
    useState<ChatAlertProvider>(urlProvider);
  const [linkModalOpen, setLinkModalOpen] = useState(false);
  const [archiveModalOpen, setArchiveModalOpen] = useState(false);

  useEffect(() => {
    setActiveTab(urlTab);
  }, [urlTab]);

  useEffect(() => {
    setChatProvider(urlProvider);
  }, [urlProvider]);

  const handleTabChange = useCallback(
    (nextTab: SettingsTabId) => {
      setActiveTab(nextTab);
      if (slugParam) {
        const nextUrl =
          nextTab === "chat-alerts"
            ? `/projects/${slugParam}/settings?tab=${chatProvider === "discord" ? "discord-alerts" : "slack-alerts"}`
            : `/projects/${slugParam}/settings?tab=${nextTab}`;
        router.replace(nextUrl, {
          scroll: false,
        });
      }
    },
    [chatProvider, router, slugParam],
  );

  const handleChatProviderChange = useCallback(
    (nextProvider: ChatAlertProvider) => {
      setChatProvider(nextProvider);
      if (slugParam) {
        router.replace(
          `/projects/${slugParam}/settings?tab=${nextProvider === "discord" ? "discord-alerts" : "slack-alerts"}`,
          { scroll: false },
        );
      }
    },
    [router, slugParam],
  );

  const projectsQuery = useProjectsQuery();
  const projectFromList = projectsQuery.data?.find(
    (item) => item.slug === slugParam || item.id === slugParam,
  );

  const directQuery = useProjectQuery(
    slugParam,
    !projectFromList && isUuid(slugParam),
  );

  const project = projectFromList || directQuery.data;
  const updateProjectMutation = useUpdateProjectMutation(project?.id ?? "");

  const [formName, setFormName] = useState("");
  const [formSlug, setFormSlug] = useState("");
  const [formDescription, setFormDescription] = useState("");
  const [formSlaHours, setFormSlaHours] = useState("24");
  const [formWipLimit, setFormWipLimit] = useState("5");
  const [formPrStaleHours, setFormPrStaleHours] = useState("48");
  const [formLeadTimeStrategy, setFormLeadTimeStrategy] = useState(
    "feature_branch_root",
  );
  const [saveFeedback, setSaveFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const lastSyncedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!project) return;
    const syncKey = `${project.id}:${project.updated_at}`;
    if (lastSyncedKeyRef.current === syncKey) return;
    lastSyncedKeyRef.current = syncKey;
    setFormName(project.name);
    setFormSlug(project.slug);
    setFormDescription(project.description ?? "");
    setFormSlaHours(String(project.tier_sla_hours));
    setFormWipLimit(String(project.wip_limit_per_dev));
    setFormPrStaleHours(String(project.pr_stale_threshold_hours));
    setFormLeadTimeStrategy(project.lead_time_first_commit_strategy);
    setSaveFeedback(null);
  }, [project]);

  const isLoading =
    projectsQuery.isLoading || (!projectFromList && directQuery.isLoading);
  const error =
    projectsQuery.error || (!projectFromList ? directQuery.error : null);

  if (isLoading) {
    return (
      <div
        className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8"
        data-testid="project-settings-loading"
      >
        <div className="h-[72px] animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
        <div className="h-[52px] animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
        <div className="h-[280px] animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8">
        <div
          role="alert"
          className="flex flex-col items-center justify-center rounded-xl border border-[#f87171]/35 bg-[#111522] px-6 py-12 text-center"
        >
          <AlertCircle className="size-6 text-[#f87171]" aria-hidden="true" />
          <h1 className="mt-3 text-base font-semibold text-[#e2e8f0]">
            Failed to load project settings
          </h1>
          <p className="mt-1.5 max-w-[440px] text-xs text-[#929bad]">
            {error instanceof Error ? error.message : "Unexpected API error."}
          </p>
          <div className="mt-4 flex items-center gap-2">
            <Link
              href="/projects"
              className="inline-flex h-[34px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-medium text-[#cbd5e1] hover:border-[#3b455e]"
            >
              <ArrowLeft className="size-[13px]" aria-hidden="true" />
              <span>Back to Projects</span>
            </Link>
            <button
              type="button"
              onClick={() => {
                projectsQuery.refetch();
                if (isUuid(slugParam)) directQuery.refetch();
              }}
              className="inline-flex h-[34px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-3.5 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
            >
              <RefreshCw className="size-[13px]" aria-hidden="true" />
              <span>Retry</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8">
        <div
          data-testid="project-not-found"
          className="flex flex-col items-center justify-center rounded-xl border border-[#292e3d] bg-[#111522] px-6 py-14 text-center"
        >
          <h1 className="text-lg font-semibold text-[#e2e8f0]">
            Project not found
          </h1>
          <p className="mt-1.5 max-w-[420px] text-xs text-[#929bad]">
            No project matching &ldquo;{slugParam}&rdquo; exists in this
            workspace.
          </p>
          <Link
            href="/projects"
            className="mt-4 inline-flex h-[36px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] hover:bg-[#2aebb0]"
          >
            <ArrowLeft className="size-[13px]" aria-hidden="true" />
            <span>Back to Projects</span>
          </Link>
        </div>
      </div>
    );
  }

  const handleSaveGeneral = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project || !isTenantAdmin) return;
    setSaveFeedback(null);

    const trimmedName = formName.trim();
    const trimmedSlug = formSlug.trim();
    const parsedSla = Number.parseInt(formSlaHours, 10);
    const parsedWip = Number.parseInt(formWipLimit, 10);
    const parsedStale = Number.parseInt(formPrStaleHours, 10);

    if (!trimmedName || !trimmedSlug) {
      setSaveFeedback({
        type: "error",
        message: "Project name and slug are required.",
      });
      return;
    }

    if (
      Number.isNaN(parsedSla) ||
      parsedSla < 1 ||
      parsedSla > 720 ||
      Number.isNaN(parsedWip) ||
      parsedWip < 1 ||
      parsedWip > 50 ||
      Number.isNaN(parsedStale) ||
      parsedStale < 1 ||
      parsedStale > 720
    ) {
      setSaveFeedback({
        type: "error",
        message:
          "Thresholds must stay within valid ranges (SLA 1-720h, WIP 1-50, PR stale 1-720h).",
      });
      return;
    }

    try {
      const updated = await updateProjectMutation.mutateAsync({
        name: trimmedName,
        slug: trimmedSlug,
        description: formDescription.trim() || null,
        tier_sla_hours: parsedSla,
        wip_limit_per_dev: parsedWip,
        pr_stale_threshold_hours: parsedStale,
        lead_time_first_commit_strategy:
          formLeadTimeStrategy.trim() || "feature_branch_root",
      });
      setSaveFeedback({
        type: "success",
        message: "Project metadata and engineering thresholds saved.",
      });
      if (updated.slug !== slugParam) {
        router.replace(`/projects/${updated.slug}/settings?tab=general`);
      }
    } catch (err: unknown) {
      setSaveFeedback({
        type: "error",
        message:
          err instanceof Error
            ? err.message
            : "Failed to save project settings.",
      });
    }
  };

  return (
    <div className="min-h-full w-full min-w-0 space-y-6 p-4 sm:p-6 lg:p-8">
      <GovernancePageHeader
        breadcrumbLabel="Project Settings Breadcrumb"
        breadcrumbs={[
          { label: "Workspace" },
          { label: "Projects", href: "/projects" },
          { label: project.name },
          { label: `Settings (${TAB_LABELS[activeTab]})` },
        ]}
        title={`${project.name} · Settings`}
        help={TAB_HELP[activeTab]}
        helpTitle={`${project.name} · Settings`}
        action={
          activeTab === "repositories" ? (
            <button
              type="button"
              onClick={() => setLinkModalOpen(true)}
              disabled={!isTenantAdmin}
              aria-disabled={!isTenantAdmin}
              title={
                !isTenantAdmin
                  ? "Only Tenant Administrators can link GitHub repositories"
                  : "Link GitHub repositories to this project"
              }
              data-testid="header-link-repositories-button"
              className="inline-flex h-[40px] shrink-0 items-center justify-center gap-2 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f131d] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Plus className="size-4" aria-hidden="true" />
              <span>Link Repositories</span>
            </button>
          ) : undefined
        }
      />

      {/* Tab Strip */}
      <div
        role="tablist"
        aria-label="Project Settings Sections"
        className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[#292e3d] bg-[#111522] p-1.5"
      >
        {(
          [
            {
              id: "repositories",
              label: `Linked Repositories (${project.repositories.length})`,
            },
            { id: "deployment-signal", label: "Deployment Signal" },
            { id: "health-sources", label: "Health Sources" },
            { id: "chat-alerts", label: "Chat Alerts" },
            { id: "general", label: "General Settings" },
            { id: "team-members", label: "Team Members" },
          ] as const
        ).map((tab) => {
          const isSelected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => handleTabChange(tab.id)}
              data-testid={
                tab.id === "chat-alerts"
                  ? "project-tab-slack-alerts"
                  : `project-tab-${tab.id}`
              }
              className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-[0.8125rem] font-medium transition-colors ${
                isSelected
                  ? "border-[#00e599]/35 bg-[#1d2230] text-[#00e599]"
                  : "border-transparent text-[#9ba3b5] hover:bg-[#191e2b] hover:text-[#e2e8f0]"
              }`}
            >
              <span>{tab.label}</span>
              {isSelected && (
                <span className="rounded border border-[#103c32] bg-[#103c32] px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.5px] text-[#00e599]">
                  Active
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Tab Panels */}
      {activeTab === "repositories" && (
        <LinkedRepositoriesTab
          project={project}
          linkModalOpen={linkModalOpen}
          onOpenLinkModal={() => setLinkModalOpen(true)}
          onCloseLinkModal={() => setLinkModalOpen(false)}
          onOpenDeploymentSignal={() => handleTabChange("deployment-signal")}
        />
      )}

      {activeTab === "deployment-signal" && (
        <DeploymentSignalTab project={project} />
      )}

      {activeTab === "health-sources" && <HealthSourcesTab project={project} />}

      {activeTab === "team-members" && (
        <TeamMembersTab projectId={project.id} isTenantAdmin={isTenantAdmin} />
      )}
      {activeTab === "chat-alerts" && (
        <div className="space-y-3" data-testid="chat-alerts-workspace">
          <div
            role="tablist"
            aria-label="Chat Alert Provider"
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#292e3d] bg-[#111522] p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={chatProvider === "slack"}
              onClick={() => handleChatProviderChange("slack")}
              data-testid="chat-alerts-provider-slack"
              className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-1.5 text-[0.78125rem] font-semibold transition-colors ${
                chatProvider === "slack"
                  ? "border-[#00e599]/35 bg-[#1d2230] text-[#00e599]"
                  : "border-transparent text-[#9ba3b5] hover:bg-[#191e2b] hover:text-[#e2e8f0]"
              }`}
            >
              <svg
                viewBox="0 0 24 24"
                aria-hidden="true"
                className="size-[14px]"
                fill="none"
              >
                <rect x="8" y="2" width="4" height="9" rx="2" fill="#36C5F0" />
                <rect x="2" y="8" width="9" height="4" rx="2" fill="#36C5F0" />
                <rect x="12" y="2" width="4" height="9" rx="2" fill="#2EB67D" />
                <rect x="13" y="8" width="9" height="4" rx="2" fill="#2EB67D" />
                <rect
                  x="12"
                  y="13"
                  width="4"
                  height="9"
                  rx="2"
                  fill="#ECB22E"
                />
                <rect
                  x="13"
                  y="12"
                  width="9"
                  height="4"
                  rx="2"
                  fill="#ECB22E"
                />
                <rect x="8" y="13" width="4" height="9" rx="2" fill="#E01E5A" />
                <rect x="2" y="12" width="9" height="4" rx="2" fill="#E01E5A" />
              </svg>
              <span>Slack</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={chatProvider === "discord"}
              onClick={() => handleChatProviderChange("discord")}
              data-testid="chat-alerts-provider-discord"
              className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-1.5 text-[0.78125rem] font-semibold transition-colors ${
                chatProvider === "discord"
                  ? "border-[#00e599]/35 bg-[#1d2230] text-[#00e599]"
                  : "border-transparent text-[#9ba3b5] hover:bg-[#191e2b] hover:text-[#e2e8f0]"
              }`}
            >
              <DiscordMark className="size-[14px]" />
              <span>Discord</span>
            </button>
          </div>

          {chatProvider === "slack" ? (
            <SlackAlertsTab project={project} />
          ) : (
            <DiscordAlertsTab project={project} />
          )}
        </div>
      )}

      {activeTab === "general" && (
        <form
          onSubmit={handleSaveGeneral}
          data-testid="general-settings-panel"
          className="overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]"
        >
          <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
            <h2 className="text-base font-semibold text-[#e2e8f0]">
              Project Configuration Overview
            </h2>
          </div>

          <div className="space-y-4 p-5">
            {saveFeedback && (
              <div
                role={saveFeedback.type === "error" ? "alert" : "status"}
                className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                  saveFeedback.type === "error"
                    ? "border-[#f87171]/40 bg-[#f87171]/10 text-[#fca5a5]"
                    : "border-[#00e599]/40 bg-[#103c32] text-[#00e599]"
                }`}
              >
                {saveFeedback.message}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <label className="block rounded-lg border border-[#252d3d] bg-[#191e2b] p-3.5">
                <span className="font-mono text-[0.6875rem] uppercase tracking-[0.08em] text-[#929bad]">
                  Project Name
                </span>
                <input
                  type="text"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  disabled={!isTenantAdmin}
                  className="mt-1.5 w-full rounded-md border border-[#252d3d] border-solid bg-[#0e121e] px-2.5 py-1.5 text-[0.8125rem] font-medium text-[#e1e6f0] shadow-none outline-none focus:border-[#00e599] focus:ring-0 disabled:opacity-60"
                />
              </label>

              <label className="block rounded-lg border border-[#252d3d] bg-[#191e2b] p-3.5">
                <span className="font-mono text-[0.6875rem] uppercase tracking-[0.08em] text-[#929bad]">
                  URL Slug
                </span>
                <input
                  type="text"
                  value={formSlug}
                  onChange={(e) => setFormSlug(e.target.value)}
                  disabled={!isTenantAdmin}
                  className="mt-1.5 w-full rounded-md border border-[#252d3d] border-solid bg-[#0e121e] px-2.5 py-1.5 font-mono text-xs text-[#00e599] shadow-none outline-none focus:border-[#00e599] focus:ring-0 disabled:opacity-60"
                />
              </label>

              <label className="block rounded-lg border border-[#252d3d] bg-[#191e2b] p-3.5">
                <span className="font-mono text-[0.6875rem] uppercase tracking-[0.08em] text-[#929bad]">
                  Tier SLA Hours
                </span>
                <input
                  type="number"
                  min={1}
                  max={720}
                  value={formSlaHours}
                  onChange={(e) => setFormSlaHours(e.target.value)}
                  disabled={!isTenantAdmin}
                  className="mt-1.5 w-full rounded-md border border-[#252d3d] border-solid bg-[#0e121e] px-2.5 py-1.5 font-mono text-xs text-[#e2e8f0] shadow-none outline-none focus:border-[#00e599] focus:ring-0 disabled:opacity-60"
                />
              </label>

              <label className="block rounded-lg border border-[#252d3d] bg-[#191e2b] p-3.5">
                <span className="font-mono text-[0.6875rem] uppercase tracking-[0.08em] text-[#929bad]">
                  WIP Limit / Developer
                </span>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={formWipLimit}
                  onChange={(e) => setFormWipLimit(e.target.value)}
                  disabled={!isTenantAdmin}
                  className="mt-1.5 w-full rounded-md border border-[#252d3d] border-solid bg-[#0e121e] px-2.5 py-1.5 font-mono text-xs text-[#e2e8f0] shadow-none outline-none focus:border-[#00e599] focus:ring-0 disabled:opacity-60"
                />
              </label>

              <label className="block rounded-lg border border-[#252d3d] bg-[#191e2b] p-3.5">
                <span className="font-mono text-[0.6875rem] uppercase tracking-[0.08em] text-[#929bad]">
                  PR Stale Threshold (Hours)
                </span>
                <input
                  type="number"
                  min={1}
                  max={720}
                  value={formPrStaleHours}
                  onChange={(e) => setFormPrStaleHours(e.target.value)}
                  disabled={!isTenantAdmin}
                  className="mt-1.5 w-full rounded-md border border-[#252d3d] border-solid bg-[#0e121e] px-2.5 py-1.5 font-mono text-xs text-[#e2e8f0] shadow-none outline-none focus:border-[#00e599] focus:ring-0 disabled:opacity-60"
                />
              </label>

              <label className="block rounded-lg border border-[#252d3d] bg-[#191e2b] p-3.5">
                <span className="font-mono text-[0.6875rem] uppercase tracking-[0.08em] text-[#929bad]">
                  Lead Time First-Commit Strategy
                </span>
                <select
                  value={formLeadTimeStrategy}
                  onChange={(e) => setFormLeadTimeStrategy(e.target.value)}
                  disabled={!isTenantAdmin}
                  className="mt-1.5 w-full rounded-md border border-[#252d3d] border-solid bg-[#0e121e] px-2.5 py-1.5 font-mono text-xs text-[#e2e8f0] shadow-none outline-none focus:border-[#00e599] focus:ring-0 disabled:opacity-60"
                >
                  <option value="feature_branch_root">
                    feature_branch_root (Feature branch root)
                  </option>
                  <option value="earliest_commit">
                    earliest_commit (Earliest commit in PR)
                  </option>
                  <option value="pr_created_at">
                    pr_created_at (PR created timestamp)
                  </option>
                  {formLeadTimeStrategy &&
                    ![
                      "feature_branch_root",
                      "earliest_commit",
                      "pr_created_at",
                    ].includes(formLeadTimeStrategy) && (
                      <option value={formLeadTimeStrategy}>
                        {formLeadTimeStrategy}
                      </option>
                    )}
                </select>
              </label>

              <label className="block rounded-lg border border-[#252d3d] bg-[#191e2b] p-3.5 sm:col-span-2 lg:col-span-3">
                <span className="font-mono text-[0.6875rem] uppercase tracking-[0.08em] text-[#929bad]">
                  Description
                </span>
                <textarea
                  rows={2}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  disabled={!isTenantAdmin}
                  placeholder="Describe this project's service ownership, delivery scope, and SLA expectations..."
                  className="mt-1.5 w-full rounded-md border border-[#252d3d] border-solid bg-[#0e121e] px-2.5 py-1.5 text-xs text-[#cbd5e1] shadow-none outline-none focus:border-[#00e599] focus:ring-0 disabled:opacity-60"
                />
              </label>

              <div className="rounded-lg border border-[#252d3d] bg-[#0e121e] p-3.5 sm:col-span-2 lg:col-span-3">
                <div className="font-mono text-[0.6875rem] uppercase tracking-[0.08em] text-[#929bad]">
                  Project UUID
                </div>
                <div className="mt-1 font-mono text-xs text-[#36d5df]">
                  {project.id}
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#292e3d] bg-[#0e121e] px-5 py-3">
            {!isTenantAdmin ? (
              <span className="text-[0.6875rem] text-[#929bad]">
                Only Tenant Administrators can edit or archive projects.
              </span>
            ) : (
              <span />
            )}

            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={!isTenantAdmin || updateProjectMutation.isPending}
                data-testid="general-save-button"
                className="h-[34px] rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] disabled:cursor-not-allowed disabled:opacity-55"
              >
                {updateProjectMutation.isPending ? "Saving..." : "Save Changes"}
              </button>
              <button
                type="button"
                disabled={!isTenantAdmin || !project.is_active}
                onClick={() => setArchiveModalOpen(true)}
                data-testid="general-archive-button"
                className="h-[34px] rounded-lg border border-[#f87171]/40 bg-[#f87171]/15 px-4 text-xs font-medium text-[#fca5a5] transition-colors hover:bg-[#f87171]/25 disabled:cursor-not-allowed disabled:opacity-55"
              >
                {!project.is_active ? "Archived" : "Archive Project"}
              </button>
            </div>
          </div>
        </form>
      )}

      <ArchiveProjectModal
        open={archiveModalOpen}
        onClose={() => setArchiveModalOpen(false)}
        project={project}
        onArchived={() => {
          router.push("/projects");
        }}
      />
    </div>
  );
}

export default function ProjectSettingsPage() {
  return (
    <Suspense fallback={null}>
      <ProjectSettingsContent />
    </Suspense>
  );
}
