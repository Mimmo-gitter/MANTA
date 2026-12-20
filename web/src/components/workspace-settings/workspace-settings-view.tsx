"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Building2,
  CheckCircle2,
  Cloud,
  Cpu,
  Database,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { AdrDenyListPanel } from "@/components/workspace-settings/adr-deny-list-panel";
import { ReindexStatusBanner } from "@/components/workspace-settings/reindex-status-banner";
import {
  GOVERNANCE_TONE_STYLES,
  GovernanceKpiCard,
  GovernancePageHeader,
} from "@/components/ui/governance-theme";
import { usePermissions } from "@/hooks/use-permissions";
import {
  useTenantSettingsQuery,
  useUpdateTenantSettingsMutation,
} from "@/hooks/use-tenant-settings";
import { isApiHttpError } from "@/lib/api-client";
import { getPrimaryRoleLabel } from "@/lib/permissions";
import { formatRelativeTime } from "@/lib/projects-api";
import {
  DEFAULT_TENANT_ADR_DENY_LIST,
  TENANT_RETENTION_MAX_DAYS,
  TENANT_RETENTION_MIN_DAYS,
  TENANT_RETENTION_PRESETS,
  areDenyListsEqual,
  buildTenantSettingsPatch,
  createDraftFromSettings,
  formatRetentionDuration,
  getAiModeLabel,
  getEditableSettingsSignature,
  hasTenantSettingsChanges,
  isReindexActive,
  normalizeAllowedDomain,
  normalizeTenantDenyList,
  parseRetentionDaysInput,
  validateTenantSettingsDraft,
} from "@/lib/tenant-settings-api";
import type {
  AIProcessingMode,
  TenantSettingsDraft,
  TenantSettingsValidationErrors,
} from "@/types/tenant-settings";

interface ToastState {
  title: string;
  description: string;
}

type EditableFieldKey = keyof TenantSettingsValidationErrors;

const EMPTY_DRAFT: TenantSettingsDraft = {
  name: "",
  allowed_domain: "",
  industry: "",
  ai_processing_mode: "cloud_zdr",
  retention_days_input: "90",
  adr_deny_list: DEFAULT_TENANT_ADR_DENY_LIST,
};

const RETENTION_SCALE_TICKS = ["7d", "90d", "180d", "1y", "10y"] as const;

function computeRetentionScalePercent(days: number | null): number {
  if (
    days === null ||
    days < TENANT_RETENTION_MIN_DAYS ||
    days > TENANT_RETENTION_MAX_DAYS
  ) {
    return 3;
  }
  const normalized =
    Math.log(days / TENANT_RETENTION_MIN_DAYS) /
    Math.log(TENANT_RETENTION_MAX_DAYS / TENANT_RETENTION_MIN_DAYS);
  return Math.max(6, Math.min(100, Math.round(normalized * 100)));
}

function announceWithAriaNotify(message: string): void {
  if (typeof document === "undefined") return;
  const docWithNotify = document as Document & {
    ariaNotify?: (text: string) => void;
  };
  docWithNotify.ariaNotify?.(message);
}

function WorkspaceSettingsHeader({
  action,
}: {
  action?: React.ReactNode;
}) {
  return (
    <GovernancePageHeader
      breadcrumbs={[
        { label: "Administration" },
        { label: "Workspace Settings" },
      ]}
      titleId="workspace-settings-heading"
      title="Workspace Settings"
      help={{
        summary:
          "Control workspace AI privacy mode, data retention window, organization identity, and automatic ADR redaction.",
        points: [
          {
            label: "Cloud ZDR vs Local-Only",
            detail:
              "Cloud ZDR runs zero-retention cloud models (1536d). Local-Only restricts all inference to private networks (384d) and re-indexes approved ADRs in the background.",
          },
          {
            label: "Data Retention",
            detail:
              "Sets how long (7–3650 days) workspace records are retained. Changing retention never triggers ADR re-indexing.",
          },
          {
            label: "ADR Scrubbing",
            detail:
              "Masks company names, codenames, and custom rules before ADRs are stored or vector-indexed.",
          },
        ],
      }}
      action={action}
    />
  );
}

function WorkspaceSettingsForbiddenState({ roleLabel }: { roleLabel: string }) {
  return (
    <section
      data-testid="workspace-settings-forbidden-state"
      aria-labelledby="workspace-settings-forbidden-heading"
      className="flex min-h-[480px] flex-col items-center justify-center rounded-xl border border-[#292e3d] bg-[#111522] px-6 py-14 text-center"
    >
      <div className="flex size-[54px] items-center justify-center rounded-xl border border-[#f87171]/40 bg-[#2a1216] text-[#f87171]">
        <Lock className="size-[22px]" aria-hidden="true" />
      </div>

      <span className="mt-4 inline-flex items-center rounded-full border border-[#f87171]/40 bg-[#2a1216] px-3 py-1 font-mono text-[0.6875rem] font-semibold tracking-[0.06em] text-[#f87171]">
        HTTP 403 · ACCESS RESTRICTED
      </span>

      <h2
        id="workspace-settings-forbidden-heading"
        className="mt-4 text-lg font-semibold leading-6 text-[#e2e8f0]"
      >
        Administrator access required
      </h2>

      <p className="mt-2 max-w-[480px] text-xs leading-[1.125rem] text-[#8998b0]">
        Only Tenant Administrators can view or modify workspace AI compliance
        modes, trigger ADR vector re-indexing, or update tenant retention
        policies. Contact your workspace Tenant Administrator for access.
      </p>

      <div className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-[#252d3d] bg-[#0e121e] px-3.5 py-1.5 font-mono text-[0.6875rem]">
        <span className="text-[#929bad]">Current workspace role:</span>
        <span className="font-semibold text-[#e2e8f0]">{roleLabel}</span>
      </div>

      <div className="mt-6 flex items-center justify-center gap-3">
        <Link
          href="/"
          data-testid="workspace-settings-back-to-overview"
          className="inline-flex h-[36px] items-center justify-center rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599]"
        >
          Back to Overview
        </Link>
      </div>
    </section>
  );
}

function WorkspaceSettingsLoadingSkeleton() {
  return (
    <div
      role="status"
      data-testid="workspace-settings-loading"
      className="flex flex-1 flex-col gap-5"
    >
      <span className="sr-only">Loading workspace settings</span>
      <div
        aria-hidden="true"
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
      >
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="h-[118px] animate-pulse rounded-lg border border-[#1e293b] bg-[#191d28]"
          />
        ))}
      </div>
      <div
        aria-hidden="true"
        className="grid flex-1 grid-cols-1 gap-5 lg:grid-cols-[minmax(0,626fr)_minmax(330px,374fr)]"
      >
        <div className="min-h-[380px] animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
        <div className="flex flex-col gap-4">
          <div className="h-[190px] animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
          <div className="min-h-[210px] flex-1 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
        </div>
      </div>
      <div
        aria-hidden="true"
        className="h-[46px] animate-pulse rounded-xl border border-[#292e3d] bg-[#0e121e]"
      />
    </div>
  );
}

