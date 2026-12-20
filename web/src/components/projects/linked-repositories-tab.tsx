"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  GitBranch,
  Link2,
  Lock,
  Plus,
  Search,
  Unlink2,
  X,
} from "lucide-react";
import { GOVERNANCE_TONE_STYLES } from "@/components/ui/governance-theme";
import { getIntegrations } from "@/lib/integrations-api";
import { formatRelativeTime } from "@/lib/projects-api";
import { usePermissions } from "@/hooks/use-permissions";
import { getPrimaryRoleLabel } from "@/lib/permissions";
import type { Integration } from "@/types/integration";
import type { ProjectItem, RepositoryItem } from "@/types/project";
import { LinkRepositoriesModal } from "@/components/projects/link-repositories-modal";
import { UnlinkRepositoryModal } from "@/components/projects/unlink-repository-modal";
import { cn } from "@/lib/utils";

interface LinkedRepositoriesTabProps {
  project: ProjectItem;
  linkModalOpen: boolean;
  onOpenLinkModal: () => void;
  onCloseLinkModal: () => void;
  onOpenDeploymentSignal?: () => void;
}

const PAGE_SIZE = 5;

function getRepoInitials(fullName: string): string {
  const parts = fullName.split("/");
  const target = parts[parts.length - 1] || fullName;
  const words = target.split(/[-_.]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return target.slice(0, 2).toUpperCase();
}

export function LinkedRepositoriesTab({
  project,
  linkModalOpen,
  onOpenLinkModal,
  onCloseLinkModal,
  onOpenDeploymentSignal,
}: LinkedRepositoriesTabProps) {
  const { can, roles } = usePermissions();
  const isTenantAdmin = can("MANAGE_WEBHOOK_INTEGRATIONS");
  const roleLabel = getPrimaryRoleLabel(roles);
  const searchInputId = useId();

  const [repoSearch, setRepoSearch] = useState("");
  const [orgMenuOpen, setOrgMenuOpen] = useState(false);
  const orgMenuRef = useRef<HTMLDivElement>(null);
  const orgTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!orgMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (
        orgMenuRef.current &&
        !orgMenuRef.current.contains(event.target as Node)
      ) {
        setOrgMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOrgMenuOpen(false);
        orgTriggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [orgMenuOpen]);
  const [selectedIntegrationId, setSelectedIntegrationId] = useState("");
  const [page, setPage] = useState(1);
  const [unlinkTarget, setUnlinkTarget] = useState<RepositoryItem | null>(null);
  const [recentlyLinkedNames, setRecentlyLinkedNames] = useState<Set<string>>(
    () => new Set(),
  );
  const [toastState, setToastState] = useState<{
    title: string;
    subtitle?: string;
    showSignalLink?: boolean;
  } | null>(null);

  const integrationsQuery = useQuery<Integration[]>({
    queryKey: ["integrations"],
    queryFn: getIntegrations,
    enabled: isTenantAdmin,
    retry: 1,
    staleTime: 30_000,
  });

  const githubIntegrations = useMemo(
    () =>
      (integrationsQuery.data ?? []).filter(
        (integration) => integration.provider === "github",
      ),
    [integrationsQuery.data],
  );

  const activeGitHubIntegrations = useMemo(
    () => githubIntegrations.filter((item) => item.is_active),
    [githubIntegrations],
  );

  const selectedIntegration = useMemo(() => {
    if (selectedIntegrationId) {
      return githubIntegrations.find((i) => i.id === selectedIntegrationId);
    }
    return activeGitHubIntegrations[0] || githubIntegrations[0];
  }, [activeGitHubIntegrations, githubIntegrations, selectedIntegrationId]);

  useEffect(() => {
    if (!toastState) return;
    const timer = window.setTimeout(() => setToastState(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toastState]);

  const filteredRepos = useMemo(() => {
    const query = repoSearch.trim().toLowerCase();
    return project.repositories.filter((repo) => {
      const matchesQuery =
        !query ||
        repo.full_name.toLowerCase().includes(query) ||
        repo.default_branch.toLowerCase().includes(query);
      const matchesOrg =
        !selectedIntegrationId ||
        repo.integration_id === null ||
        repo.integration_id === selectedIntegrationId;
      return matchesQuery && matchesOrg;
    });
  }, [project.repositories, repoSearch, selectedIntegrationId]);

  const totalPages = Math.max(1, Math.ceil(filteredRepos.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const paginatedRepos = filteredRepos.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE,
  );

  const showNoGitHubState =
    isTenantAdmin &&
    !integrationsQuery.isLoading &&
    !integrationsQuery.isError &&
    activeGitHubIntegrations.length === 0 &&
    project.repositories.length === 0;

  const activeOrgLabel = selectedIntegration
    ? `GitHub: ${
        selectedIntegration.external_account_id ||
        selectedIntegration.id.slice(0, 8)
      }`
    : isTenantAdmin && activeGitHubIntegrations.length === 0
      ? "GitHub: Not connected"
      : "GitHub App";

  const copyRepoName = async (fullName: string) => {
    try {
      await navigator.clipboard.writeText(`https://github.com/${fullName}`);
      setToastState({
        title: "GitHub URL copied",
        subtitle: `https://github.com/${fullName}`,
      });
    } catch {
      setToastState({
        title: "Repository URL",
        subtitle: `https://github.com/${fullName}`,
      });
    }
  };

  return (
    <div className="space-y-[16px]">
      {!isTenantAdmin && (
        <div
          role="status"
          data-testid="repos-readonly-banner"
          className="flex flex-wrap items-center gap-[10px] rounded-[10px] border border-[#f59e0b]/40 bg-[#f59e0b]/10 px-[14px] py-[10px] text-[0.75rem] text-[#fcd34d]"
        >
          <span className="rounded-[4px] border border-[#f59e0b]/50 bg-[#f59e0b]/15 px-[7px] py-[2px] font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.5px] text-[#fbbf24]">
            Read-Only
          </span>
          <span className="rounded-[4px] border border-[#334155] bg-[#0f131d] px-[7px] py-[2px] font-mono text-[0.6875rem] uppercase text-[#cbd5e1]">
            Role: {roleLabel}
          </span>
          <span className="text-[#fde68a]">
            Only Tenant Administrators can link or unlink GitHub repositories.
          </span>
        </div>
      )}

      {/* Status Summary Bar */}
      <div
        className="flex flex-wrap items-center gap-x-[18px] gap-y-[6px] rounded-xl border border-[#1e293b] px-5 py-3 font-mono text-xs"
        style={{
          background: showNoGitHubState
            ? GOVERNANCE_TONE_STYLES.amber.cardBackground
            : GOVERNANCE_TONE_STYLES.slate.cardBackground,
        }}
      >
        <span className="font-semibold text-[#e2e8f0]">
          Repositories: {project.repositories.length} linked
        </span>
        <span className="text-[#566176]" aria-hidden="true">
          ·
        </span>
        {isTenantAdmin && integrationsQuery.isError ? (
          <span className="text-[#f87171]">
            Could not verify GitHub integrations (you can still paste a repo URL)
          </span>
        ) : showNoGitHubState ? (
          <span className="text-[#f59e0b]">GitHub: Not connected</span>
        ) : (
          <span className="text-[#00e599]">
            GitHub App:{" "}
            {selectedIntegration?.external_account_id || "Connected"}
          </span>
        )}
        <span className="text-[#566176]" aria-hidden="true">
          ·
        </span>
        <span className="text-[#9ba3b5]">
          {showNoGitHubState
            ? "Setup required"
            : `${project.repositories.filter((r) => r.is_private).length} private · ${project.repositories.filter((r) => !r.is_private).length} public`}
        </span>
      </div>

      {/* Main Card */}
      <div className="overflow-visible rounded-xl border border-[#292e3d] bg-[#111522]">
        {/* Toolbar */}
        <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-3 rounded-t-xl border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
          <div className="flex items-center gap-2.5">
            <GitBranch className="h-5 w-5 text-[#39d5e0]" aria-hidden="true" />
            <h2 className="text-base font-semibold text-[#e2e8f0]">
              Linked Repositories
            </h2>
            <span className="rounded border border-[#103c32] bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-[#00e599]">
              {filteredRepos.length}
            </span>
          </div>

          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <div className="relative w-full sm:w-auto">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-[13px] -translate-y-1/2 text-[#929bad]"
                aria-hidden="true"
              />
              <label htmlFor={searchInputId} className="sr-only">
                Filter linked repositories
              </label>
              <input
                id={searchInputId}
                type="text"
                value={repoSearch}
                onChange={(e) => {
                  setRepoSearch(e.target.value);
                  setPage(1);
                }}
                placeholder="Filter linked repositories..."
                className="h-[32px] w-full rounded-lg border border-[#252d3d] border-solid bg-[#0e121e] pl-[30px] pr-2.5 text-xs text-[#e1e6f0] shadow-none placeholder:text-[#69778f] focus:border-[#00e599] focus:outline-none focus:ring-0 sm:w-[210px]"
                data-testid="filter-linked-repos-input"
              />
            </div>

            {isTenantAdmin && (
              <div ref={orgMenuRef} className="relative">
                <button
                  ref={orgTriggerRef}
                  type="button"
                  onClick={() => setOrgMenuOpen((prev) => !prev)}
                  aria-expanded={orgMenuOpen}
                  aria-haspopup="menu"
                  className="inline-flex h-[32px] max-w-full items-center gap-2 rounded-lg border border-[#252d3d] bg-[#0e121e] px-2.5 font-mono text-[0.6875rem] text-[#cbd5e1] transition-colors hover:border-[#39d5e0]/50"
                  data-testid="github-org-filter-trigger"
                >
                  <span className="truncate">{activeOrgLabel}</span>
                  <ChevronDown className="size-[12px] shrink-0" aria-hidden="true" />
                </button>
                {orgMenuOpen && (
                  <div
                    role="menu"
                    className="absolute left-0 top-[calc(100%+6px)] z-30 w-[min(260px,calc(100vw-24px))] rounded-xl border border-[#292e3d] bg-[#1d2230] p-1.5 shadow-xl sm:left-auto sm:right-0"
                  >
                    <div className="px-2 py-1 font-mono text-[0.6875rem] uppercase tracking-[0.6px] text-[#929bad]">
                      GitHub Integration (Org)
                    </div>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setSelectedIntegrationId("");
                        setOrgMenuOpen(false);
                        setPage(1);
                      }}
                      className={`mt-0.5 flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left font-mono text-[0.6875rem] ${
                        !selectedIntegrationId
                          ? "bg-[#103c32] text-[#00e599]"
                          : "text-[#cbd5e1] hover:bg-white/[0.06]"
                      }`}
                    >
                      <span>All GitHub integrations</span>
                      <span>{project.repositories.length}</span>
                    </button>
                    {githubIntegrations.map((integration) => (
                      <button
                        key={integration.id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setSelectedIntegrationId(integration.id);
                          setOrgMenuOpen(false);
                          setPage(1);
                        }}
                        className={`mt-0.5 flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left font-mono text-[0.6875rem] ${
                          selectedIntegrationId === integration.id
                            ? "bg-[#103c32] text-[#00e599]"
                            : "text-[#cbd5e1] hover:bg-white/[0.06]"
                        }`}
                      >
                        <span className="truncate">
                          {integration.external_account_id ||
                            `GitHub (${integration.id.slice(0, 8)})`}
                        </span>
                        <span className="text-[0.6875rem] text-[#929bad]">
                          {integration.is_active ? "Active" : "Inactive"}
                        </span>
                      </button>
                    ))}
                    <div className="mt-1.5 border-t border-[#292e3d] pt-1.5">
                      <Link
                        href="/integrations"
                        onClick={() => setOrgMenuOpen(false)}
                        className="flex items-center justify-between rounded-md px-2 py-1.5 font-mono text-[0.6875rem] text-[#f4bd58] hover:bg-white/[0.06]"
                      >
                        <span>Manage GitHub Integrations</span>
                        <ArrowRight className="size-[12px]" aria-hidden="true" />
                      </Link>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Body */}
        {showNoGitHubState ? (
          <div className="p-6">
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[#292e3d] bg-[#0e121e] px-6 py-11 text-center">
              <div className="flex size-11 items-center justify-center rounded-xl border border-[#103c32] bg-[#103c32] text-[#00e599]">
                <Link2 className="size-5" aria-hidden="true" />
              </div>
              <h3 className="mt-3.5 text-base font-semibold text-[#e0e4ef]">
                No GitHub integration connected
              </h3>
              <p className="mt-1.5 max-w-[460px] text-xs leading-5 text-[#8998b0]">
                To link repositories to {project.name}, first connect your GitHub
                organization in Workspace Integrations.
              </p>
              {isTenantAdmin ? (
                <Link
                  href="/integrations"
                  data-testid="connect-github-integration-cta"
                  className="mt-4 inline-flex h-[36px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
                >
                  <span>Connect GitHub Integration</span>
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              ) : (
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  title="Only Tenant Administrators can manage workspace integrations"
                  className="mt-4 inline-flex h-[36px] cursor-not-allowed items-center gap-1.5 rounded-lg bg-[#16d99b]/40 px-4 text-xs font-semibold text-[#071b17] opacity-60"
                >
                  <span>Connect GitHub Integration</span>
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        ) : project.repositories.length === 0 ? (
          <div className="p-6">
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[#292e3d] bg-[#0e121e] px-6 py-10 text-center">
              <div className="flex size-11 items-center justify-center rounded-xl border border-[#103c32] bg-[#103c32] text-[#00e599]">
                <GitBranch className="size-[18px]" aria-hidden="true" />
              </div>
              <h3 className="mt-3.5 text-base font-semibold text-[#e0e4ef]">
                No repositories linked to {project.name} yet
              </h3>
              <p className="mt-1.5 max-w-[440px] text-xs leading-5 text-[#8998b0]">
                Link GitHub repositories to enable pull request cycle time, commit
                attribution, and deployment event ingestion.
              </p>
              <button
                type="button"
                onClick={onOpenLinkModal}
                disabled={!isTenantAdmin}
                aria-disabled={!isTenantAdmin}
                title={
                  !isTenantAdmin
                    ? "Only Tenant Administrators can link repositories"
                    : undefined
                }
                data-testid="empty-link-repositories-button"
                className="mt-4 inline-flex h-[36px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>Link Repositories</span>
              </button>
            </div>
          </div>
        ) : filteredRepos.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-5 py-10 text-center">
            <AlertCircle
              className="size-5 text-[#929bad]"
              aria-hidden="true"
            />
            <p className="mt-2 text-[0.8125rem] font-medium text-[#e2e8f0]">
              No repositories match &ldquo;{repoSearch}&rdquo;
            </p>
            <button
              type="button"
              onClick={() => {
                setRepoSearch("");
                setSelectedIntegrationId("");
              }}
              className="mt-2.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3 py-1.5 text-[0.6875rem] font-medium text-[#cbd5e1] hover:border-[#3b455e]"
            >
              Reset filters
            </button>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <caption className="sr-only">
                  Linked GitHub repositories for {project.name}
                </caption>
                <thead>
                  <tr className="border-b border-[#292e3d] bg-[#0e121e] font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.14em] text-[#929bad]">
                    <th scope="col" className="px-5 py-3.5">
                      Repository (GitHub)
                    </th>
                    <th scope="col" className="px-4 py-3.5">
                      Default Branch &amp; Visibility
                    </th>
                    <th scope="col" className="px-4 py-3.5">
                      Added
                    </th>
                    <th scope="col" className="px-5 py-3.5 text-right">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#252d3d]/70">
                  {paginatedRepos.map((repo, idx) => {
                    const isJustLinked = recentlyLinkedNames.has(
                      repo.full_name.toLowerCase(),
                    );
                    return (
                    <tr
                      key={repo.id}
                      data-testid={`linked-repo-row-${repo.full_name}`}
                      className={cn(
                        "bg-[#191e2b]/65 transition-colors hover:bg-[#202636]",
                        isJustLinked && "bg-[#103c32]/30",
                      )}
                    >
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-3">
                          <div
                            className={cn(
                              "flex size-8 shrink-0 items-center justify-center rounded-lg border font-mono text-[0.6875rem] font-semibold",
                              isJustLinked
                                ? "border-[#103c32] bg-[#103c32] text-[#00e599]"
                                : "border-[#16444c] bg-[#12313a] text-[#40dce5]",
                            )}
                          >
                            {getRepoInitials(repo.full_name)}
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-mono text-[0.8125rem] font-medium text-[#e1e6f0]">
                                {repo.full_name}
                              </span>
                              {isJustLinked && (
                                <span
                                  data-testid={`just-linked-badge-${repo.full_name}`}
                                  className="rounded border border-[#103c32] bg-[#103c32] px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.5px] text-[#00e599]"
                                >
                                  Just Linked · just now
                                </span>
                              )}
                              {safePage === 1 && idx === 0 && !isJustLinked && (
                                <span className="rounded border border-[#293651] bg-[#182033] px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.5px] text-[#cbd5e1]">
                                  Primary
                                </span>
                              )}
                            </div>
                            <a
                              href={`https://github.com/${repo.full_name}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 font-mono text-[0.6875rem] text-[#929bad] hover:text-[#36d5df]"
                            >
                              <span>github.com/{repo.full_name}</span>
                              <ExternalLink
                                className="size-[10px]"
                                aria-hidden="true"
                              />
                            </a>
                          </div>
                        </div>
                      </td>

                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center gap-1.5 rounded border border-[#16444c] bg-[#12313a] px-2 py-1 font-mono text-[0.6875rem] text-[#40dce5]">
                            <GitBranch className="size-[11px]" aria-hidden="true" />
                            <span>{repo.default_branch}</span>
                          </span>
                          <span className="inline-flex items-center gap-1 rounded border border-[#293651] bg-[#182033] px-2 py-1 font-mono text-[0.6875rem] text-[#9aa8bf]">
                            {repo.is_private && (
                              <Lock className="size-[10px]" aria-hidden="true" />
                            )}
                            <span>{repo.is_private ? "Private" : "Public"}</span>
                          </span>
                        </div>
                      </td>

                      <td className="px-4 py-3.5">
                        <span className="font-mono text-[0.6875rem] text-[#929bad]">
                          {isJustLinked ? "just now" : formatRelativeTime(repo.created_at)}
                        </span>
                      </td>

                      <td className="px-5 py-3.5">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => copyRepoName(repo.full_name)}
                            aria-label={`Copy GitHub URL for ${repo.full_name}`}
                            title="Copy repository URL"
                            className="inline-flex h-[30px] items-center justify-center rounded-md border border-[#292e3d] bg-[#1d2230] px-2 text-[#929bad] transition-colors hover:border-[#3b455e] hover:text-white"
                          >
                            <Copy className="size-[12px]" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setUnlinkTarget(repo)}
                            disabled={!isTenantAdmin}
                            aria-disabled={!isTenantAdmin}
                            title={
                              !isTenantAdmin
                                ? "Only Tenant Administrators can unlink repositories"
                                : `Unlink ${repo.full_name}`
                            }
                            data-testid={`unlink-repo-button-${repo.full_name}`}
                            className="inline-flex h-[30px] items-center gap-1 rounded-md border border-[#292e3d] bg-[#1d2230] px-2.5 text-[0.6875rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#f87171]/50 hover:text-[#fca5a5] disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            <Unlink2 className="size-[12px]" aria-hidden="true" />
                            <span>Unlink</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-2 rounded-b-xl border-t border-[#292e3d] bg-[#0e121e] px-5 py-3 text-[0.6875rem] text-[#929bad]">
              <span>
                Showing {(safePage - 1) * PAGE_SIZE + 1}-
                {Math.min(safePage * PAGE_SIZE, filteredRepos.length)} of{" "}
                {filteredRepos.length} linked repositories
              </span>

              {totalPages > 1 && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    disabled={safePage <= 1}
                    className="h-[26px] rounded-md border border-[#292e3d] bg-[#191e2b] px-2 font-mono text-[0.6875rem] text-[#cbd5e1] hover:border-[#3b455e] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    Prev
                  </button>
                  <span className="inline-flex h-[26px] min-w-[26px] items-center justify-center rounded-md border border-[#00e599]/40 bg-[#103c32] px-1.5 font-mono text-[0.6875rem] text-[#00e599]">
                    {safePage}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    disabled={safePage >= totalPages}
                    className="h-[26px] rounded-md border border-[#292e3d] bg-[#191e2b] px-2 font-mono text-[0.6875rem] text-[#cbd5e1] hover:border-[#3b455e] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    Next
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Floating Top-Right Toast (Figma 3C) */}
      <div aria-live="polite" className="min-h-[1px]">
        {toastState && (
          <div
            role="status"
            data-testid="linked-repos-toast"
            className="fixed right-[24px] top-[76px] z-40 flex w-[min(430px,calc(100vw-32px))] items-start justify-between gap-3 rounded-[10px] border border-[#00e599]/40 bg-[#0e1a24] p-[14px] text-[0.75rem] text-[#e2e8f0] shadow-[0_20px_45px_-12px_rgba(0,0,0,0.75)]"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <CheckCircle2
                className="mt-[2px] size-[16px] shrink-0 text-[#00e599]"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="font-semibold text-[#f8fafc]">
                  {toastState.title}
                </div>
                {toastState.subtitle && (
                  <div className="mt-[2px] truncate font-mono text-[0.6875rem] text-[#94a3b8]">
                    {toastState.subtitle}
                  </div>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {toastState.showSignalLink && onOpenDeploymentSignal && (
                <button
                  type="button"
                  onClick={() => {
                    setToastState(null);
                    onOpenDeploymentSignal();
                  }}
                  className="inline-flex items-center gap-1 rounded-[5px] border border-[#00e599]/35 bg-[#00e599]/10 px-[8px] py-[4px] font-mono text-[0.6875rem] font-semibold text-[#00e599] hover:bg-[#00e599]/20"
                >
                  <span>Configure</span>
                  <ArrowRight className="size-[10px]" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => setToastState(null)}
                className="rounded p-1 text-[#94a3b8] hover:bg-white/[0.06] hover:text-[#f8fafc]"
              >
                <X className="size-[13px]" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>

      <LinkRepositoriesModal
        open={linkModalOpen}
        onClose={onCloseLinkModal}
        project={project}
        githubIntegrations={activeGitHubIntegrations}
        selectedIntegrationId={selectedIntegrationId}
        onLinked={(linkedNames) => {
          setRecentlyLinkedNames(
            new Set(linkedNames.map((item) => item.toLowerCase())),
          );
          setToastState({
            title:
              linkedNames.length === 1
                ? `Repository linked to ${project.name}`
                : `${linkedNames.length} repositories linked to ${project.name}`,
            subtitle:
              linkedNames.length === 1
                ? `${linkedNames[0]} · Webhook ingestion ready`
                : `${linkedNames.join(", ")}`,
            showSignalLink: true,
          });
        }}
      />

      <UnlinkRepositoryModal
        open={Boolean(unlinkTarget)}
        onClose={() => setUnlinkTarget(null)}
        projectId={project.id}
        projectName={project.name}
        repository={unlinkTarget}
        onUnlinked={(fullName) => {
          setRecentlyLinkedNames((prev) => {
            const next = new Set(prev);
            next.delete(fullName.toLowerCase());
            return next;
          });
          setToastState({
            title: `Repository unlinked from ${project.name}`,
            subtitle: fullName,
          });
        }}
      />
    </div>
  );
}
