"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Filter,
  Info,
  Plus,
  Puzzle,
  RefreshCw,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ConnectedWebhookCredentials } from "@/components/integrations/connect-dialog-shell";
import {
  DiscordConnectDialog,
  DiscordMark,
} from "@/components/integrations/discord-connect-dialog";
import { GitHubConnectDialog } from "@/components/integrations/github-connect-dialog";
import { JiraConnectDialog } from "@/components/integrations/jira-connect-dialog";
import { JiraProjectMappingPanel } from "@/components/integrations/jira-project-mapping-panel";
import { SlackConnectDialog } from "@/components/integrations/slack-connect-dialog";
import {
  getIntegrations,
  deleteIntegration,
  reconnectIntegration,
} from "@/lib/integrations-api";
import type { Integration as ApiIntegration } from "@/types/integration";

/* -------------------------------------------------------------------------- */
/* Types & data                                                               */
/* -------------------------------------------------------------------------- */

type ProviderId = "github" | "jira" | "slack" | "discord";
type IntegrationStatus = "connected" | "needs_reconnect";
type StatusFilter = "all" | IntegrationStatus;
type LoadState = "loading" | "ready" | "error";

interface Integration {
  id: string;
  provider: ProviderId;
  name: string;
  description: string;
  status: IntegrationStatus;
  initials: string;
  webhookUrl: string;
  webhookSecretMasked?: string | null;
}

interface Provider {
  id: ProviderId;
  name: string;
  description: string;
}

const PROVIDERS: Provider[] = [
  {
    id: "github",
    name: "GitHub",
    description: "Sync repositories, pull requests, and development activity.",
  },
  {
    id: "jira",
    name: "Jira",
    description: "Sync project issues and delivery workflow data.",
  },
  {
    id: "slack",
    name: "Slack",
    description: "Connect team communication signals.",
  },
  {
    id: "discord",
    name: "Discord",
    description: "Send project alerts, nudges, and /blocker interactions.",
  },
];

const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: "all", label: "All statuses" },
  { value: "connected", label: "Connected" },
  { value: "needs_reconnect", label: "Needs reconnect" },
];

/**
 */

async function fetchIntegrations(): Promise<Integration[]> {
  const data: ApiIntegration[] = await getIntegrations();

  return data.map((item) => {
    const providerInfo = {
      github: {
        name: "GitHub",
        description: "Repositories, pull requests, and commit sync",
        initials: "GH",
      },
      jira: {
        name: "Jira",
        description: "Sprint tracking, backlog items, and issue telemetry",
        initials: "JR",
      },
      slack: {
        name: "Slack",
        description: "Team communication and notifications",
        initials: "SL",
      },
      discord: {
        name: "Discord",
        description: "Guild channel alerts, nudges, and /blocker interactions",
        initials: "DC",
      },
    }[item.provider] ?? {
      name: item.provider.toUpperCase(),
      description: "Connected workspace integration",
      initials: item.provider.slice(0, 2).toUpperCase(),
    };

    return {
      id: item.id,
      provider: item.provider,
      name: item.external_account_id
        ? `${providerInfo.name} (${item.external_account_id})`
        : providerInfo.name,
      description: providerInfo.description,
      status: item.is_active ? "connected" : "needs_reconnect",
      initials: providerInfo.initials,
      webhookUrl: item.webhook_url,
      webhookSecretMasked: item.webhook_secret_masked,
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Brand marks (swap for official assets if you keep them in /public)         */
/* -------------------------------------------------------------------------- */

function ProviderLogo({
  provider,
  className,
}: {
  provider: ProviderId;
  className?: string;
}) {
  if (provider === "github") {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true" className={className}>
        <path
          fill="#f0f4f8"
          d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"
        />
      </svg>
    );
  }
  if (provider === "jira") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
        <path
          fill="#2684ff"
          d="M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z"
        />
      </svg>
    );
  }
  if (provider === "discord") {
    return <DiscordMark className={className} />;
  }
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      fill="none"
    >
      {/* Cyan */}
      <rect x="8" y="2" width="4" height="9" rx="2" fill="#36C5F0" />
      <rect x="2" y="8" width="9" height="4" rx="2" fill="#36C5F0" />

      {/* Green */}
      <rect x="12" y="2" width="4" height="9" rx="2" fill="#2EB67D" />
      <rect x="13" y="8" width="9" height="4" rx="2" fill="#2EB67D" />

      {/* Yellow */}
      <rect x="12" y="13" width="4" height="9" rx="2" fill="#ECB22E" />
      <rect x="13" y="12" width="9" height="4" rx="2" fill="#ECB22E" />

      {/* Red / Pink */}
      <rect x="8" y="13" width="4" height="9" rx="2" fill="#E01E5A" />
      <rect x="2" y="12" width="9" height="4" rx="2" fill="#E01E5A" />
    </svg>
  );
}

