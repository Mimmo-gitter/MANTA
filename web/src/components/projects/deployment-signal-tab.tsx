"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Rocket,
  RotateCcw,
  X,
} from "lucide-react";
import { GOVERNANCE_TONE_STYLES } from "@/components/ui/governance-theme";
import { isApiHttpError } from "@/lib/api-client";
import { formatRelativeTime } from "@/lib/projects-api";
import { getApiBaseUrl } from "@/lib/runtime-config";
import {
  useDeploymentSignalQuery,
  useUpdateDeploymentSignalMutation,
} from "@/hooks/use-projects";
import { usePermissions } from "@/hooks/use-permissions";
import { getPrimaryRoleLabel } from "@/lib/permissions";
import type { DeploymentSignalType, ProjectItem } from "@/types/project";

const SIGNAL_LABELS: Record<DeploymentSignalType, string> = {
  github_deployments_api: "GitHub Deployments API",
  argocd_postsync_webhook: "ArgoCD / GitOps Webhook",
  direct_deployment_api: "Direct Deployment Ingestion API",
};

function normalizeSignal(value?: string | null): DeploymentSignalType {
  if (
    value === "argocd_postsync_webhook" ||
    value === "direct_deployment_api"
  ) {
    return value;
  }
  return "github_deployments_api";
}

