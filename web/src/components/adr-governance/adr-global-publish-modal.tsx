"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  CheckCircle2,
  Globe2,
  Info,
  Loader2,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";

import type {
  ADRDecisionResponse,
  ADRQueueItem,
  ADRSanitizationLogItem,
} from "@/types/adr-governance";
import { useProjectsQuery } from "@/hooks/use-projects";
import {
  fetchCurrentUserFromBackend,
  getCurrentUser,
  type BackendUserClaims,
} from "@/lib/auth";
import { getPrimaryRoleLabel } from "@/lib/permissions";
import { ProjectModalShell } from "@/components/projects/project-modal-shell";

interface ADRGlobalPublishModalProps {
  open: boolean;
  item: ADRQueueItem;
  sanitizationLogs: ADRSanitizationLogItem[] | null;
  canPublishGlobal: boolean;
  isPublishing: boolean;
  onClose: () => void;
  onDone: () => void;
  onConfirm: () => Promise<ADRDecisionResponse>;
}

type ModalStage = "confirm" | "success" | "error" | "already-published";

const checklistLabels = {
  presidio: "PII scan completed (Presidio)",
  sanitization: "Sanitization verified",
  approval: "Tenant-private approval completed",
  permission: "Global publication permission available",
} as const;

function formatDate(value: string | null | undefined) {
  if (!value) return "Not available";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "Not available";

  return date
    .toISOString()
    .replace("T", " ")
    .replace(".000Z", " UTC")
    .replace(/\.\d{3}Z$/, " UTC");
}

function getErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;

  const value = error as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };

  const status = value.status ?? value.statusCode ?? value.response?.status;
  return typeof status === "number" ? status : undefined;
}