/* -------------------------------------------------------------------------- */
/* Small building blocks                                                      */
/* -------------------------------------------------------------------------- */

function PageHeading({ action }: { action?: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-4">
      <nav aria-label="Breadcrumb">
        <ol className="flex items-center gap-1.5 font-mono text-[0.6875rem] leading-[1rem] text-[#7c839b]">
          <li>Administration</li>
          <li aria-hidden="true">/</li>
          <li aria-current="page" className="text-[#00e599]">
            Integrations
          </li>
        </ol>
      </nav>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-[1.25rem] font-semibold leading-[1.75rem] text-[#e2e8f0]">
            Integrations
          </h1>
          <p className="mt-0.5 text-[0.75rem] leading-[1rem] text-[#7c839b]">
            Manage connected tools and sync status.
          </p>
        </div>
        {action}
      </div>
    </div>
  );
}

function PrimaryButton({
  children,
  className,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "inline-flex h-[32px] items-center justify-center gap-1.5 rounded-[6px] bg-[#00e599] px-3.5 text-[0.75rem] font-semibold text-[#0f131d] transition-colors hover:bg-[#2df0b0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0f131d]",
        className,
      )}
    >
      {children}
    </button>
  );
}

function SecondaryButton({
  children,
  className,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "inline-flex h-[32px] items-center justify-center gap-1.5 rounded-[6px] border border-[#252b3b] bg-[#161b26] px-3.5 text-[0.75rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#7c839b]/50 hover:bg-[#1a2030] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]",
        className,
      )}
    >
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* Summary strip                                                              */
/* -------------------------------------------------------------------------- */

function formatLastChecked(checkedAt: number | null, now: number) {
  if (!checkedAt) return "Not checked yet";
  const minutes = Math.floor((now - checkedAt) / 60000);
  if (minutes < 1) return "Last checked just now";
  if (minutes === 1) return "Last checked 1 min ago";
  return `Last checked ${minutes} min ago`;
}