export function DeploymentSignalTab({ project }: { project: ProjectItem }) {
  const { can, roles } = usePermissions();
  const isTenantAdmin = can("MANAGE_WEBHOOK_INTEGRATIONS");
  const roleLabel = getPrimaryRoleLabel(roles);

  const signalQuery = useDeploymentSignalQuery(project.id);
  const updateMutation = useUpdateDeploymentSignalMutation(project.id);

  const authoritativeSignal = normalizeSignal(
    signalQuery.data?.authoritative_deployment_signal ||
      project.authoritative_deployment_signal ||
      project.authoritative_cd_signal,
  );

  const [selectedSignal, setSelectedSignal] =
    useState<DeploymentSignalType>(authoritativeSignal);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [toastInfo, setToastInfo] = useState<{
    message: string;
    previousSignal: DeploymentSignalType | null;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setSelectedSignal(authoritativeSignal);
  }, [authoritativeSignal]);

  useEffect(() => {
    if (!toastInfo) return;
    const timer = window.setTimeout(() => setToastInfo(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toastInfo]);

  const isDirty = selectedSignal !== authoritativeSignal;
  const apiUrl = getApiBaseUrl();
  const gitopsWebhookUrl = `${apiUrl}/api/v1/webhooks/gitops`;
  const directApiEndpoint = `${apiUrl}/api/v1/projects/${project.id}/deployments`;
  const directApiCurl = `curl -X POST ${directApiEndpoint} -H "Authorization: Bearer <SERVICE_TOKEN>" -H "Content-Type: application/json" -d '{"commit_sha":"'$SHA'"}'`;
  const lastUpdatedLabel = formatRelativeTime(
    signalQuery.data?.updated_at || project.updated_at,
  );

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setErrorMessage("Clipboard access unavailable in this browser context.");
    }
  };

  const handleSave = async () => {
    if (!isTenantAdmin || !isDirty) return;
    setErrorMessage(null);
    const previousSignal = authoritativeSignal;

    try {
      await updateMutation.mutateAsync({
        authoritative_deployment_signal: selectedSignal,
      });
      setToastInfo({
        message: `Authoritative deployment signal saved (${SIGNAL_LABELS[selectedSignal]}).`,
        previousSignal,
      });
    } catch (error) {
      if (isApiHttpError(error) && error.status === 403) {
        setErrorMessage(
          "Only Tenant Administrators can update the authoritative deployment signal.",
        );
        return;
      }
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Failed to save deployment signal configuration.",
      );
    }
  };

  const handleUndo = async () => {
    if (!toastInfo?.previousSignal || !isTenantAdmin) return;
    const revertTarget = toastInfo.previousSignal;
    setToastInfo(null);
    setErrorMessage(null);
    try {
      await updateMutation.mutateAsync({
        authoritative_deployment_signal: revertTarget,
      });
      setSelectedSignal(revertTarget);
      setToastInfo({
        message: `Reverted deployment signal to ${SIGNAL_LABELS[revertTarget]}.`,
        previousSignal: null,
      });
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Failed to revert deployment signal.",
      );
    }
  };

  return (
    <div className="min-w-0 space-y-5">
      <div className="min-w-0 overflow-hidden rounded-xl border border-[#292e3d] bg-[#111522]">
        <div className="flex min-h-[50px] flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] bg-[#1d2230] px-5 py-2.5">
          <div className="flex items-center gap-2.5">
            <Rocket className="h-5 w-5 text-[#39d5e0]" aria-hidden="true" />
            <h2 className="text-base font-semibold text-[#e2e8f0]">
              Authoritative Production Deployment Signal
            </h2>
          </div>
          <span
            data-testid="deployment-signal-updated-at"
            className="rounded border border-[#252d3d] bg-[#0e121e] px-2.5 py-1 font-mono text-[0.6875rem] text-[#929bad]"
          >
            Updated {lastUpdatedLabel}
          </span>
        </div>

        <div className="space-y-4 p-5">
          {/* Read-only banner for non-admins */}
          {!isTenantAdmin && (
            <div
              role="status"
              data-testid="deployment-signal-readonly-banner"
              className="flex flex-wrap items-center gap-2.5 rounded-lg border border-[#f4bd58]/40 bg-[#382d20]/60 px-3.5 py-2.5 text-xs text-[#fde68a]"
            >
              <span className="rounded border border-[#f4bd58]/50 bg-[#382d20] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase tracking-[0.5px] text-[#f4bd58]">
                Read-Only
              </span>
              <span className="rounded border border-[#293651] bg-[#182033] px-2 py-0.5 font-mono text-[0.6875rem] uppercase text-[#cbd5e1]">
                Role: {roleLabel}
              </span>
              <span>
                Only Tenant Administrators can change deployment signal settings.
              </span>
            </div>
          )}

          {signalQuery.isError && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg border border-[#f87171]/40 bg-[#f87171]/10 px-3.5 py-2 text-xs text-[#fca5a5]"
            >
              <AlertCircle className="size-3.5 shrink-0 text-[#f87171]" aria-hidden="true" />
              <span>
                Could not refresh deployment signal status from server; displaying
                cached project value.
              </span>
            </div>
          )}

          {/* Radio Option Cards */}
          <fieldset
            className="w-full min-w-0 space-y-2.5 [min-inline-size:0]"
            disabled={!isTenantAdmin}
          >
            <legend className="sr-only">
              Authoritative production deployment signal source
            </legend>

            {/* Option 1: GitHub Deployments API */}
            <label
              className={`block w-full min-w-0 rounded-lg border p-4 transition-colors ${
                !isTenantAdmin ? "cursor-not-allowed opacity-85" : "cursor-pointer"
              } ${
                selectedSignal === "github_deployments_api"
                  ? "border-[#00e599]/60"
                  : "border-[#252d3d] bg-[#191e2b] hover:border-[#39d5e0]/40 hover:bg-[#202636]"
              }`}
              style={
                selectedSignal === "github_deployments_api"
                  ? { background: GOVERNANCE_TONE_STYLES.mint.cardBackground }
                  : undefined
              }
            >
              <div className="flex items-start gap-3">
                <input
                  type="radio"
                  name="deployment-signal"
                  value="github_deployments_api"
                  checked={selectedSignal === "github_deployments_api"}
                  onChange={() => {
                    setSelectedSignal("github_deployments_api");
                    setErrorMessage(null);
                  }}
                  disabled={!isTenantAdmin}
                  aria-disabled={!isTenantAdmin}
                  data-testid="signal-option-github_deployments_api"
                  className="mt-[3px] size-[16px] shrink-0 cursor-pointer appearance-none rounded-full border-[1.5px] border-[#475569] border-solid bg-transparent bg-none text-[#00e599] transition-colors checked:border-[#00e599] checked:bg-[#00e599] checked:shadow-[inset_0_0_0_3px_#0a141d] focus:outline-none focus:ring-0 focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0e18] disabled:cursor-not-allowed"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-[#e1e6f0]">
                      GitHub Deployments API
                    </span>
                    <span className="rounded border border-[#103c32] bg-[#103c32] px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold uppercase text-[#00e599]">
                      Recommended
                    </span>
                    <code className="max-w-full rounded border border-[#252d3d] bg-[#0e121e] px-2 py-0.5 font-mono text-[0.6875rem] text-[#36d5df] [overflow-wrap:anywhere]">
                      environment=&quot;production&quot; · deployment_status: success
                    </code>
                  </div>
                  <p className="mt-1 text-xs text-[#929bad]">
                    Listens to verified GitHub Deployment Status events.
                  </p>
                </div>
              </div>
            </label>

            {/* Option 2: ArgoCD / GitOps Webhook */}
            <label
              className={`block w-full min-w-0 rounded-lg border p-4 transition-colors ${
                !isTenantAdmin ? "cursor-not-allowed opacity-85" : "cursor-pointer"
              } ${
                selectedSignal === "argocd_postsync_webhook"
                  ? "border-[#00e599]/60"
                  : "border-[#252d3d] bg-[#191e2b] hover:border-[#39d5e0]/40 hover:bg-[#202636]"
              }`}
              style={
                selectedSignal === "argocd_postsync_webhook"
                  ? { background: GOVERNANCE_TONE_STYLES.mint.cardBackground }
                  : undefined
              }
            >
              <div className="flex items-start gap-3">
                <input
                  type="radio"
                  name="deployment-signal"
                  value="argocd_postsync_webhook"
                  checked={selectedSignal === "argocd_postsync_webhook"}
                  onChange={() => {
                    setSelectedSignal("argocd_postsync_webhook");
                    setErrorMessage(null);
                  }}
                  disabled={!isTenantAdmin}
                  aria-disabled={!isTenantAdmin}
                  data-testid="signal-option-argocd_postsync_webhook"
                  className="mt-[3px] size-[16px] shrink-0 cursor-pointer appearance-none rounded-full border-[1.5px] border-[#475569] border-solid bg-transparent bg-none text-[#00e599] transition-colors checked:border-[#00e599] checked:bg-[#00e599] checked:shadow-[inset_0_0_0_3px_#0a141d] focus:outline-none focus:ring-0 focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0e18] disabled:cursor-not-allowed"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-[#e1e6f0]">
                      ArgoCD / GitOps Webhook
                    </span>
                    <code className="max-w-full rounded border border-[#252d3d] bg-[#0e121e] px-2 py-0.5 font-mono text-[0.6875rem] text-[#36d5df] [overflow-wrap:anywhere]">
                      /api/v1/webhooks/gitops · PostSync wave completion
                    </code>
                  </div>
                  <p className="mt-1 text-xs text-[#929bad]">
                    Ingests PostSync completion webhooks from ArgoCD.
                  </p>

                  {selectedSignal === "argocd_postsync_webhook" && (
                    <div className="mt-3 min-w-0 space-y-2 rounded-lg border border-[#252d3d] bg-[#0e121e] p-3">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="text-[0.6875rem] text-[#929bad]">
                          Webhook URL:
                        </span>
                        <code className="max-w-full rounded border border-[#252d3d] bg-[#111522] px-2 py-1 font-mono text-[0.6875rem] text-[#e2e8f0] [overflow-wrap:anywhere]">
                          {gitopsWebhookUrl}
                        </code>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.preventDefault();
                            handleCopy("argocd-url", gitopsWebhookUrl);
                          }}
                          className="inline-flex h-[26px] items-center gap-1 rounded border border-[#103c32] bg-[#103c32] px-2 font-mono text-[0.6875rem] font-medium text-[#00e599] hover:bg-[#144a3d]"
                        >
                          {copiedKey === "argocd-url" ? (
                            <Check className="size-[11px]" aria-hidden="true" />
                          ) : (
                            <Copy className="size-[11px]" aria-hidden="true" />
                          )}
                          <span>
                            {copiedKey === "argocd-url" ? "Copied" : "Copy URL"}
                          </span>
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[0.6875rem] text-[#929bad]">
                        <span>Active Filters:</span>
                        <code className="rounded border border-[#252d3d] bg-[#111522] px-1.5 py-0.5 font-mono text-[0.6875rem] text-[#cbd5e1]">
                          sync_status: Succeeded
                        </code>
                        <code className="rounded border border-[#252d3d] bg-[#111522] px-1.5 py-0.5 font-mono text-[0.6875rem] text-[#cbd5e1]">
                          phase: PostSync
                        </code>
                        {isTenantAdmin && (
                          <Link
                            href="/integrations"
                            className="ml-auto font-mono text-[0.6875rem] text-[#00e599] hover:underline"
                          >
                            Manage webhook secrets in Integrations -&gt;
                          </Link>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </label>

            {/* Option 3: Direct Deployment Ingestion API */}
            <label
              className={`block w-full min-w-0 rounded-lg border p-4 transition-colors ${
                !isTenantAdmin ? "cursor-not-allowed opacity-85" : "cursor-pointer"
              } ${
                selectedSignal === "direct_deployment_api"
                  ? "border-[#00e599]/60"
                  : "border-[#252d3d] bg-[#191e2b] hover:border-[#39d5e0]/40 hover:bg-[#202636]"
              }`}
              style={
                selectedSignal === "direct_deployment_api"
                  ? { background: GOVERNANCE_TONE_STYLES.mint.cardBackground }
                  : undefined
              }
            >
              <div className="flex items-start gap-3">
                <input
                  type="radio"
                  name="deployment-signal"
                  value="direct_deployment_api"
                  checked={selectedSignal === "direct_deployment_api"}
                  onChange={() => {
                    setSelectedSignal("direct_deployment_api");
                    setErrorMessage(null);
                  }}
                  disabled={!isTenantAdmin}
                  aria-disabled={!isTenantAdmin}
                  data-testid="signal-option-direct_deployment_api"
                  className="mt-[3px] size-[16px] shrink-0 cursor-pointer appearance-none rounded-full border-[1.5px] border-[#475569] border-solid bg-transparent bg-none text-[#00e599] transition-colors checked:border-[#00e599] checked:bg-[#00e599] checked:shadow-[inset_0_0_0_3px_#0a141d] focus:outline-none focus:ring-0 focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0e18] disabled:cursor-not-allowed"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-[#e1e6f0]">
                      Direct Deployment Ingestion API
                    </span>
                    <code className="max-w-full rounded border border-[#252d3d] bg-[#0e121e] px-2 py-0.5 font-mono text-[0.6875rem] text-[#36d5df] [overflow-wrap:anywhere]">
                      POST /api/v1/projects/{project.id}/deployments
                    </code>
                  </div>
                  <p className="mt-1 text-xs text-[#929bad]">
                    Push deployment events from CI/CD runners via API.
                  </p>

                  {selectedSignal === "direct_deployment_api" && (
                    <div className="mt-3 min-w-0 space-y-2 rounded-lg border border-[#252d3d] bg-[#0e121e] p-3">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="text-[0.6875rem] text-[#929bad]">
                          Endpoint:
                        </span>
                        <code className="max-w-full rounded border border-[#252d3d] bg-[#111522] px-2 py-1 font-mono text-[0.6875rem] text-[#e2e8f0] [overflow-wrap:anywhere]">
                          POST {directApiEndpoint}
                        </code>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.preventDefault();
                            handleCopy("direct-url", directApiEndpoint);
                          }}
                          className="inline-flex h-[26px] items-center gap-1 rounded border border-[#103c32] bg-[#103c32] px-2 font-mono text-[0.6875rem] font-medium text-[#00e599] hover:bg-[#144a3d]"
                        >
                          {copiedKey === "direct-url" ? (
                            <Check className="size-[11px]" aria-hidden="true" />
                          ) : (
                            <Copy className="size-[11px]" aria-hidden="true" />
                          )}
                          <span>
                            {copiedKey === "direct-url" ? "Copied" : "Copy Endpoint"}
                          </span>
                        </button>
                      </div>
                      <div className="flex min-w-0 items-center justify-between gap-2.5 rounded border border-[#252d3d] bg-[#111522] px-2.5 py-1.5">
                        <code
                          title={directApiCurl}
                          className="min-w-0 flex-1 truncate font-mono text-[0.6875rem] text-[#929bad]"
                        >
                          {directApiCurl}
                        </code>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.preventDefault();
                            handleCopy("direct-curl", directApiCurl);
                          }}
                          className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded border border-[#103c32] bg-[#103c32] px-2 font-mono text-[0.6875rem] font-medium text-[#00e599] hover:bg-[#144a3d]"
                        >
                          <span>
                            {copiedKey === "direct-curl" ? "Copied" : "Copy cURL"}
                          </span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </label>
          </fieldset>

          {errorMessage && (
            <div
              role="alert"
              data-testid="deployment-signal-error"
              className="flex items-start gap-2 rounded-lg border border-[#f87171]/40 bg-[#f87171]/10 px-3.5 py-2 text-xs text-[#fca5a5]"
            >
              <AlertCircle
                className="mt-0.5 size-3.5 shrink-0 text-[#f87171]"
                aria-hidden="true"
              />
              <span>{errorMessage}</span>
            </div>
          )}
        </div>

        {/* Footer Action Bar */}
        <div className="flex min-h-[52px] flex-wrap items-center justify-between gap-3 border-t border-[#292e3d] bg-[#0e121e] px-5 py-3">
          <div
            className={`flex items-center gap-2 font-mono text-[0.6875rem] ${
              !isTenantAdmin ? "text-[#f4bd58]" : "text-[#00e599]"
            }`}
          >
            <span
              className={`size-[6px] rounded-full ${
                !isTenantAdmin ? "bg-[#f4bd58]" : "bg-[#00e599]"
              }`}
              aria-hidden="true"
            />
            <span>
              {!isTenantAdmin
                ? "Read-Only Policy · Tenant Administrator access required"
                : updateMutation.isPending
                  ? "Saving configuration..."
                  : `Telemetry Ingestion Engine: Active · ${
                      isDirty
                        ? "Unsaved change selected"
                        : "Authoritative signal verified"
                    }`}
            </span>
          </div>

          {isTenantAdmin && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setSelectedSignal(authoritativeSignal);
                  setErrorMessage(null);
                }}
                disabled={!isDirty || updateMutation.isPending}
                aria-disabled={!isDirty || updateMutation.isPending}
                data-testid="deployment-signal-cancel-button"
                className="h-[34px] rounded-lg border border-[#292e3d] bg-[#1d2230] px-3.5 text-xs font-medium text-[#cbd5e1] transition-colors hover:text-white disabled:cursor-not-allowed disabled:opacity-45"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSave}
                disabled={!isDirty || updateMutation.isPending}
                aria-disabled={!isDirty || updateMutation.isPending}
                data-testid="deployment-signal-save-button"
                className="inline-flex h-[34px] items-center gap-1.5 rounded-lg bg-[#16d99b] px-4 text-xs font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0] disabled:cursor-not-allowed disabled:bg-[#252d40] disabled:text-[#69778f]"
              >
                {updateMutation.isPending ? (
                  <>
                    <Loader2 className="size-[13px] animate-spin" aria-hidden="true" />
                    <span>Saving configuration...</span>
                  </>
                ) : (
                  <span>Save Changes</span>
                )}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Live Floating Toast with Undo (Figma 4E) */}
      <div aria-live="polite" className="min-h-[1px]">
        {toastInfo && (
          <div
            role="status"
            data-testid="deployment-signal-toast"
            className="fixed right-[24px] top-[76px] z-50 flex w-[min(410px,calc(100vw-32px))] items-start justify-between gap-3 rounded-[10px] border border-[#00e599]/40 bg-[#0d1924] px-[14px] py-[12px] text-[0.75rem] text-[#e2e8f0] shadow-[0_12px_36px_rgba(0,0,0,0.5)]"
          >
            <div className="flex items-start gap-2.5">
              <CheckCircle2
                className="mt-[2px] size-[15px] shrink-0 text-[#00e599]"
                aria-hidden="true"
              />
              <div>
                <p className="text-[0.75rem] font-semibold text-[#f8fafc]">
                  Deployment signal updated
                </p>
                <p className="mt-[2px] text-[0.6875rem] leading-[1rem] text-[#94a3b8]">
                  {toastInfo.message}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2 pt-0.5">
              {toastInfo.previousSignal && isTenantAdmin && (
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={updateMutation.isPending}
                  data-testid="deployment-signal-undo-button"
                  className="inline-flex h-[26px] items-center gap-1 rounded-[5px] border border-[#00e599]/35 bg-[#00e599]/10 px-[8px] font-mono text-[0.6875rem] font-medium text-[#00e599] hover:bg-[#00e599]/20"
                >
                  <RotateCcw className="size-[11px]" aria-hidden="true" />
                  <span>Undo</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setToastInfo(null)}
                aria-label="Dismiss notification"
                className="flex size-[24px] items-center justify-center rounded-[5px] text-[#94a3b8] transition-colors hover:bg-white/[0.06] hover:text-[#f8fafc]"
              >
                <X className="size-[13px]" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