export function ADRGlobalPublishModal({
  open,
  item,
  sanitizationLogs,
  canPublishGlobal,
  isPublishing,
  onClose,
  onDone,
  onConfirm,
}: ADRGlobalPublishModalProps) {
  const titleId = useId();
  const [confirmed, setConfirmed] = useState(false);
  const [stage, setStage] = useState<ModalStage>(() =>
    item.visibility === "GLOBAL" ? "already-published" : "confirm",
  );
  const [result, setResult] = useState<ADRDecisionResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [errorStatus, setErrorStatus] = useState<number | undefined>(undefined);
  const prevOpenRef = useRef(false);
  const prevItemIdRef = useRef(item.id);

  const projectsQuery = useProjectsQuery(open);

  const [currentUser, setCurrentUser] = useState<BackendUserClaims | null>(
    null,
  );

  useEffect(() => {
    if (!open) return;

    let cancelled = false;

    async function loadCurrentUser() {
      try {
        const oidcUser = await getCurrentUser();

        if (!oidcUser?.access_token) return;

        const backendUser = await fetchCurrentUserFromBackend(
          oidcUser.access_token,
        );

        if (!cancelled) {
          setCurrentUser(backendUser);
        }
      } catch (error) {
        console.error("Failed to load current user:", error);

        // Use available OIDC profile information if backend lookup fails.
        const oidcUser = await getCurrentUser().catch(() => null);

        if (!cancelled && oidcUser?.profile) {
          setCurrentUser({
            sub: String(oidcUser.profile.sub ?? ""),
            name: String(oidcUser.profile.name ?? ""),
            email: String(oidcUser.profile.email ?? ""),
            preferred_username: String(
              oidcUser.profile.preferred_username ?? "",
            ),
            tenant_id: String(oidcUser.profile.tenant_id ?? ""),
            tenant_name: String(oidcUser.profile.tenant_name ?? ""),
            roles: [],
          });
        }
      }
    }

    void loadCurrentUser();

    return () => {
      cancelled = true;
    };
  }, [open]);

  const project = projectsQuery.data?.find(
    (project) => project.id === item.project_id,
  );

  const projectDisplayName = project?.name ?? "Project details unavailable";

  const tenantDisplayName =
    currentUser?.tenant_name?.trim() || "Tenant unavailable";

  const userDisplayName =
    currentUser?.name?.trim() ||
    currentUser?.preferred_username?.trim() ||
    "User unavailable";

  const userEmail = currentUser?.email?.trim();

  const currentRole = currentUser?.roles?.length
    ? getPrimaryRoleLabel(currentUser.roles)
    : "Role unavailable";

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    const itemChanged = open && prevItemIdRef.current !== item.id;
    prevOpenRef.current = open;
    prevItemIdRef.current = item.id;

    if (justOpened || itemChanged) {
      setConfirmed(false);
      setStage(item.visibility === "GLOBAL" ? "already-published" : "confirm");
      setResult(null);
      setErrorMessage("");
      setErrorStatus(undefined);
    }
  }, [open, item.id, item.visibility]);

  if (!open) return null;

  const adrLabel = `ADR-${item.id.slice(0, 8).toUpperCase()}`;

  const isPermissionError =
    errorStatus === 401 ||
    errorStatus === 403 ||
    /403|401|forbidden|permission|not authorized|access denied/i.test(
      errorMessage,
    );

  const isSanitizationError =
    /sanitiz|presidio|verification|verified|pii scan/i.test(errorMessage);

  // Build checklist entries only from data the current API actually exposes.
  // An empty loaded log list means no Presidio scan log was recorded.
  // A null list means the diff/log data has not been supplied yet.
  const checklistItems: {
    label: string;
    passed: boolean;
    fullWidth?: boolean;
  }[] = [
    ...(sanitizationLogs !== null
      ? [
          {
            label: checklistLabels.presidio,
            passed: sanitizationLogs.length > 0,
          },
        ]
      : []),
    {
      label: checklistLabels.sanitization,
      passed: item.sanitization_verified,
    },
    {
      label: checklistLabels.approval,
      passed:
        item.status === "approved" &&
        Boolean(item.approved_by) &&
        Boolean(item.approved_at),
    },
    {
      label: checklistLabels.permission,
      passed: canPublishGlobal,
    },
  ];

  async function handlePublish() {
    if (
      !confirmed ||
      isPublishing ||
      item.visibility === "GLOBAL" ||
      item.status !== "approved" ||
      !item.sanitization_verified
    ) {
      return;
    }

    setErrorMessage("");
    setErrorStatus(undefined);

    try {
      const response = await onConfirm();
      setResult(response);
      setStage("success");
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Global publication failed. Please try again.";

      const status = getErrorStatus(error);

      setErrorStatus(status);
      setErrorMessage(message);
      setStage("error");
    }
  }

  const handleModalClose =
    stage === "success" || stage === "already-published" ? onDone : onClose;

  return (
    <ProjectModalShell
      open={open}
      onClose={handleModalClose}
      titleId={titleId}
      accentTone={stage === "error" ? "danger" : "emerald"}
      maxWidthClassName="max-w-[672px]"
      dismissLocked={isPublishing}
    >
      <div className="flex max-h-[calc(100dvh-24px)] w-full flex-col overflow-hidden bg-[#1c2732] text-[#dce4ec]">
        {/* Header */}
        <header className="flex shrink-0 items-center justify-between border-b border-[#303b49] bg-[#1b2530] px-4 py-4 sm:px-6 sm:py-5">
          <div className="flex min-w-0 items-start gap-3">
            <Globe2 className="mt-0.5 h-[18px] w-[18px] shrink-0 text-[#42bce9]" />

            <div className="min-w-0">
              <h2
                id={titleId}
                className="text-[1.0625rem] font-semibold tracking-[-0.3px] text-[#e5ebf2]"
              >
                {stage === "success"
                  ? "ADR Published Successfully"
                  : stage === "already-published"
                    ? "ADR Already Published Globally"
                    : "Publish ADR to Global Knowledge Base"}
              </h2>

              <p className="mt-1 text-[0.6875rem] text-[#8794a3]">
                {stage === "success"
                  ? "The ADR has been successfully published."
                  : stage === "already-published"
                    ? "This ADR is already available in the Global Knowledge Base."
                    : "Review the sanitized architectural pattern and confirm cross-tenant publication."}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={
              stage === "success" || stage === "already-published"
                ? onDone
                : onClose
            }
            disabled={isPublishing}
            aria-label="Close"
            className="ml-3 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#303b49] bg-[#222e3a] text-[#91a0af] transition hover:bg-[#2b3947] hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {/* Success state */}
        {stage === "success" && result ? (
          <div className="overflow-y-auto p-4 sm:p-6">
            <div className="flex flex-col items-center py-5 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full border border-[#087c61] bg-[#10382f]">
                <CheckCircle2 className="h-7 w-7 text-[#00dfa0]" />
              </div>

              <h3 className="text-base font-semibold">
                ADR Published Successfully
              </h3>

              <p className="mt-2 text-[0.6875rem] text-[#8794a3]">
                The architectural decision is now part of the Global Knowledge
                Base.
              </p>
            </div>

            <div className="rounded-xl border border-[#303b49] bg-[#17212b] p-4 sm:p-5">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5">
                <div>
                  <p className="text-[0.6875rem] uppercase tracking-wider text-[#81909f]">
                    ADR ID
                  </p>
                  <p className="mt-1 text-xs text-[#42bce9]">{adrLabel}</p>
                </div>

                <div>
                  <p className="text-[0.6875rem] uppercase tracking-wider text-[#81909f]">
                    Status
                  </p>
                  <p className="mt-1 text-xs font-semibold text-[#00dfa0]">
                    {result.status.toUpperCase()}
                  </p>
                </div>

                <div>
                  <p className="text-[0.6875rem] uppercase tracking-wider text-[#81909f]">
                    Visibility
                  </p>
                  <p className="mt-1 text-xs text-[#00dfa0]">
                    {result.visibility}
                  </p>
                </div>

                <div>
                  <p className="text-[0.6875rem] uppercase tracking-wider text-[#81909f]">
                    Last Modified
                  </p>
                  <p className="mt-1 text-xs text-[#dce4ec]">
                    {formatDate(result.updated_at)}
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-4 flex items-center gap-2 rounded-lg border border-[#17634f] bg-[#102b27] p-3 text-[0.6875rem] text-[#70e4bd]">
              <Globe2 className="h-4 w-4 shrink-0" />
              Global Knowledge Base publication completed.
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={onDone}
                className="rounded-lg bg-[#00dfa0] px-6 py-2.5 text-xs font-semibold text-[#071b17] transition hover:bg-[#20efb0]"
              >
                Done
              </button>
            </div>
          </div>
        ) : stage === "already-published" ? (
          <div className="overflow-y-auto p-4 sm:p-6">
            <div className="flex flex-col items-center py-5 text-center">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full border border-[#285c75] bg-[#172d3a]">
                <Globe2 className="h-7 w-7 text-[#42bce9]" />
              </div>
              <h3 className="text-base font-semibold text-[#e5ebf2]">
                Already in the Global Knowledge Base
              </h3>
              <p className="mt-2 max-w-[440px] text-[0.6875rem] leading-5 text-[#8794a3]">
                This ADR has GLOBAL visibility already. No additional
                publication action is required.
              </p>
            </div>

            <div className="rounded-xl border border-[#303b49] bg-[#17212b] p-4 sm:p-5">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5">
                <div>
                  <p className="text-[0.6875rem] uppercase tracking-wider text-[#81909f]">
                    ADR ID
                  </p>
                  <p className="mt-1 text-xs text-[#42bce9]">{adrLabel}</p>
                </div>
                <div>
                  <p className="text-[0.6875rem] uppercase tracking-wider text-[#81909f]">
                    Status
                  </p>
                  <p className="mt-1 text-xs font-semibold text-[#dce4ec]">
                    {item.status.toUpperCase()}
                  </p>
                </div>
                <div>
                  <p className="text-[0.6875rem] uppercase tracking-wider text-[#81909f]">
                    Visibility
                  </p>
                  <p className="mt-1 text-xs font-semibold text-[#00dfa0]">
                    {item.visibility}
                  </p>
                </div>
                <div>
                  <p className="text-[0.6875rem] uppercase tracking-wider text-[#81909f]">
                    Last Modified
                  </p>
                  <p className="mt-1 text-xs text-[#dce4ec]">
                    {formatDate(item.updated_at)}
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={onDone}
                className="rounded-lg bg-[#00dfa0] px-6 py-2.5 text-xs font-semibold text-[#071b17] transition hover:bg-[#20efb0]"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 sm:p-6">
              {/* Error */}
              {stage === "error" && (
                <div
                  role="alert"
                  className="flex items-start gap-3 rounded-lg border border-[#71343c] bg-[#301c26] p-3"
                >
                  <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#f28b91]" />

                  <div>
                    <p className="text-xs font-semibold text-[#f28b91]">
                      {isPermissionError
                        ? "Permission denied"
                        : isSanitizationError
                          ? "Sanitization verification failed"
                          : "Publication failed"}
                    </p>

                    <p className="mt-1 break-words text-[0.6875rem] leading-5 text-[#d0a6ad]">
                      {errorStatus ? `HTTP ${errorStatus}: ` : ""}
                      {errorMessage}
                    </p>
                  </div>
                </div>
              )}

              {/* ADR information */}
              <section className="rounded-xl border border-[#303b49] bg-[#17212b] p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[0.75rem] text-[#42bce9]">
                    {adrLabel}
                  </span>

                  <h3 className="text-[0.8125rem] font-semibold text-[#e5ebf2]">
                    {item.title}
                  </h3>
                </div>

                <div
                  className={`mt-2 inline-flex rounded-full border px-2 py-1 text-[0.6875rem] font-semibold tracking-wide ${
                    item.sanitization_verified
                      ? "border-[#125c47] bg-[#103b30] text-[#00dfa0]"
                      : "border-[#71343c] bg-[#301c26] text-[#f28b91]"
                  }`}
                >
                  SANITIZATION:{" "}
                  {item.sanitization_verified ? "VERIFIED" : "NOT VERIFIED"}
                </div>

                <div className="mt-3 grid grid-cols-1 gap-x-6 gap-y-4 border-t border-[#303b49] pt-3 sm:grid-cols-3">
                  <div className="min-w-0">
                    <p className="text-[0.6875rem] text-[#82909f]">Project</p>
                    <p className="mt-1 break-words text-[0.6875rem] font-medium text-[#dce4ec]">
                      {projectDisplayName}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[0.6875rem] text-[#82909f]">Category</p>
                    <p className="mt-1 break-words text-[0.6875rem] text-[#dce4ec]">
                      {item.architecture_pattern || "Not specified"}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[0.6875rem] text-[#82909f]">Tenant</p>
                    <p className="mt-1 break-words text-[0.6875rem] font-medium text-[#dce4ec]">
                      {tenantDisplayName}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[0.6875rem] text-[#82909f]">Current User</p>
                    <p className="mt-1 break-words text-[0.6875rem] font-medium text-[#dce4ec]">
                      {userDisplayName}
                    </p>
                    {userEmail && (
                      <p className="mt-1 break-all text-[0.6875rem] text-[#8794a3]">
                        {userEmail}
                      </p>
                    )}
                  </div>

                  <div className="min-w-0">
                    <p className="text-[0.6875rem] text-[#82909f]">Last Modified</p>
                    <p className="mt-1 font-mono text-[0.6875rem] text-[#dce4ec]">
                      {formatDate(item.updated_at)}
                    </p>
                  </div>

                  <div className="min-w-0">
                    <p className="text-[0.6875rem] text-[#82909f]">Current Role</p>
                    <p className="mt-1 text-[0.6875rem] font-medium text-[#42bce9]">
                      {currentRole}
                    </p>
                  </div>
                </div>
              </section>

              {/* Global Visibility */}
              <section className="rounded-xl border border-[#285c75] bg-[#172d3a] p-4">
                <div className="mb-2 flex items-center gap-2">
                  <Info className="h-4 w-4 text-[#42bce9]" />

                  <h3 className="text-[0.8125rem] font-medium text-[#42bce9]">
                    Global Visibility
                  </h3>
                </div>

                <p className="text-[0.6875rem] leading-[1.125rem] text-[#d0dbe4]">
                  Publishing this ADR makes the approved, sanitized
                  architectural pattern available in the shared global knowledge
                  base to authorized M.A.N.T.A. users across tenants.
                </p>

                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-lg border border-[#303b49] bg-[#17212b] p-2.5">
                    <p className="text-[0.6875rem] text-[#aeb9c5]">
                      Tenant-private ADR
                    </p>
                    <p className="mt-1 text-[0.6875rem] text-[#8794a3]">
                      Visible only within this tenant.
                    </p>
                  </div>

                  <div className="rounded-lg border border-[#285c75] bg-[#172a37] p-2.5">
                    <p className="text-[0.6875rem] font-medium text-[#42bce9]">
                      Global ADR
                    </p>
                    <p className="mt-1 text-[0.6875rem] text-[#8794a3]">
                      Available across authorized corporate tenants.
                    </p>
                  </div>
                </div>
              </section>

              {/* Checklist */}
              <section>
                <h3 className="mb-3 text-[0.6875rem] font-medium uppercase tracking-[0.08em] text-[#8794a3]">
                  Sanitization &amp; Authorization Checklist
                </h3>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {checklistItems.map(({ label, passed }) => (
                    <div
                      key={label}
                      className={`flex min-h-[40px] items-center gap-2.5 rounded-lg border px-3 py-2 ${
                        passed
                          ? "border-[#303b49] bg-[#17212b]"
                          : "border-[#71343c] bg-[#301c26]"
                      }`}
                    >
                      {passed ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-[#00dfa0]" />
                      ) : (
                        <XCircle className="h-4 w-4 shrink-0 text-[#f28b91]" />
                      )}

                      <span className="text-[0.6875rem] text-[#d0dbe4]">
                        {label}
                      </span>
                    </div>
                  ))}
                </div>
              </section>

              {/* Human confirmation */}
              <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-[#303b49] bg-[#17212b] p-3.5">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                  disabled={isPublishing}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[#00dfa0]"
                />

                <span className="text-[0.6875rem] leading-[1.0625rem] text-[#dce4ec]">
                  I confirm that I reviewed the sanitized ADR and authorize its
                  publication to the global knowledge base.
                  <span className="ml-1 text-[#f28b91]">*</span>
                </span>
              </label>
            </div>

            {/* Footer */}
            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[#303b49] bg-[#1b2530] px-4 py-3.5 sm:px-6 sm:py-4">
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isPublishing}
                  className="rounded-lg border border-[#303b49] bg-[#222e3a] px-5 py-2.5 text-[0.6875rem] font-medium text-[#aab5c1] transition hover:bg-[#2b3947] disabled:opacity-40"
                >
                  Cancel
                </button>

                <button
                  type="button"
                  onClick={handlePublish}
                  disabled={
                    !confirmed ||
                    isPublishing ||
                    item.visibility === "GLOBAL" ||
                    item.status !== "approved" ||
                    !item.sanitization_verified
                  }
                  className="flex min-w-[136px] items-center justify-center gap-2 rounded-lg border border-[#00dfa0] bg-[#00dfa0] px-5 py-2.5 text-[0.6875rem] font-semibold text-[#09231d] transition hover:bg-[#20efb0] disabled:cursor-not-allowed disabled:border-[#303b49] disabled:bg-[#25313c] disabled:text-[#74818e]"
                >
                  {isPublishing ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Publishing...
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5" />
                      Publish Globally
                    </>
                  )}
                </button>
              </div>
            </footer>
          </>
        )}
      </div>
    </ProjectModalShell>
  );
}