function SummaryStrip({
  total,
  healthy,
  attention,
  checkedAt,
}: {
  total: number;
  healthy: number;
  attention: number;
  checkedAt: number | null;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 rounded-[8px] border border-[#1f2433] bg-[#161b26] px-4 py-2.5 text-[0.75rem] leading-[1rem]"
    >
      <p className="flex flex-wrap items-center gap-x-5 gap-y-1">
        <span className="text-[#e2e8f0]">
          {total} {total === 1 ? "integration" : "integrations"}
        </span>
        <span className="text-[#00e599]">{healthy} healthy</span>
        {attention > 0 && (
          <span className="text-[#fbbf24]">{attention} needs attention</span>
        )}
      </p>
      <span className="font-mono text-[0.6875rem] text-[#7c839b]">
        {formatLastChecked(checkedAt, now)}
      </span>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Status filter                                                              */
/* -------------------------------------------------------------------------- */

function StatusFilterMenu({
  value,
  onChange,
  counts,
}: {
  value: StatusFilter;
  onChange: (value: StatusFilter) => void;
  counts: Record<StatusFilter, number>;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const current = STATUS_FILTERS.find((f) => f.value === value)!;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "inline-flex h-[28px] items-center gap-1.5 rounded-[6px] border px-2.5 text-[0.6875rem] text-[#e2e8f0] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]",
          open
            ? "border-[#00e599]/60 bg-[#1a2030]"
            : "border-[#252b3b] bg-[#0f131d] hover:border-[#7c839b]/50",
        )}
      >
        <Filter className="size-3 text-[#7c839b]" aria-hidden="true" />
        <span>{current.label}</span>
        <span className="rounded-[4px] bg-white/[0.06] px-1.5 font-mono text-[0.6875rem] leading-[1rem] text-[#7c839b]">
          {counts[value]}
        </span>
        <ChevronDown
          className={cn(
            "size-3 text-[#7c839b] transition-transform duration-150",
            open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>

      {open && (
        <ul
          id={menuId}
          role="listbox"
          aria-label="Filter by status"
          className="absolute right-0 top-[calc(100%+6px)] z-20 w-[200px] rounded-[10px] border border-[#1f2433] bg-[#161b26] p-1.5 shadow-[0px_25px_50px_-12px_rgba(0,0,0,0.7)]"
        >
          {STATUS_FILTERS.map((f) => {
            const selected = f.value === value;
            return (
              <li key={f.value} role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => {
                    onChange(f.value);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between rounded-[6px] px-2.5 py-2 text-left text-[0.75rem] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]",
                    selected
                      ? "bg-[rgba(0,229,153,0.1)] text-[#e2e8f0]"
                      : "text-[#a3acc2] hover:bg-white/[0.04]",
                  )}
                >
                  <span>{f.label}</span>
                  <span className="font-mono text-[0.6875rem] text-[#7c839b]">
                    {counts[f.value]}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Connected tools list                                                       */
/* -------------------------------------------------------------------------- */

function IntegrationRow({
  integration,
  onConfigure,
  onReconnect,
  reconnecting,
}: {
  integration: Integration;
  onConfigure: (i: Integration) => void;
  onReconnect: (i: Integration) => void;
  reconnecting?: boolean;
}) {
  const needsReconnect = integration.status === "needs_reconnect";

  return (
    <li className="group flex flex-wrap items-center gap-3 rounded-xl border border-[#30384a] bg-[#111722]/60 px-4 py-3 transition-colors hover:border-[#46516a] hover:bg-[#1a2230]">
      <div className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-[#30384a] bg-[#202838]">
        <ProviderLogo provider={integration.provider} className="size-5" />
      </div>

      <div className="min-w-0 flex-1">
        <h3 className="truncate text-sm font-semibold text-[#e2e8f0]">
          {integration.name}
        </h3>
        <p
          className={cn(
            "mt-1 truncate text-xs",
            needsReconnect ? "text-amber-400/80" : "text-[#8b93a7]",
          )}
        >
          {integration.description}
        </p>
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-3">
        <span
          className={cn(
            "inline-flex items-center gap-1.5 text-xs font-medium",
            needsReconnect ? "text-amber-400" : "text-emerald-400",
          )}
        >
          <span
            className={cn(
              "size-1.5 rounded-full",
              needsReconnect ? "bg-amber-400" : "bg-emerald-400",
            )}
          />
          {needsReconnect ? "Needs reconnect" : "Connected"}
        </span>

        {needsReconnect ? (
          <button
            type="button"
            disabled={reconnecting}
            onClick={() => onReconnect(integration)}
            aria-label={`Reconnect ${integration.name}`}
            className="inline-flex h-9 min-w-[100px] items-center justify-center rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 text-xs font-medium text-amber-300 transition-colors hover:bg-amber-400/20 disabled:opacity-50"
          >
            {reconnecting ? "Reconnecting..." : "Reconnect"}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onConfigure(integration)}
            aria-label={`Configure ${integration.name}`}
            className="inline-flex h-9 min-w-[100px] items-center justify-center rounded-lg border border-[#30384a] px-3 text-xs font-medium text-[#cbd5e1] transition-colors hover:border-[#00d995]/60 hover:bg-[#00d995]/10 hover:text-[#00d995]"
          >
            Configure
          </button>
        )}
      </div>
    </li>
  );
}

function ConnectedToolsPanel({
  items,
  allCount,
  filter,
  onFilterChange,
  counts,
  onConfigure,
  onReconnect,
  reconnectingId,
}: {
  items: Integration[];
  allCount: number;
  filter: StatusFilter;
  onFilterChange: (f: StatusFilter) => void;
  counts: Record<StatusFilter, number>;
  onConfigure: (i: Integration) => void;
  onReconnect: (i: Integration) => void;
  reconnectingId: string | null;
}) {
  const PAGE_SIZE = 4;
  const [page, setPage] = useState(0);

  const totalPages = Math.ceil(items.length / PAGE_SIZE);
  const startIndex = page * PAGE_SIZE;
  const visibleItems = items.slice(startIndex, startIndex + PAGE_SIZE);

  useEffect(() => {
    setPage(0);
  }, [filter, items.length]);

  useEffect(() => {
    if (page >= totalPages && totalPages > 0) {
      setPage(totalPages - 1);
    }
  }, [page, totalPages]);

  return (
    <section
      aria-labelledby="connected-tools-heading"
      className="overflow-visible rounded-xl border border-[#252b3b] bg-[#161b26]"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-t-xl border-b border-[#252b3b] px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-3">
          <h2
            id="connected-tools-heading"
            className="text-base font-semibold text-[#e2e8f0]"
          >
            Connected integrations
          </h2>

          <span className="rounded-full border border-[#30384a] bg-[#111722] px-2.5 py-1 text-xs text-[#a3aabd]">
            {allCount} {allCount === 1 ? "integration" : "integrations"}
          </span>
        </div>

        <StatusFilterMenu
          value={filter}
          onChange={onFilterChange}
          counts={counts}
        />
      </div>

      {/* Integration list */}
      {items.length > 0 ? (
        <div className="p-3 sm:p-4">
          <ul className="space-y-2">
            {visibleItems.map((integration) => (
              <IntegrationRow
                key={integration.id}
                integration={integration}
                onConfigure={onConfigure}
                onReconnect={onReconnect}
                reconnecting={reconnectingId === integration.id}
              />
            ))}
          </ul>

          {/* Pagination */}

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-[#252b3b] pt-3">
              <p className="text-xs text-[#8b93a7]">
                Showing{" "}
                <span className="font-medium text-[#cbd5e1]">
                  {startIndex + 1}–
                  {Math.min(startIndex + PAGE_SIZE, items.length)}
                </span>{" "}
                of {items.length} integrations
              </p>

              <div className="flex items-center gap-2">
                <span className="mr-2 text-xs tabular-nums text-[#8b93a7]">
                  {page + 1} / {totalPages}
                </span>

                <button
                  type="button"
                  onClick={() => setPage((current) => Math.max(0, current - 1))}
                  disabled={page === 0}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#30384a] px-3 text-sm font-medium text-[#cbd5e1] transition-colors hover:border-[#46516a] hover:bg-[#202838] disabled:cursor-not-allowed disabled:opacity-30"
                >
                  <ChevronLeft className="size-4" />
                  Previous
                </button>

                <button
                  type="button"
                  onClick={() =>
                    setPage((current) => Math.min(totalPages - 1, current + 1))
                  }
                  disabled={page >= totalPages - 1}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#30384a] px-3 text-sm font-medium text-[#cbd5e1] transition-colors hover:border-[#46516a] hover:bg-[#202838] disabled:cursor-not-allowed disabled:opacity-30"
                >
                  Next
                  <ChevronRight className="size-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
          <Filter className="size-5 text-[#64748b]" />
          <p className="text-sm font-medium text-[#cbd5e1]">
            No integrations found
          </p>
          <p className="text-xs text-[#8b93a7]">
            No integrations match the selected status filter.
          </p>
          {filter !== "all" && (
            <SecondaryButton onClick={() => onFilterChange("all")}>
              Show all integrations
            </SecondaryButton>
          )}
        </div>
      )}
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* Loading / empty / error states                                             */
/* -------------------------------------------------------------------------- */

function LoadingState() {
  return (
    <div aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading integrations…</span>
      <div aria-hidden="true" className="flex flex-col gap-4">
        <div className="h-[40px] rounded-[8px] border border-[#1f2433] bg-[#161b26]" />
        <div className="rounded-[10px] border border-[#1f2433] bg-[#131824]">
          <div className="flex items-center justify-between px-4 py-3.5">
            <div className="h-3 w-40 animate-pulse rounded bg-[#1f2433]" />
            <div className="flex gap-2">
              <div className="h-6 w-20 animate-pulse rounded-full bg-[#1f2433]" />
              <div className="hidden h-6 w-14 animate-pulse rounded-full bg-[#1a2030] sm:block" />
              <div className="hidden h-6 w-14 animate-pulse rounded-full bg-[#1a2030] sm:block" />
            </div>
          </div>
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="flex items-center gap-3 border-t border-[#1f2433] px-4 py-4"
            >
              <div className="size-[32px] shrink-0 animate-pulse rounded-full bg-[#1f2433]" />
              <div className="flex flex-1 flex-col gap-2">
                <div className="flex gap-2">
                  <div className="h-3 w-32 animate-pulse rounded bg-[#1f2433]" />
                  <div className="h-3 w-12 animate-pulse rounded bg-[#1a2030]" />
                </div>
                <div className="h-2.5 w-56 max-w-full animate-pulse rounded bg-[#1a2030]" />
              </div>
              <div className="hidden h-7 w-20 animate-pulse rounded-[6px] bg-[#0a0d14] sm:block" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function EmptyState({ onConnect }: { onConnect: () => void }) {
  return (
    <div className="flex min-h-[420px] flex-col items-center justify-center px-4 py-12 text-center">
      <div
        aria-hidden="true"
        className="mb-5 flex size-[40px] items-center justify-center rounded-[8px] border border-[#252b3b] bg-[#161b26]"
      >
        <Puzzle className="size-[18px] text-[#7c839b]" />
      </div>
      <h2 className="text-[1rem] font-semibold leading-[1.5rem] text-[#e2e8f0]">
        No integrations connected
      </h2>
      <p className="mt-1 max-w-[360px] text-[0.75rem] leading-[1.125rem] text-[#7c839b]">
        Connect your development tools to sync project activity and monitor
        delivery health.
      </p>
      <PrimaryButton onClick={onConnect} className="mt-5 h-[34px] px-4">
        <Plus className="size-3.5" aria-hidden="true" />
        Connect Integration
      </PrimaryButton>
    </div>
  );
}

function ErrorState({
  onRetry,
  retrying,
  message,
}: {
  onRetry: () => void;
  retrying: boolean;
  message: string;
}) {
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();
  const tooltipId = useId();

  return (
    <div className="flex min-h-[420px] items-center justify-center px-4 py-8">
      <div
        className="flex w-full max-w-[512px] flex-col items-center rounded-[12px] border border-[#1f2433] bg-[#161b26] px-6 py-8 text-center shadow-lg"
        role="alert"
      >
        <div
          aria-hidden="true"
          className="mb-5 flex size-[48px] items-center justify-center rounded-full border border-[#ef4444]/20 bg-[#ef4444]/[0.08]"
        >
          <AlertTriangle className="size-[20px] text-[#ef4444]" />
        </div>

        <h2 className="text-[1.125rem] font-semibold leading-[1.625rem] text-[#e2e8f0]">
          Unable to load integrations
        </h2>

        <p className="mt-2 text-[0.8125rem] leading-[1.25rem] text-[#7c839b]">
          We couldn’t load your integrations. Please try again.
        </p>

        <div className="mt-6 flex items-center gap-3">
          <SecondaryButton onClick={onRetry} disabled={retrying}>
            <RefreshCw
              className={cn("size-3", retrying && "animate-spin")}
              aria-hidden="true"
            />
            Retry
          </SecondaryButton>

          <div className="group relative">
            <SecondaryButton
              onClick={() => setShowDetails((prev) => !prev)}
              aria-expanded={showDetails}
              aria-controls={detailsId}
              aria-describedby={tooltipId}
              className="border-transparent bg-transparent text-[#a3acc2] hover:border-transparent hover:bg-white/[0.04] hover:text-[#e2e8f0]"
            >
              <Info className="size-3" aria-hidden="true" />
              Error details
            </SecondaryButton>

            <div
              id={tooltipId}
              role="tooltip"
              className="invisible absolute left-1/2 top-[calc(100%+8px)] z-50 w-[min(288px,calc(100vw-24px))] -translate-x-1/2 rounded-[8px] border border-[#252b3b] bg-[#0f131d] p-3 text-left text-[0.75rem] leading-[1.125rem] text-[#e2e8f0] opacity-0 shadow-xl transition-opacity group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100"
            >
              The integrations could not be loaded. Retry the request. If the
              problem persists, contact your administrator.
            </div>
          </div>
        </div>

        {showDetails && (
          <pre
            id={detailsId}
            className="mt-3 w-full max-w-[440px] whitespace-pre-wrap break-words rounded-[8px] border border-[#1f2433] bg-[#0f131d] p-3 text-left font-mono text-[0.6875rem] leading-[1.0625rem] text-[#a3acc2]"
          >
            {message}
          </pre>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Connect modal                                                              */
/* -------------------------------------------------------------------------- */

function ConnectDialog({
  open,
  onClose,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  onSelect: (provider: Provider) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    if (!open) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab" || !dialogRef.current) return;

      const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      previouslyFocused?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[90] !mt-0 flex items-start justify-center overflow-y-auto bg-[#05070b]/80 p-4 backdrop-blur-[2px] sm:items-center"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="my-auto flex max-h-[calc(100dvh-2rem)] w-full max-w-[520px] flex-col overflow-hidden rounded-[12px] border border-[#252b3b] bg-[#161b26] p-5 shadow-[0px_25px_50px_-12px_rgba(0,0,0,0.7)]"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2
              id={titleId}
              className="text-[1rem] font-semibold leading-[1.5rem] text-[#e2e8f0]"
            >
              Connect an integration
            </h2>
            <p
              id={descId}
              className="mt-0.5 text-[0.75rem] leading-[1rem] text-[#7c839b]"
            >
              Choose a provider to connect your development tools to M.A.N.T.A.
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="-mr-1 -mt-1 flex size-[28px] shrink-0 items-center justify-center rounded-[6px] text-[#7c839b] transition-colors hover:bg-white/[0.05] hover:text-[#e2e8f0] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        <ul className="mt-4 flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto">
          {PROVIDERS.map((provider) => (
            <li
              key={provider.id}
              className={cn(
                "group flex items-center gap-3 rounded-[8px] border border-[#252b3b] bg-[#1a2030]/60 p-3 transition-colors",
                provider.id === "github" &&
                  "focus-within:border-[#00e599]/60 hover:border-[#00e599]/60",
                provider.id === "jira" &&
                  "focus-within:border-[#00C2CB]/60 hover:border-[#00C2CB]/60",
                provider.id === "slack" &&
                  "focus-within:border-[#FCD34D]/60 hover:border-[#FCD34D]/60",
                provider.id === "discord" &&
                  "focus-within:border-[#5865F2]/60 hover:border-[#5865F2]/60",
              )}
            >
              <div
                aria-hidden="true"
                className="flex size-[32px] shrink-0 items-center justify-center rounded-[6px] bg-[#0a0d14]"
              >
                <ProviderLogo provider={provider.id} className="size-[18px]" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-[0.8125rem] font-medium leading-[1.125rem] text-[#e2e8f0]">
                  {provider.name}
                </h3>
                <p className="text-[0.6875rem] leading-[0.9375rem] text-[#7c839b]">
                  {provider.description}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onSelect(provider)}
                aria-label={`Configure ${provider.name}`}
                className="inline-flex h-[28px] shrink-0 items-center gap-1 rounded-[6px] border border-[#252b3b] bg-[#0f131d] px-3 text-[0.6875rem] font-medium text-[#e2e8f0] transition-colors hover:border-[#00e599] hover:bg-[#00e599] hover:text-[#0f131d] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
              >
                Configure
                <ChevronRight className="size-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Page                                                                       */
/* -------------------------------------------------------------------------- */

function ConfigureIntegrationDialog({
  integration,
  onClose,
  onDisconnect,
  disconnecting,
  error,
  confirmDisconnect,
  onConfirmChange,
}: {
  integration: Integration | null;
  onClose: () => void;
  onDisconnect: () => void;
  disconnecting: boolean;
  error: string;
  confirmDisconnect: boolean;
  onConfirmChange: (value: boolean) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!integration) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!disconnecting) {
          e.preventDefault();
          onClose();
        }
        return;
      }
      if (e.key !== "Tab" || !dialogRef.current) return;

      const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      previouslyFocused?.focus?.();
    };
  }, [integration, disconnecting, onClose]);

  if (!integration) return null;

  const providerName =
    integration.provider === "github"
      ? "GitHub"
      : integration.provider === "jira"
        ? "Jira"
        : integration.provider === "discord"
          ? "Discord"
          : "Slack";
  const isDiscord = integration.provider === "discord";

  return (
    <div
      className="fixed inset-0 z-[100] !mt-0 flex items-start justify-center overflow-y-auto bg-[#05070b]/80 p-4 backdrop-blur-[2px] sm:items-center"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !disconnecting) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="configure-title"
        className="my-auto flex max-h-[calc(100dvh-2rem)] w-full max-w-[520px] flex-col overflow-y-auto rounded-[12px] border border-[#252b3b] bg-[#161b26] p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between">
          <div>
            <h2
              id="configure-title"
              className="text-[1rem] font-semibold text-[#e2e8f0]"
            >
              {providerName} Settings
            </h2>
            <p className="mt-1 text-[0.75rem] text-[#7c839b]">
              Manage your connected integration.
            </p>
          </div>

          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            disabled={disconnecting}
            aria-label="Close dialog"
            className="rounded p-1 text-[#7c839b] hover:bg-white/[0.05] hover:text-white disabled:opacity-50"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="mt-5 flex items-center gap-3 rounded-[8px] border border-[#252b3b] bg-[#0f131d] p-3">
          <ProviderLogo provider={integration.provider} className="size-7" />

          <div className="min-w-0 flex-1">
            <p className="truncate text-[0.8125rem] font-medium text-[#e2e8f0]">
              {integration.name}
            </p>
            <p className="text-[0.6875rem] text-[#7c839b]">Connected account</p>
          </div>

          <span className="rounded-[5px] border border-[#00e599]/30 bg-[#00e599]/10 px-2 py-1 text-[0.6875rem] font-medium text-[#00e599]">
            Active
          </span>
        </div>

        <div className="mt-5">
          <ConnectedWebhookCredentials
            webhookUrl={integration.webhookUrl}
            webhookSecretMasked={integration.webhookSecretMasked}
            urlLabel={isDiscord ? "Interactions Endpoint URL" : undefined}
            urlDescription={
              isDiscord
                ? "Paste into Discord Developer Portal -> Your App -> General Information -> Interactions Endpoint URL to enable /blocker slash commands. Optional for outbound-only alerts."
                : undefined
            }
            secretLabel={
              isDiscord ? "Application Public Key (Ed25519)" : undefined
            }
          />
        </div>

        <div className="mt-6 rounded-[8px] border border-[#7f1d1d]/60 bg-[#7f1d1d]/[0.08] p-4">
          <h3 className="text-[0.8125rem] font-semibold text-[#fca5a5]">
            Danger Zone
          </h3>

          <p className="mt-1 text-[0.6875rem] leading-[1.0625rem] text-[#a3acc2]">
            Disconnect this account from M.A.N.T.A. Data already collected may
            remain in your workspace.
          </p>

          {!confirmDisconnect ? (
            <button
              type="button"
              onClick={() => onConfirmChange(true)}
              className="mt-3 inline-flex h-[32px] items-center justify-center rounded-[6px] border border-[#ef4444]/50 bg-[#ef4444]/10 px-3 text-[0.6875rem] font-semibold text-[#fca5a5] transition-colors hover:bg-[#ef4444]/20"
            >
              Disconnect {providerName}
            </button>
          ) : (
            <div className="mt-4">
              <p className="text-[0.75rem] font-medium text-[#fca5a5]">
                Are you sure you want to disconnect {providerName}?
              </p>

              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={onDisconnect}
                  disabled={disconnecting}
                  className="inline-flex h-[32px] items-center justify-center rounded-[6px] bg-[#dc2626] px-3 text-[0.6875rem] font-semibold text-white hover:bg-[#b91c1c] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {disconnecting ? "Disconnecting..." : "Yes, disconnect"}
                </button>

                <button
                  type="button"
                  onClick={() => onConfirmChange(false)}
                  disabled={disconnecting}
                  className="inline-flex h-[32px] items-center justify-center rounded-[6px] border border-[#252b3b] px-3 text-[0.6875rem] text-[#e2e8f0] hover:bg-white/[0.05]"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {error && (
            <p role="alert" className="mt-3 text-[0.6875rem] text-[#fca5a5]">
              {error}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

export default function IntegrationsPage() {
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [errorMessage, setErrorMessage] = useState("");
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [jiraOpen, setJiraOpen] = useState(false);
  const [slackOpen, setSlackOpen] = useState(false);
  const [discordOpen, setDiscordOpen] = useState(false);
  const [selectedIntegration, setSelectedIntegration] =
    useState<Integration | null>(null);

  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState("");
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadState("loading");
    try {
      const data = await fetchIntegrations();
      setIntegrations(data);
      setCheckedAt(Date.now());
      setLoadState("ready");
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Unknown error while loading integrations",
      );
      setLoadState("error");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const view: LoadState | "empty" = useMemo(() => {
    if (loadState === "ready" && integrations.length === 0) return "empty";
    return loadState;
  }, [loadState, integrations.length]);

  const counts = useMemo<Record<StatusFilter, number>>(
    () => ({
      all: integrations.length,
      connected: integrations.filter((i) => i.status === "connected").length,
      needs_reconnect: integrations.filter(
        (i) => i.status === "needs_reconnect",
      ).length,
    }),
    [integrations],
  );

  const visible = useMemo(
    () =>
      filter === "all"
        ? integrations
        : integrations.filter((i) => i.status === filter),
    [integrations, filter],
  );

  const openDialog = () => setDialogOpen(true);
  const closeDialog = useCallback(() => setDialogOpen(false), []);

  const handleSelectProvider = (provider: Provider) => {
    setDialogOpen(false);

    switch (provider.id) {
      case "github":
        setGithubOpen(true);
        return;
      case "jira":
        setJiraOpen(true);
        return;
      case "slack":
        setSlackOpen(true);
        return;
      case "discord":
        setDiscordOpen(true);
        return;
    }
  };

  const closeGithub = useCallback(() => {
    setGithubOpen(false);
  }, []);

  const closeJira = useCallback(() => {
    setJiraOpen(false);
  }, []);

  const handleConfigure = (integration: Integration) => {
    setSelectedIntegration(integration);
    setDisconnectError("");
    setConfirmDisconnect(false);
  };

  const closeConfigure = () => {
    if (disconnecting) return;

    setSelectedIntegration(null);
    setDisconnectError("");
    setConfirmDisconnect(false);
  };

  const handleDisconnect = async () => {
    if (!selectedIntegration) return;

    setDisconnecting(true);
    setDisconnectError("");

    try {
      await deleteIntegration(selectedIntegration.id);

      setSelectedIntegration(null);
      setConfirmDisconnect(false);

      await load();
    } catch (error) {
      setDisconnectError(
        error instanceof Error
          ? error.message
          : "Failed to disconnect integration. Please try again.",
      );
    } finally {
      setDisconnecting(false);
    }
  };
  const handleReconnect = async (integration: Integration) => {
    setReconnectingId(integration.id);
    try {
      await reconnectIntegration(integration.id);
      await load();
    } catch {
      if (integration.provider === "github") {
        setGithubOpen(true);
      } else if (integration.provider === "jira") {
        setJiraOpen(true);
      } else if (integration.provider === "slack") {
        setSlackOpen(true);
      } else if (integration.provider === "discord") {
        setDiscordOpen(true);
      }
    } finally {
      setReconnectingId(null);
    }
  };

  const showConnectAction = view === "ready";

  return (
    <div className="flex min-h-full flex-col gap-4 px-4 py-5 sm:px-6">
      <PageHeading
        action={
          showConnectAction ? (
            <PrimaryButton onClick={openDialog}>
              <Plus className="size-3.5" aria-hidden="true" />
              Connect Integration
            </PrimaryButton>
          ) : null
        }
      />

      {view === "loading" && <LoadingState />}

      {view === "empty" && <EmptyState onConnect={openDialog} />}

      {view === "error" && (
        <ErrorState
          onRetry={load}
          retrying={loadState === "loading"}
          message={
            errorMessage || "Request failed: GET /api/v1/integrations (500)"
          }
        />
      )}

      {view === "ready" && (
        <>
          <SummaryStrip
            total={counts.all}
            healthy={counts.connected}
            attention={counts.needs_reconnect}
            checkedAt={checkedAt}
          />
          <ConnectedToolsPanel
            items={visible}
            allCount={counts.all}
            filter={filter}
            onFilterChange={setFilter}
            counts={counts}
            onConfigure={handleConfigure}
            onReconnect={handleReconnect}
            reconnectingId={reconnectingId}
          />
          <JiraProjectMappingPanel integrations={integrations} />
        </>
      )}

      <ConnectDialog
        open={dialogOpen}
        onClose={closeDialog}
        onSelect={handleSelectProvider}
      />
      <GitHubConnectDialog
        open={githubOpen}
        onClose={closeGithub}
        onConnected={() => void load()}
      />
      <JiraConnectDialog
        open={jiraOpen}
        onClose={closeJira}
        onConnected={() => void load()}
      />
      <SlackConnectDialog
        open={slackOpen}
        onClose={() => setSlackOpen(false)}
        onConnected={() => void load()}
      />
      <DiscordConnectDialog
        open={discordOpen}
        onClose={() => setDiscordOpen(false)}
        onConnected={() => void load()}
      />
      <ConfigureIntegrationDialog
        integration={selectedIntegration}
        onClose={closeConfigure}
        onDisconnect={handleDisconnect}
        disconnecting={disconnecting}
        error={disconnectError}
        confirmDisconnect={confirmDisconnect}
        onConfirmChange={setConfirmDisconnect}
      />
    </div>
  );
}