export function WorkspaceSettingsView() {
  const { can, roles } = usePermissions();
  const canManageSettings = can("MANAGE_TENANT_USERS_AND_ROLES");
  const roleLabel = getPrimaryRoleLabel(roles);

  const settingsQuery = useTenantSettingsQuery(canManageSettings);
  const updateMutation = useUpdateTenantSettingsMutation();

  const [draft, setDraft] = useState<TenantSettingsDraft>(EMPTY_DRAFT);
  const [touched, setTouched] = useState<Partial<Record<EditableFieldKey, boolean>>>(
    {},
  );
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [forbiddenFromApi, setForbiddenFromApi] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [toastPaused, setToastPaused] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const [dismissedReindexJobKey, setDismissedReindexJobKey] = useState<
    string | null
  >(null);

  const hydratedTenantIdRef = useRef<string | null>(null);
  const lastServerSigRef = useRef<string | null>(null);
  const wasReindexingRef = useRef<boolean>(false);

  const retentionInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const domainInputRef = useRef<HTMLInputElement>(null);
  const industryInputRef = useRef<HTMLInputElement>(null);

  const idPrefix = useId();
  const cloudModeId = `${idPrefix}-mode-cloud-zdr`;
  const localModeId = `${idPrefix}-mode-local-only`;
  const retentionId = `${idPrefix}-retention-days`;
  const retentionHintId = `${idPrefix}-retention-hint`;
  const retentionErrorId = `${idPrefix}-retention-error`;
  const nameId = `${idPrefix}-org-name`;
  const nameHintId = `${idPrefix}-org-name-hint`;
  const nameErrorId = `${idPrefix}-org-name-error`;
  const domainId = `${idPrefix}-allowed-domain`;
  const domainHintId = `${idPrefix}-allowed-domain-hint`;
  const domainErrorId = `${idPrefix}-allowed-domain-error`;
  const industryId = `${idPrefix}-industry`;
  const industryErrorId = `${idPrefix}-industry-error`;

  const settings = settingsQuery.data;
  const isDirty = useMemo(
    () => hasTenantSettingsChanges(settings, draft),
    [settings, draft],
  );
  const allValidationErrors = useMemo(
    () => validateTenantSettingsDraft(draft),
    [draft],
  );

  // Sync server settings into form draft only on initial load, tenant change,
  // or external update while clean — never clobber unsaved edits during polling.
  useEffect(() => {
    if (!settings) return;
    const nextSig = getEditableSettingsSignature(settings);
    const tenantChanged = hydratedTenantIdRef.current !== settings.tenant_id;
    const serverSnapshotChanged = lastServerSigRef.current !== nextSig;

    if (tenantChanged || (!isDirty && serverSnapshotChanged)) {
      setDraft(createDraftFromSettings(settings));
      setTouched({});
      setHasAttemptedSubmit(false);
      hydratedTenantIdRef.current = settings.tenant_id;
      lastServerSigRef.current = nextSig;
    }
  }, [settings, isDirty]);

  // Announce active -> completed transition once via the centralized polite live region.
  useEffect(() => {
    if (!settings) return;
    const activeNow = isReindexActive(settings);
    const normalizedStatus = settings.reindex_status.trim().toLowerCase();
    if (wasReindexingRef.current && !activeNow) {
      if (normalizedStatus === "completed") {
        setLiveAnnouncement(
          `ADR vector index rebuild completed for ${getAiModeLabel(settings.ai_processing_mode)}.`,
        );
      } else if (normalizedStatus === "failed") {
        setLiveAnnouncement("ADR vector index rebuild failed.");
      }
    }
    wasReindexingRef.current = activeNow;
  }, [settings]);

  useEffect(() => {
    if (!toast || toastPaused) return;
    const timer = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toast, toastPaused]);

  const queryReturnedForbidden =
    settingsQuery.isError &&
    isApiHttpError(settingsQuery.error) &&
    settingsQuery.error.status === 403;

  const isAccessForbidden =
    !canManageSettings || forbiddenFromApi || queryReturnedForbidden;

  const isFieldErrorVisible = (field: EditableFieldKey): boolean =>
    Boolean(
      allValidationErrors[field] && (hasAttemptedSubmit || touched[field]),
    );

  const visibleErrorCount = (
    ["retention_days", "name", "allowed_domain", "industry"] as const
  ).filter((field) => isFieldErrorVisible(field)).length;

  const parsedRetentionDays = parseRetentionDaysInput(draft.retention_days_input);
  const retentionValid =
    parsedRetentionDays !== null &&
    parsedRetentionDays >= TENANT_RETENTION_MIN_DAYS &&
    parsedRetentionDays <= TENANT_RETENTION_MAX_DAYS;
  const retentionScalePercent = computeRetentionScalePercent(parsedRetentionDays);
  const retentionHasError = isFieldErrorVisible("retention_days");
  const domainHasError = isFieldErrorVisible("allowed_domain");
  const orgCardHasError =
    isFieldErrorVisible("name") ||
    domainHasError ||
    isFieldErrorVisible("industry");

  const modeWillChange =
    settings !== undefined &&
    draft.ai_processing_mode !== settings.ai_processing_mode;
  const reindexCurrentlyActive = isReindexActive(settings);
  const isWanPolicyError = Boolean(
    submitError &&
      /local_only|local endpoint|wan|rfc1918|outbound/i.test(submitError),
  );

  const handleModeChange = (mode: AIProcessingMode) => {
    if (!canManageSettings || isAccessForbidden) return;
    setDraft((prev) => ({ ...prev, ai_processing_mode: mode }));
    setSubmitError(null);
  };

  const handleRetentionPresetClick = (days: number) => {
    if (!canManageSettings || isAccessForbidden) return;
    setDraft((prev) => ({ ...prev, retention_days_input: String(days) }));
    setTouched((prev) => ({ ...prev, retention_days: true }));
    setSubmitError(null);
  };

  const handleDiscard = () => {
    if (!settings) return;
    setDraft(createDraftFromSettings(settings));
    setTouched({});
    setHasAttemptedSubmit(false);
    setSubmitError(null);
  };

  const focusFirstInvalidField = (errors: TenantSettingsValidationErrors) => {
    if (errors.retention_days) {
      retentionInputRef.current?.focus();
      return;
    }
    if (errors.name) {
      nameInputRef.current?.focus();
      return;
    }
    if (errors.allowed_domain) {
      domainInputRef.current?.focus();
      return;
    }
    if (errors.industry) {
      industryInputRef.current?.focus();
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !settings ||
      !canManageSettings ||
      isAccessForbidden ||
      updateMutation.isPending
    ) {
      return;
    }

    setHasAttemptedSubmit(true);
    setSubmitError(null);

    const validationErrors = validateTenantSettingsDraft(draft);
    if (Object.keys(validationErrors).length > 0) {
      setTouched({
        name: true,
        allowed_domain: true,
        industry: true,
        retention_days: true,
      });
      focusFirstInvalidField(validationErrors);
      setLiveAnnouncement("Please correct the highlighted validation errors.");
      return;
    }

    const patch = buildTenantSettingsPatch(settings, draft);
    if (Object.keys(patch).length === 0) {
      return;
    }

    const switchingMode = patch.ai_processing_mode !== undefined;
    const updatedDenyList = patch.adr_deny_list !== undefined;
    const onlyDenyListChanged =
      updatedDenyList && Object.keys(patch).length === 1;

    try {
      const updated = await updateMutation.mutateAsync(patch);
      setDraft(createDraftFromSettings(updated));
      setTouched({});
      setHasAttemptedSubmit(false);
      hydratedTenantIdRef.current = updated.tenant_id;
      lastServerSigRef.current = getEditableSettingsSignature(updated);

      if (switchingMode) {
        setDismissedReindexJobKey(null);
        const targetLabel = getAiModeLabel(updated.ai_processing_mode);
        const message = isReindexActive(updated)
          ? `Switched AI compliance mode to ${targetLabel} (${updated.active_embedding_dimensions}d). Background ADR re-indexing has been queued.`
          : `Switched AI compliance mode to ${targetLabel} (${updated.active_embedding_dimensions}d).`;
        setToast({
          title: "AI compliance mode updated",
          description: message,
        });
        setToastPaused(false);
        setLiveAnnouncement(message);
        announceWithAriaNotify(`AI compliance mode updated. ${message}`);
      } else if (onlyDenyListChanged) {
        const message =
          "Tenant ADR scrubbing rules and custom deny-list have been persisted and recorded in the audit log.";
        setToast({
          title: "ADR deny-list saved",
          description: message,
        });
        setToastPaused(false);
        setLiveAnnouncement(message);
        announceWithAriaNotify(`ADR deny-list saved. ${message}`);
      } else {
        const message = updatedDenyList
          ? "Workspace retention, profile, and ADR deny-list settings have been saved and recorded in the audit log."
          : "Workspace retention and profile settings have been saved and recorded in the audit log.";
        setToast({
          title: "Workspace settings saved",
          description: message,
        });
        setToastPaused(false);
        setLiveAnnouncement(message);
        announceWithAriaNotify(`Workspace settings saved. ${message}`);
      }
    } catch (error) {
      if (isApiHttpError(error) && error.status === 403) {
        setForbiddenFromApi(true);
        setSubmitError(
          "Only Tenant Administrators are permitted to update workspace settings.",
        );
        return;
      }
      const message = isApiHttpError(error)
        ? error.detail || error.message
        : error instanceof Error
          ? error.message
          : "Failed to save workspace settings.";
      setSubmitError(message);
      setLiveAnnouncement(message);
    }
  };

  const headerAction =
    settings && !isAccessForbidden ? (
      <div className="flex flex-wrap items-center gap-2.5">
        <span
          data-testid="workspace-tier-badge"
          className="rounded-lg border border-[#1e293b] bg-[#0c111b] px-3 py-2 font-mono text-[0.6875rem] font-medium uppercase tracking-[0.06em] text-[#d0d5df]"
        >
          Tier: {settings.tier}
        </span>
        <span
          data-testid="workspace-updated-at"
          className="rounded-lg border border-[#1e293b] bg-[#0c111b] px-3 py-2 font-mono text-[0.6875rem] text-[#89978e]"
        >
          Synced {formatRelativeTime(settings.updated_at)}
        </span>
        <button
          type="button"
          onClick={() => void settingsQuery.refetch()}
          disabled={settingsQuery.isFetching}
          data-testid="workspace-settings-refresh-button"
          className="inline-flex h-[34px] items-center gap-1.5 rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-semibold text-[#e2e8f0] transition-colors hover:border-[#39d5e0]/50 hover:bg-[#242b3d] hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599] disabled:opacity-60"
        >
          <RefreshCw
            className={`size-3.5 ${settingsQuery.isFetching ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          <span>Refresh</span>
        </button>
      </div>
    ) : undefined;

  const reindexFailed =
    settings?.reindex_status.trim().toLowerCase() === "failed";

  const denyListChanged =
    settings !== undefined &&
    !areDenyListsEqual(draft.adr_deny_list, settings.adr_deny_list);
  const onlyDenyListDirty =
    Boolean(settings) &&
    denyListChanged &&
    draft.ai_processing_mode === settings?.ai_processing_mode &&
    draft.name.trim() === settings?.name &&
    normalizeAllowedDomain(draft.allowed_domain) ===
      normalizeAllowedDomain(settings?.allowed_domain) &&
    (draft.industry.trim() || null) === (settings?.industry?.trim() || null) &&
    draft.retention_days_input.trim() ===
      String(settings?.retention_days ?? "");

  const footerStatus = (() => {
    if (updateMutation.isPending) {
      return {
        dotClass: "bg-[#38bdf8]",
        textClass: "text-[#7dd3fc]",
        label: "Saving workspace settings...",
      };
    }
    if (submitError) {
      return {
        dotClass: "bg-[#ef4444]",
        textClass: "text-[#fca5a5]",
        label: isWanPolicyError
          ? "Save blocked · Backend rejected non-local WAN endpoint (HTTP 400)"
          : "Save blocked · Review workspace error details above",
      };
    }
    if (visibleErrorCount > 0) {
      return {
        dotClass: "bg-[#ef4444]",
        textClass: "text-[#fca5a5]",
        label: `Fix ${visibleErrorCount} highlighted validation ${
          visibleErrorCount === 1 ? "error" : "errors"
        } before saving`,
      };
    }
    if (modeWillChange) {
      return {
        dotClass: "bg-[#f59e0b]",
        textClass: "text-[#fbbf24]",
        label: `Unsaved changes (${
          isDirty &&
          (draft.retention_days_input.trim() !==
            String(settings?.retention_days ?? "") ||
            draft.name.trim() !== (settings?.name ?? ""))
            ? "AI mode + Policy"
            : "AI mode switch"
        }) · Triggers background re-index`,
      };
    }
    if (isDirty) {
      return {
        dotClass: "bg-[#f59e0b]",
        textClass: "text-[#fbbf24]",
        label: onlyDenyListDirty
          ? "Unsaved ADR deny-list changes"
          : "Unsaved workspace changes",
      };
    }
    if (reindexCurrentlyActive && settings) {
      const counts =
        settings.reindex_total_count > 0
          ? ` (${settings.reindexed_count} / ${settings.reindex_total_count})`
          : "";
      return {
        dotClass: "bg-[#38bdf8]",
        textClass: "text-[#7dd3fc]",
        label: `Background ADR re-indexing active${counts}`,
      };
    }
    if (reindexFailed) {
      return {
        dotClass: "bg-[#ef4444]",
        textClass: "text-[#fca5a5]",
        label: "Last background re-index failed — check provider connectivity",
      };
    }
    return {
      dotClass: "bg-[#00e599]",
      textClass: "text-[#00e599]",
      label: "All changes saved",
    };
  })();

  return (
    <>
      {/* Pre-mounted polite live region fallback for screen reader announcements */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      <div className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8">
        <WorkspaceSettingsHeader action={headerAction} />

      {isAccessForbidden ? (
        <WorkspaceSettingsForbiddenState roleLabel={roleLabel} />
      ) : settingsQuery.isLoading && !settings ? (
        <WorkspaceSettingsLoadingSkeleton />
      ) : settingsQuery.isError && !settings ? (
        <section
          role="alert"
          data-testid="workspace-settings-load-error"
          className="rounded-xl border border-[#f87171]/40 p-5"
          style={{
            background: "linear-gradient(135deg, #211d27 0%, #29202a 100%)",
          }}
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <AlertCircle
                className="mt-0.5 size-[18px] shrink-0 text-[#f87171]"
                aria-hidden="true"
              />
              <div>
                <h2 className="text-[0.9375rem] font-semibold text-[#fef2f2]">
                  Unable to load workspace settings
                </h2>
                <p className="mt-1 text-xs leading-[1.125rem] text-[#fecaca]">
                  {settingsQuery.error instanceof Error
                    ? settingsQuery.error.message
                    : "The workspace settings service could not be reached."}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void settingsQuery.refetch()}
              data-testid="workspace-settings-retry-button"
              className="inline-flex h-[34px] items-center gap-1.5 rounded-lg border border-[#f87171]/40 bg-[#f87171]/15 px-3 text-xs font-semibold text-[#fef2f2] transition-colors hover:bg-[#f87171]/25 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f87171]"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>Retry</span>
            </button>
          </div>
        </section>
      ) : settings ? (
        <>
          <ReindexStatusBanner
            settings={settings}
            isFetching={settingsQuery.isFetching}
            dismissedJobKey={dismissedReindexJobKey}
            onRefresh={() => void settingsQuery.refetch()}
            onDismiss={(jobKey) => setDismissedReindexJobKey(jobKey)}
          />

          {/* 4-Card Status Telemetry Overview */}
          <section
            aria-label="Workspace AI telemetry overview"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
          >
            <GovernanceKpiCard
              tone={isWanPolicyError ? "red" : "mint"}
              label="AI COMPLIANCE MODE"
              badge={isWanPolicyError ? "BLOCKED" : "ACTIVE"}
              valueTestId="active-ai-mode-pill"
              compactValue
              value={`Active: ${settings.ai_processing_mode} (${settings.active_embedding_dimensions}d)`}
              valueColor={isWanPolicyError ? "#f87171" : "#00e599"}
              description={
                isWanPolicyError ? "Fail-closed guard active" : undefined
              }
            />

            <GovernanceKpiCard
              tone="slate"
              label="ACTIVE LLM MODEL"
              badge="INFERENCE"
              valueTestId="active-llm-model"
              compactValue
              value={settings.active_llm_model}
              titleAttr={settings.active_llm_model}
            />

            <GovernanceKpiCard
              tone="mint"
              label="EMBEDDING MODEL"
              badge="VECTORIZER"
              valueTestId="active-embedding-model"
              compactValue
              value={settings.active_embedding_model}
              titleAttr={settings.active_embedding_model}
            />

            <GovernanceKpiCard
              tone={
                isWanPolicyError
                  ? "red"
                  : reindexCurrentlyActive
                    ? "amber"
                    : "slate"
              }
              label="VECTOR PARTITION"
              badge={
                isWanPolicyError
                  ? "WAN BLOCKED"
                  : reindexCurrentlyActive
                    ? "RE-INDEXING"
                    : "HNSW LIVE"
              }
              valueTestId="active-embedding-dimensions"
              compactValue
              value={
                settings.ai_processing_mode === "local_only"
                  ? "embedding_384"
                  : "embedding_1536"
              }
              valueColor="#39d5e0"
            />
          </section>

          <form
            aria-labelledby="workspace-settings-heading"
            onSubmit={handleSubmit}
            noValidate
            data-testid="workspace-settings-form"
            className="flex flex-1 flex-col gap-6"
          >
            {/* Main 2-Column Control Plane Grid */}
            <div className="grid flex-1 grid-cols-1 gap-5 lg:grid-cols-[minmax(0,626fr)_minmax(0,374fr)]">
              {/* LEFT COLUMN: AI Compliance Processing Mode Card */}
              <section
                className={`flex flex-col overflow-hidden rounded-xl border bg-[#111522] ${
                  isWanPolicyError
                    ? "border-[#f87171]/50"
                    : "border-[#292e3d]"
                }`}
              >
                <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
                  <div className="flex items-center gap-2.5">
                    <ShieldCheck
                      className={`h-5 w-5 shrink-0 ${
                        isWanPolicyError
                          ? "text-[#f87171]"
                          : "text-[#00e599]"
                      }`}
                      aria-hidden="true"
                    />
                    <h2 className="text-base font-semibold text-[#e2e8f0]">
                      AI Compliance Processing Mode
                    </h2>
                  </div>

                  {isWanPolicyError ? (
                    <span className="inline-flex shrink-0 items-center gap-1.5 rounded border border-[#f87171]/45 bg-[#2b1018] px-2 py-1 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#fca5a5]">
                      <span
                        className="size-[5px] rounded-full bg-[#f87171]"
                        aria-hidden="true"
                      />
                      <span>Blocked · HTTP 400</span>
                    </span>
                  ) : modeWillChange ? (
                    <span className="inline-flex shrink-0 items-center gap-1.5 rounded border border-[#f4bd58]/40 bg-[#382d20] px-2 py-1 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#f4bd58]">
                      <span
                        className="size-[5px] rounded-full bg-[#f4bd58]"
                        aria-hidden="true"
                      />
                      <span>Switching → {draft.ai_processing_mode}</span>
                    </span>
                  ) : (
                    <span className="inline-flex shrink-0 items-center gap-1.5 rounded border border-[#103c32] bg-[#103c32] px-2 py-1 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#00e599]">
                      <span
                        className="size-[5px] rounded-full bg-[#00e599]"
                        aria-hidden="true"
                      />
                      <span>Active: {settings.ai_processing_mode}</span>
                    </span>
                  )}
                </div>

                <div className="flex flex-1 flex-col justify-between gap-4 p-5">
                  {/* Side-by-Side Comparison Cards */}
                  <fieldset
                    className="grid min-w-0 flex-1 grid-cols-1 items-stretch gap-3 sm:grid-cols-2 [min-inline-size:0]"
                    disabled={!canManageSettings || updateMutation.isPending}
                  >
                    <legend className="sr-only">
                      Select AI compliance processing mode
                    </legend>

                    {/* Cloud ZDR Option Card */}
                    <label
                      htmlFor={cloudModeId}
                      data-testid="ai-mode-card-cloud_zdr"
                      className={`flex min-w-0 cursor-pointer flex-col justify-between gap-4 rounded-lg border p-4 transition-colors ${
                        draft.ai_processing_mode === "cloud_zdr"
                          ? "border-[#00e599]/60"
                          : "border-[#252d3d] bg-[#191e2b] hover:border-[#39d5e0]/40 hover:bg-[#202636]"
                      }`}
                      style={
                        draft.ai_processing_mode === "cloud_zdr"
                          ? {
                              background:
                                GOVERNANCE_TONE_STYLES.mint.cardBackground,
                            }
                          : undefined
                      }
                    >
                      <div className="space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <input
                              id={cloudModeId}
                              type="radio"
                              name="ai_processing_mode"
                              value="cloud_zdr"
                              checked={draft.ai_processing_mode === "cloud_zdr"}
                              onChange={() => handleModeChange("cloud_zdr")}
                              data-testid="ai-mode-option-cloud_zdr"
                              className="size-4 shrink-0 cursor-pointer appearance-none rounded-full border-[1.5px] border-solid border-[#475569] bg-[#0e121e] transition-colors checked:border-[#00e599] checked:bg-[#00e599] checked:shadow-[inset_0_0_0_3.5px_#062a1c] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599] disabled:cursor-not-allowed"
                            />
                            <div className="flex size-7 shrink-0 items-center justify-center rounded-md border border-[#16444c] bg-[#12313a] text-[#39d5e0]">
                              <Cloud
                                className="size-3.5"
                                aria-hidden="true"
                              />
                            </div>
                          </div>

                          {settings.ai_processing_mode === "cloud_zdr" ? (
                            <span className="inline-flex items-center gap-1.5 rounded border border-[#103c32] bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#00e599]">
                              <span
                                className="size-[5px] rounded-full bg-[#00e599]"
                                aria-hidden="true"
                              />
                              <span>Live Mode</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded border border-[#16444c] bg-[#12313a] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#40dce5]">
                              1536d ZDR
                            </span>
                          )}
                        </div>

                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[0.875rem] font-semibold leading-[1.125rem] text-[#e1e6f0]">
                              Cloud ZDR
                            </span>
                            <code className="rounded border border-[#293651] bg-[#182033] px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium text-[#36d5df]">
                              cloud_zdr
                            </code>
                          </div>
                          <p className="mt-1.5 text-xs leading-[1.0625rem] text-[#929bad]">
                            Zero-retention cloud inference.
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 border-t border-[#252d3d]/70 pt-3 font-mono text-[0.6875rem] text-[#929bad]">
                        <span>1536d vectors</span>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#00e599]">No training</span>
                      </div>
                    </label>

                    {/* Local-Only Sovereign Option Card */}
                    <label
                      htmlFor={localModeId}
                      data-testid="ai-mode-card-local_only"
                      className={`flex min-w-0 cursor-pointer flex-col justify-between gap-4 rounded-lg border p-4 transition-colors ${
                        isWanPolicyError
                          ? "border-[#f87171]/60"
                          : draft.ai_processing_mode === "local_only"
                            ? "border-[#00e599]/60"
                            : "border-[#252d3d] bg-[#191e2b] hover:border-[#39d5e0]/40 hover:bg-[#202636]"
                      }`}
                      style={
                        isWanPolicyError
                          ? {
                              background:
                                GOVERNANCE_TONE_STYLES.red.cardBackground,
                            }
                          : draft.ai_processing_mode === "local_only"
                            ? {
                                background:
                                  GOVERNANCE_TONE_STYLES.mint.cardBackground,
                              }
                            : undefined
                      }
                    >
                      <div className="space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <input
                              id={localModeId}
                              type="radio"
                              name="ai_processing_mode"
                              value="local_only"
                              checked={draft.ai_processing_mode === "local_only"}
                              onChange={() => handleModeChange("local_only")}
                              data-testid="ai-mode-option-local_only"
                              className={`size-4 shrink-0 cursor-pointer appearance-none rounded-full border-[1.5px] border-solid transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed ${
                                isWanPolicyError
                                  ? "border-[#f87171] bg-[#2a1216] checked:border-[#f87171] checked:bg-[#f87171] checked:shadow-[inset_0_0_0_3.5px_#2a1216] focus-visible:outline-[#f87171]"
                                  : "border-[#475569] bg-[#0e121e] checked:border-[#00e599] checked:bg-[#00e599] checked:shadow-[inset_0_0_0_3.5px_#062a1c] focus-visible:outline-[#00e599]"
                              }`}
                            />
                            <div
                              className={`flex size-7 shrink-0 items-center justify-center rounded-md border ${
                                isWanPolicyError
                                  ? "border-[#f87171]/40 bg-[#30121b] text-[#f87171]"
                                  : "border-[#103c32] bg-[#103c32] text-[#00e599]"
                              }`}
                            >
                              <Cpu className="size-3.5" aria-hidden="true" />
                            </div>
                          </div>

                          {isWanPolicyError ? (
                            <span className="inline-flex items-center gap-1.5 rounded border border-[#f87171]/50 bg-[#38131d] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#fca5a5]">
                              <span
                                className="size-[5px] rounded-full bg-[#f87171]"
                                aria-hidden="true"
                              />
                              <span>WAN Blocked</span>
                            </span>
                          ) : settings.ai_processing_mode === "local_only" ? (
                            <span className="inline-flex items-center gap-1.5 rounded border border-[#103c32] bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#00e599]">
                              <span
                                className="size-[5px] rounded-full bg-[#00e599]"
                                aria-hidden="true"
                              />
                              <span>Live Mode</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded border border-[#f4bd58]/40 bg-[#382d20] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#f4bd58]">
                              Zero WAN
                            </span>
                          )}
                        </div>

                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[0.875rem] font-semibold leading-[1.125rem] text-[#e1e6f0]">
                              Local-Only Sovereign
                            </span>
                            <code
                              className={`rounded border border-[#293651] bg-[#182033] px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium ${
                                isWanPolicyError
                                  ? "text-[#fca5a5]"
                                  : "text-[#00e599]"
                              }`}
                            >
                              local_only
                            </code>
                          </div>
                          <p className="mt-1.5 text-xs leading-[1.0625rem] text-[#929bad]">
                            Private network inference only.
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 border-t border-[#252d3d]/70 pt-3 font-mono text-[0.6875rem] text-[#929bad]">
                        <span>384d vectors</span>
                        <span aria-hidden="true">·</span>
                        <span
                          className={
                            isWanPolicyError ? "text-[#f87171]" : "text-[#fbbf24]"
                          }
                        >
                          {isWanPolicyError ? "WAN Blocked" : "No WAN"}
                        </span>
                      </div>
                    </label>
                  </fieldset>

                  {/* Bottom Contextual Callout (HTTP 400 Error or Mode Switch Warning only) */}
                  {submitError && isWanPolicyError ? (
                    <div
                      role="alert"
                      data-testid="workspace-settings-submit-error"
                      className="flex items-start gap-2.5 rounded-lg border border-[#f87171]/45 bg-[#241015] px-3.5 py-2.5"
                    >
                      <AlertTriangle
                        className="mt-0.5 size-4 shrink-0 text-[#f87171]"
                        aria-hidden="true"
                      />
                      <div className="space-y-1">
                        <p className="text-xs font-semibold leading-4 text-[#fee2e2]">
                          HTTP 400 · Fail-Closed Local-Only Policy Violation
                        </p>
                        <p className="text-[0.6875rem] leading-4 text-[#fecaca]">
                          {submitError}
                        </p>
                      </div>
                    </div>
                  ) : modeWillChange ? (
                    <div
                      data-testid="ai-mode-switch-warning"
                      className="flex items-start gap-2.5 rounded-lg border border-[#f4bd58]/45 bg-[#382d20]/60 px-3.5 py-2.5"
                    >
                      <AlertTriangle
                        className="mt-0.5 size-4 shrink-0 text-[#f4bd58]"
                        aria-hidden="true"
                      />
                      <p className="text-xs leading-[1.0625rem] text-[#fde68a]">
                        Saving immediately starts background ADR re-indexing into the{" "}
                        {draft.ai_processing_mode === "local_only"
                          ? "384d local"
                          : "1536d Cloud ZDR"}{" "}
                        index.
                      </p>
                    </div>
                  ) : null}
                </div>
              </section>

              {/* RIGHT COLUMN: Tenant Data Retention + Organization Identity */}
              <div className="flex min-w-0 flex-col gap-5">
                {/* Card A: Tenant Data Retention */}
                <section
                  className={`flex flex-col overflow-hidden rounded-xl border bg-[#111522] ${
                    retentionHasError
                      ? "border-[#f87171]/55"
                      : "border-[#292e3d]"
                  }`}
                >
                  <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <Database
                        className={`h-4 w-4 shrink-0 ${
                          retentionHasError
                            ? "text-[#f87171]"
                            : "text-[#39d5e0]"
                        }`}
                        aria-hidden="true"
                      />
                      <h2 className="text-base font-semibold text-[#e2e8f0]">
                        Tenant Data Retention
                      </h2>
                    </div>

                    <span
                      data-testid="retention-duration-preview"
                      className={`shrink-0 rounded border px-2 py-1 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.03em] ${
                        retentionValid && parsedRetentionDays !== null
                          ? "border-[#103c32] bg-[#103c32] text-[#00e599]"
                          : "border-[#f87171]/50 bg-[#2b1018] text-[#fca5a5]"
                      }`}
                    >
                      {retentionValid && parsedRetentionDays !== null
                        ? formatRetentionDuration(parsedRetentionDays)
                        : "Out of range"}
                    </span>
                  </div>

                  <div className="space-y-3 p-5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <label htmlFor={retentionId} className="sr-only">
                          Retention Period (Days)
                        </label>
                        <input
                          ref={retentionInputRef}
                          id={retentionId}
                          name="retention_days"
                          type="text"
                          inputMode="numeric"
                          enterKeyHint="done"
                          required
                          value={draft.retention_days_input}
                          onChange={(e) => {
                            setDraft((prev) => ({
                              ...prev,
                              retention_days_input: e.target.value,
                            }));
                            setSubmitError(null);
                          }}
                          onBlur={() =>
                            setTouched((prev) => ({
                              ...prev,
                              retention_days: true,
                            }))
                          }
                          aria-invalid={retentionHasError ? "true" : "false"}
                          aria-describedby={
                            retentionHasError
                              ? `${retentionHintId} ${retentionErrorId}`
                              : retentionHintId
                          }
                          data-testid="retention-days-input"
                          className={`h-[34px] w-[108px] rounded-lg border border-solid px-3 font-mono text-[0.84375rem] font-bold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${
                            retentionHasError
                              ? "border-[#f87171] bg-[#1c0d13] text-[#fca5a5] focus-visible:outline-[#f87171]"
                              : "border-[#252d3d] bg-[#0e121e] text-[#e2e8f0] focus-visible:border-[#00e599] focus-visible:outline-[#00e599]"
                          }`}
                        />
                        <span className="font-mono text-[0.6875rem] text-[#929bad]">
                          days
                        </span>
                      </div>

                      <span
                        id={retentionHintId}
                        className={`font-mono text-[0.6875rem] ${
                          retentionHasError ? "text-[#f87171]" : "text-[#929bad]"
                        }`}
                      >
                        Range: {TENANT_RETENTION_MIN_DAYS} –{" "}
                        {TENANT_RETENTION_MAX_DAYS}d
                      </span>
                    </div>

                    {retentionHasError && (
                      <div className="flex items-center gap-1.5">
                        <AlertTriangle
                          className="size-3 shrink-0 text-[#f87171]"
                          aria-hidden="true"
                        />
                        <p
                          id={retentionErrorId}
                          data-testid="retention-days-error"
                          className="text-[0.6875rem] font-medium leading-[0.875rem] text-[#fca5a5]"
                        >
                          {allValidationErrors.retention_days}
                        </p>
                      </div>
                    )}

                    {/* Visual Retention Scale + Ticks */}
                    <div className="space-y-1">
                      <div
                        className="h-[6px] w-full overflow-clip rounded-full bg-[#191e2b]"
                        aria-hidden="true"
                      >
                        <div
                          className={`h-full rounded-full transition-[width] duration-200 ${
                            retentionHasError || !retentionValid
                              ? "bg-[#f87171]"
                              : "bg-[#00e599]"
                          }`}
                          style={{ width: `${retentionScalePercent}%` }}
                        />
                      </div>
                      <div
                        className="flex items-center justify-between font-mono text-[0.6875rem] leading-[11px] text-[#69778f]"
                        aria-hidden="true"
                      >
                        {RETENTION_SCALE_TICKS.map((tick) => (
                          <span key={tick}>{tick}</span>
                        ))}
                      </div>
                    </div>

                    {/* Quick Presets */}
                    <div className="grid grid-cols-5 gap-1.5">
                      {TENANT_RETENTION_PRESETS.map((preset) => {
                        const isSelected = parsedRetentionDays === preset.days;
                        return (
                          <button
                            key={preset.days}
                            type="button"
                            onClick={() =>
                              handleRetentionPresetClick(preset.days)
                            }
                            aria-pressed={isSelected}
                            aria-label={`Set retention to ${preset.label}`}
                            data-testid={`retention-preset-${preset.days}`}
                            className={`flex h-[28px] items-center justify-center rounded-md border font-mono text-[0.6875rem] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599] ${
                              isSelected
                                ? "border-[#00e599] bg-[#103c32] font-bold text-[#00e599]"
                                : "border-[#252d3d] bg-[#191e2b] font-medium text-[#cbd5e1] hover:border-[#39d5e0]/40 hover:text-white"
                            }`}
                          >
                            {preset.shortLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </section>

                {/* Card B: Organization Identity */}
                <section
                  className={`flex flex-1 flex-col overflow-hidden rounded-xl border bg-[#111522] ${
                    orgCardHasError ? "border-[#f87171]/45" : "border-[#292e3d]"
                  }`}
                >
                  <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <Building2
                        className={`h-4 w-4 shrink-0 ${
                          orgCardHasError
                            ? "text-[#f87171]"
                            : "text-[#00e599]"
                        }`}
                        aria-hidden="true"
                      />
                      <h2 className="text-base font-semibold text-[#e2e8f0]">
                        Organization Identity
                      </h2>
                    </div>

                    {domainHasError ? (
                      <span className="inline-flex shrink-0 items-center rounded border border-[#f87171]/45 bg-[#2b1018] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#fca5a5]">
                        Invalid Domain
                      </span>
                    ) : orgCardHasError ? (
                      <span className="inline-flex shrink-0 items-center rounded border border-[#f87171]/45 bg-[#2b1018] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#fca5a5]">
                        Check Fields
                      </span>
                    ) : (
                      <span className="inline-flex shrink-0 items-center gap-1.5 rounded border border-[#103c32] bg-[#103c32] px-2 py-0.5 font-mono text-[0.6875rem] font-bold uppercase tracking-[0.04em] text-[#00e599]">
                        <span
                          className="size-[5px] rounded-full bg-[#00e599]"
                          aria-hidden="true"
                        />
                        <span>{settings.status}</span>
                      </span>
                    )}
                  </div>

                  <div className="flex flex-1 flex-col justify-between gap-3 p-5">
                    <div className="space-y-3">
                      {/* Organization Name */}
                      <div>
                        <label
                          htmlFor={nameId}
                          className="block font-mono text-[0.6875rem] tracking-[0.08em] text-[#929bad]"
                        >
                          ORGANIZATION NAME{" "}
                          <span className="text-[#f87171]" aria-hidden="true">
                            *
                          </span>
                        </label>
                        <span id={nameHintId} className="sr-only">
                          2 to 255 characters
                        </span>
                        <input
                          ref={nameInputRef}
                          id={nameId}
                          name="name"
                          type="text"
                          required
                          minLength={2}
                          maxLength={255}
                          autoComplete="organization"
                          value={draft.name}
                          onChange={(e) => {
                            setDraft((prev) => ({
                              ...prev,
                              name: e.target.value,
                            }));
                            setSubmitError(null);
                          }}
                          onBlur={() =>
                            setTouched((prev) => ({ ...prev, name: true }))
                          }
                          aria-invalid={
                            isFieldErrorVisible("name") ? "true" : "false"
                          }
                          aria-describedby={
                            isFieldErrorVisible("name")
                              ? `${nameHintId} ${nameErrorId}`
                              : nameHintId
                          }
                          data-testid="workspace-name-input"
                          className={`mt-1 h-[34px] w-full rounded-lg border border-solid px-3 text-xs transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${
                            isFieldErrorVisible("name")
                              ? "border-[#f87171] bg-[#1c0d13] text-[#fca5a5] focus-visible:outline-[#f87171]"
                              : "border-[#252d3d] bg-[#0e121e] text-[#e2e8f0] focus-visible:border-[#00e599] focus-visible:outline-[#00e599]"
                          }`}
                        />
                        {isFieldErrorVisible("name") && (
                          <p
                            id={nameErrorId}
                            data-testid="workspace-name-error"
                            className="mt-1 text-[0.6875rem] font-medium text-[#fca5a5]"
                          >
                            {allValidationErrors.name}
                          </p>
                        )}
                      </div>

                      {/* Allowed SSO Domain & Industry 2-Column Row */}
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div>
                          <label
                            htmlFor={domainId}
                            className={`block font-mono text-[0.6875rem] tracking-[0.06em] ${
                              domainHasError ? "text-[#fca5a5]" : "text-[#929bad]"
                            }`}
                          >
                            ALLOWED SSO DOMAIN
                          </label>
                          <span id={domainHintId} className="sr-only">
                            Optional domain such as company.com without https://
                          </span>
                          <input
                            ref={domainInputRef}
                            id={domainId}
                            name="allowed_domain"
                            type="text"
                            maxLength={255}
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            placeholder="company.com"
                            value={draft.allowed_domain}
                            onChange={(e) => {
                              setDraft((prev) => ({
                                ...prev,
                                allowed_domain: e.target.value,
                              }));
                              setSubmitError(null);
                            }}
                            onBlur={() =>
                              setTouched((prev) => ({
                                ...prev,
                                allowed_domain: true,
                              }))
                            }
                            aria-invalid={domainHasError ? "true" : "false"}
                            aria-describedby={
                              domainHasError
                                ? `${domainHintId} ${domainErrorId}`
                                : domainHintId
                            }
                            data-testid="workspace-domain-input"
                            className={`mt-1 h-[34px] w-full rounded-lg border border-solid px-2.5 font-mono text-[0.6875rem] placeholder:text-[#69778f] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${
                              domainHasError
                                ? "border-[#f87171] bg-[#1c0d13] text-[#fca5a5] focus-visible:outline-[#f87171]"
                                : "border-[#252d3d] bg-[#0e121e] text-[#e2e8f0] focus-visible:border-[#00e599] focus-visible:outline-[#00e599]"
                            }`}
                          />
                          {domainHasError && (
                            <p
                              id={domainErrorId}
                              data-testid="workspace-domain-error"
                              className="mt-1 text-[0.6875rem] font-medium leading-[13px] text-[#f87171]"
                            >
                              {allValidationErrors.allowed_domain}
                            </p>
                          )}
                        </div>

                        <div>
                          <label
                            htmlFor={industryId}
                            className="block font-mono text-[0.6875rem] tracking-[0.06em] text-[#929bad]"
                          >
                            INDUSTRY
                          </label>
                          <input
                            ref={industryInputRef}
                            id={industryId}
                            name="industry"
                            type="text"
                            maxLength={255}
                            placeholder="FinTech, SaaS..."
                            value={draft.industry}
                            onChange={(e) => {
                              setDraft((prev) => ({
                                ...prev,
                                industry: e.target.value,
                              }));
                              setSubmitError(null);
                            }}
                            onBlur={() =>
                              setTouched((prev) => ({ ...prev, industry: true }))
                            }
                            aria-invalid={
                              isFieldErrorVisible("industry") ? "true" : "false"
                            }
                            aria-describedby={
                              isFieldErrorVisible("industry")
                                ? industryErrorId
                                : undefined
                            }
                            data-testid="workspace-industry-input"
                            className={`mt-1 h-[34px] w-full rounded-lg border border-solid px-2.5 text-[0.71875rem] placeholder:text-[#69778f] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${
                              isFieldErrorVisible("industry")
                                ? "border-[#f87171] bg-[#1c0d13] text-[#fca5a5] focus-visible:outline-[#f87171]"
                                : "border-[#252d3d] bg-[#0e121e] text-[#e2e8f0] focus-visible:border-[#00e599] focus-visible:outline-[#00e599]"
                            }`}
                          />
                          {isFieldErrorVisible("industry") && (
                            <p
                              id={industryErrorId}
                              data-testid="workspace-industry-error"
                              className="mt-1 text-[0.6875rem] font-medium text-[#fca5a5]"
                            >
                              {allValidationErrors.industry}
                            </p>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Inset Tenant Metadata Strip */}
                    <dl className="space-y-1.5 rounded-lg border border-[#252d3d] bg-[#0e121e] px-3 py-2.5 font-mono">
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-[0.6875rem] uppercase tracking-[0.04em] text-[#929bad]">
                          Tenant Slug
                        </dt>
                        <dd
                          data-testid="workspace-slug-value"
                          className="truncate text-[0.6875rem] font-medium text-[#cbd5e1]"
                          title={settings.slug}
                        >
                          {settings.slug}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-[0.6875rem] uppercase tracking-[0.04em] text-[#929bad]">
                          Project Quota
                        </dt>
                        <dd
                          data-testid="workspace-max-projects-value"
                          className="text-[0.6875rem] font-medium text-[#00e599]"
                        >
                          max {settings.max_projects} projects
                        </dd>
                      </div>
                    </dl>
                  </div>
                </section>
              </div>
            </div>

            {/* ADR Scrubbing & Custom Deny-List Panel */}
            <AdrDenyListPanel
              value={draft.adr_deny_list}
              baseline={normalizeTenantDenyList(settings.adr_deny_list)}
              tenantName={draft.name}
              tenantSlug={settings.slug}
              allowedDomain={normalizeAllowedDomain(draft.allowed_domain)}
              disabled={!canManageSettings || updateMutation.isPending}
              onChange={(nextDenyList) => {
                setDraft((prev) => ({ ...prev, adr_deny_list: nextDenyList }));
                setSubmitError(null);
              }}
              onAnnounce={(message) => setLiveAnnouncement(message)}
            />

            {/* Non-WAN Server Error Banner (fallback above footer) */}
            {submitError && !isWanPolicyError && (
              <div
                role="alert"
                data-testid="workspace-settings-submit-error"
                className="flex items-start gap-2.5 rounded-xl border border-[#f87171]/45 bg-[#241015] px-4 py-3 text-xs leading-4 text-[#fca5a5]"
              >
                <AlertCircle
                  className="mt-0.5 size-4 shrink-0 text-[#f87171]"
                  aria-hidden="true"
                />
                <span>{submitError}</span>
              </div>
            )}

            {/* Unified Bottom Action Footer Bar */}
            <div className="flex min-h-[54px] flex-wrap items-center justify-between gap-3 rounded-xl border border-[#292e3d] bg-[#0e121e] px-5 py-3">
              <div
                className={`flex items-center gap-2 font-mono text-[0.6875rem] ${footerStatus.textClass}`}
              >
                <span
                  className={`size-[6px] shrink-0 rounded-full ${footerStatus.dotClass}`}
                  aria-hidden="true"
                />
                <span>{footerStatus.label}</span>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleDiscard}
                  disabled={!isDirty || updateMutation.isPending}
                  data-testid="workspace-settings-discard-button"
                  className="inline-flex h-[34px] items-center justify-center rounded-lg border border-[#292e3d] bg-[#1d2230] px-4 text-xs font-semibold text-[#cbd5e1] transition-colors hover:border-[#334155] hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599] disabled:cursor-not-allowed disabled:border-[#1e2636] disabled:bg-[#111522] disabled:text-[#475569]"
                >
                  Discard
                </button>
                <button
                  type="submit"
                  disabled={!isDirty || updateMutation.isPending}
                  data-testid="workspace-settings-save-button"
                  className="inline-flex h-[34px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599] disabled:cursor-not-allowed disabled:bg-[#252d40] disabled:text-[#69778f]"
                >
                  {updateMutation.isPending ? (
                    <>
                      <Loader2
                        className="size-3.5 animate-spin"
                        aria-hidden="true"
                      />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>Save Changes</span>
                  )}
                </button>
              </div>
            </div>
          </form>
        </>
      ) : null}
      </div>

      <div
        role="region"
        aria-label="Notifications"
        className="pointer-events-none fixed right-3 top-[60px] z-[80] !mt-0 sm:right-[24px]"
      >
        {toast && (
          <div
            role="status"
            data-testid="workspace-settings-toast"
            onMouseEnter={() => setToastPaused(true)}
            onMouseLeave={() => setToastPaused(false)}
            onFocusCapture={() => setToastPaused(true)}
            onBlurCapture={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) {
                setToastPaused(false);
              }
            }}
            className="pointer-events-auto flex w-[min(392px,calc(100vw-32px))] items-start justify-between gap-[10px] rounded-[10px] border border-[#00e599]/55 bg-[#081d21] px-[13px] py-[10px] text-[#e2e8f0] shadow-[0_12px_28px_rgba(0,0,0,0.65)]"
          >
            <div className="flex items-start gap-[10px]">
              <CheckCircle2
                className="mt-[1px] size-[15px] shrink-0 text-[#00e599]"
                aria-hidden="true"
              />
              <div>
                <p className="text-[0.71875rem] font-semibold leading-[0.9375rem] text-[#f8fafc]">
                  {toast.title}
                </p>
                <p className="mt-[2px] text-[0.6875rem] leading-[0.875rem] text-[#94a3b8]">
                  {toast.description}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Dismiss notification"
              className="flex size-[22px] shrink-0 items-center justify-center rounded-[5px] text-[#94a3b8] transition-colors hover:bg-white/[0.06] hover:text-[#f8fafc] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00e599]"
            >
              <X className="size-[13px]" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </>
  );
}
