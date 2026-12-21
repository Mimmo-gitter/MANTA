"use client";

import { useId } from "react";
import {
  BadgeCheck,
  BarChart3,
  Database,
  FileX2,
  KeyRound,
  Layers,
  Link2Off,
  Loader2,
  RefreshCw,
  RotateCw,
  ScrollText,
  X,
  Zap,
} from "lucide-react";
import { formatAuditUtcTimestamp } from "@/lib/audit-log-api";
import {
  formatPiiField,
  formatProviderLabel,
  getContributorDisplayName,
  getContributorStatus,
  getPseudonymShortRef,
} from "@/lib/contributors-api";
import { cn } from "@/lib/utils";
import type {
  ContributorSummaryResponse,
  ErasureAttemptState,
} from "@/types/contributors";
import {
  ErasureErrorPanel,
  ErasureReceipt,
  ReceiptHeaderBadge,
} from "./erasure-receipt";
import {
  ContributorStatusBadge,
  DESTRUCTIVE_BUTTON_CLASS,
  MetaField,
  ModalDialog,
  PanelCard,
  Pill,
  PRIMARY_BUTTON_CLASS,
  PRIVACY_FOCUS_RING,
  SECONDARY_BUTTON_CLASS,
} from "./privacy-primitives";

/** Cascading scope executed server-side by POST /compliance/anonymize-contributor. */
export const ERASURE_CASCADE_STEPS = [
  {
    id: "salt",
    icon: KeyRound,
    label: "Destroy contributor KMS salt",
    detail: "Irreversibly invalidates pseudonymized linkage",
    critical: true,
  },
  {
    id: "postgres",
    icon: Database,
    label: "Overwrite PostgreSQL personal fields with [DELETED]",
  },
  {
    id: "mappings",
    icon: Link2Off,
    label: "Scrub Discord & Slack identity mappings",
  },
  {
    id: "metrics",
    icon: BarChart3,
    label: "Unlink contributor metric snapshots",
  },
  {
    id: "vectors",
    icon: Layers,
    label: "Purge & re-index author-attributed ADR embeddings",
  },
  { id: "redis", icon: Zap, label: "Trim real-time Redis stream entries" },
  {
    id: "audit",
    icon: ScrollText,
    label: "Record immutable compliance audit event",
  },
] as const;

interface VerificationState {
  isFetching: boolean;
  result: ContributorSummaryResponse | null;
  errorMessage: string | null;
  onVerify: () => void;
}

interface ContributorDetailsDrawerProps {
  open: boolean;
  contributor: ContributorSummaryResponse | null;
  attempt: ErasureAttemptState | null;
  isSubmitting: boolean;
  canErase: boolean;
  canViewAudit: boolean;
  tenantName: string;
  tenantLabel: string;
  verification: VerificationState;
  onClose: () => void;
  onRequestErasure: (contributor: ContributorSummaryResponse) => void;
  onViewAudit: () => void;
}

export function ContributorDetailsDrawer({
  open,
  contributor,
  attempt,
  isSubmitting,
  canErase,
  canViewAudit,
  tenantName,
  tenantLabel,
  verification,
  onClose,
  onRequestErasure,
  onViewAudit,
}: ContributorDetailsDrawerProps) {
  const titleId = useId();

  if (!contributor) {
    return null;
  }

  const rawName = contributor.raw_name?.trim() || "";
  const rawHandle = contributor.raw_handle?.trim() || "";

  const displayName = rawName || rawHandle;

  const showHandle =
    Boolean(rawHandle) &&
    Boolean(rawName) &&
    rawHandle.toLowerCase() !== rawName.toLowerCase();

  const verifiedStatus = verification.result
    ? getContributorStatus(verification.result)
    : null;
  const effectiveErased =
    contributor.is_erased ||
    verifiedStatus === "ERASED" ||
    attempt?.kind === "success";
  const status = effectiveErased ? "ERASED" : "ACTIVE";
  const shortRef = getPseudonymShortRef(contributor.pseudonym_id);

  const showRetry =
    attempt?.kind === "error" &&
    !attempt.error.forbidden &&
    !effectiveErased &&
    canErase;
  const showExecute = !attempt && !effectiveErased && canErase;

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      locked={isSubmitting}
      labelledBy={titleId}
      variant="drawer"
      testId="contributor-details-drawer"
    >
      <header className="shrink-0 border-b border-[#262d3d] px-6 pb-4 pt-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2
                id={titleId}
                className={cn(
                  "font-mono text-[1.125rem] font-semibold",
                  attempt?.kind === "error"
                    ? "text-[#f87171]"
                    : "text-[#38bdf8]",
                )}
                title={contributor.pseudonym_id}
              >
                #{shortRef}
              </h2>
              {isSubmitting ? (
                <Pill tone="cyan">
                  <span
                    className="size-1.5 rounded-full bg-[#38bdf8]"
                    aria-hidden="true"
                  />
                  Processing
                </Pill>
              ) : attempt?.kind === "success" ? (
                <ReceiptHeaderBadge response={attempt.response} />
              ) : attempt?.kind === "error" ? (
                <Pill tone="red">Failed</Pill>
              ) : (
                <ContributorStatusBadge status={status} />
              )}
            </div>
            <p className="mt-1 truncate text-[0.8125rem] text-[#94a3b8]">
              {getContributorDisplayName(contributor)} ·{" "}
              {formatProviderLabel(contributor.provider)} ·{" "}
              <span className="text-[#e2e8f0]">
                {tenantName || "Tenant name unavailable"}
              </span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close contributor details"
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-lg border border-[#2b3344] bg-[#161b27] text-[#94a3b8] transition-colors hover:text-white disabled:opacity-50",
              PRIVACY_FOCUS_RING,
            )}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
        {isSubmitting && (
          <div
            role="status"
            className="flex gap-3 rounded-xl border border-[#38bdf8]/45 bg-[#0f2230] px-4 py-3.5"
          >
            <Loader2
              className="mt-0.5 size-5 shrink-0 animate-spin text-[#38bdf8]"
              aria-hidden="true"
            />
            <div className="text-[0.8125rem] leading-5 text-[#cbd5e1]">
              <p className="font-semibold text-[#f1f5f9]">
                Erasure Pipeline Active
              </p>
              <p>
                Waiting for the server receipt. Destructive actions are locked
                until the request completes.
              </p>
            </div>
          </div>
        )}

        {attempt?.kind === "success" ? (
          <ErasureReceipt
            response={attempt.response}
            tenantLabel={tenantLabel}
          />
        ) : (
          <>
            {attempt?.kind === "error" && (
              <ErasureErrorPanel
                error={attempt.error}
                verification={
                  attempt.error.outcomeUnknown ? (
                    <div className="mt-3 flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        onClick={verification.onVerify}
                        disabled={verification.isFetching}
                        data-testid="erasure-verify-status"
                        className={cn(
                          SECONDARY_BUTTON_CLASS,
                          "h-8 px-3 text-[0.78125rem]",
                        )}
                      >
                        <RefreshCw
                          className={cn(
                            "size-3.5",
                            verification.isFetching && "animate-spin",
                          )}
                          aria-hidden="true"
                        />
                        Verify current status
                      </button>
                      {verifiedStatus && (
                        <span className="text-[0.78125rem]" role="status">
                          Server reports:{" "}
                          <ContributorStatusBadge status={verifiedStatus} />
                        </span>
                      )}
                      {verification.errorMessage && (
                        <span
                          className="text-[0.78125rem] text-[#f87171]"
                          role="status"
                        >
                          {verification.errorMessage}
                        </span>
                      )}
                    </div>
                  ) : undefined
                }
              />
            )}

            {effectiveErased && !attempt && (
              <div
                role="status"
                className="flex gap-3 rounded-xl border border-[#00e599]/45 bg-[#0d2a24] px-4 py-3.5"
              >
                <BadgeCheck
                  className="mt-0.5 size-5 shrink-0 text-[#00e599]"
                  aria-hidden="true"
                />
                <div className="text-[0.8125rem] leading-5 text-[#cbd5e1]">
                  <p className="font-semibold text-[#f1f5f9]">
                    Contributor Erased
                  </p>
                  <p>
                    Personal data for this contributor was erased on{" "}
                    <span className="font-mono">
                      {formatAuditUtcTimestamp(contributor.erased_at)}
                    </span>
                    . No further erasure action is available.
                  </p>
                </div>
              </div>
            )}

            <PanelCard>
              <dl className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2">
                <MetaField label="Name">
                  {displayName
                    ? formatPiiField(displayName, contributor.is_erased)
                    : "Not provided"}
                </MetaField>

                {contributor.raw_email?.trim() && (
                  <MetaField label="Email">
                    {formatPiiField(
                      contributor.raw_email,
                      contributor.is_erased,
                    )}
                  </MetaField>
                )}

                {showHandle && (
                  <MetaField label="Handle">
                    {formatPiiField(rawHandle, contributor.is_erased)}
                  </MetaField>
                )}
                <MetaField label="Provider / External ID">
                  <span>{formatProviderLabel(contributor.provider)}</span>{" "}
                  <span className="break-all font-mono text-[0.75rem] text-[#94a3b8]">
                    {formatPiiField(
                      contributor.external_actor_id,
                      contributor.is_erased,
                    )}
                  </span>
                </MetaField>
                <MetaField label="Pseudonym ID" className="sm:col-span-2">
                  <span className="break-all font-mono text-[0.75rem] text-[#94a3b8]">
                    {contributor.pseudonym_id}
                  </span>
                </MetaField>
                <MetaField label="Tenant">
                  <span className="text-[0.8125rem] text-[#00e599]">
                    {tenantName || "Tenant name unavailable"}
                  </span>
                </MetaField>
                <MetaField label="Erased At">
                  <span className="font-mono text-[0.75rem]">
                    {contributor.is_erased
                      ? formatAuditUtcTimestamp(contributor.erased_at)
                      : "—"}
                  </span>
                </MetaField>
              </dl>
            </PanelCard>

            {!effectiveErased && (
              <>
                <PanelCard
                  title="Personal Data Scope"
                  trailing={
                    <span className="font-mono text-[0.75rem] text-[#38bdf8]">
                      Pseudonymized view
                    </span>
                  }
                >
                  <dl className="space-y-2.5 px-4 py-3.5 text-[0.8125rem]">
                    {[
                      ["Identity reference", `#${shortRef} (pseudonym)`],
                      [
                        "PostgreSQL profile fields",
                        "raw_name, raw_email, raw_handle",
                      ],
                      [
                        "Chat identity mappings",
                        "GitHub ↔ Discord, GitHub ↔ Slack",
                      ],
                      ["Vector store", "Author-attributed ADR embeddings"],
                      [
                        "Metrics & streams",
                        "Metric snapshots, Redis stream entries",
                      ],
                    ].map(([label, value]) => (
                      <div
                        key={label}
                        className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5"
                      >
                        <dt className="text-[#94a3b8]">{label}</dt>
                        <dd className="font-mono text-[0.75rem] text-[#e2e8f0]">
                          {value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </PanelCard>

                <PanelCard
                  title="Planned Erasure Operations"
                  trailing={
                    <span className="font-mono text-[0.75rem] text-[#94a3b8]">
                      {ERASURE_CASCADE_STEPS.length} steps
                    </span>
                  }
                  testId="planned-erasure-operations"
                >
                  <ul>
                    {ERASURE_CASCADE_STEPS.map((step) => {
                      const Icon = step.icon;
                      const critical = "critical" in step && step.critical;
                      return (
                        <li
                          key={step.id}
                          className={cn(
                            "flex items-center gap-3 border-b border-[#262d3d] px-4 py-3 last:border-b-0",
                            critical && "bg-[#231418]",
                          )}
                        >
                          <Icon
                            className={cn(
                              "size-4 shrink-0",
                              critical ? "text-[#f87171]" : "text-[#94a3b8]",
                            )}
                            aria-hidden="true"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="text-[0.8125rem] text-[#e2e8f0]">
                              {step.label}
                            </p>
                            {"detail" in step && (
                              <p className="text-[0.75rem] text-[#8a94a8]">
                                {step.detail}
                              </p>
                            )}
                          </div>
                          {critical ? (
                            <Pill tone="red">Critical</Pill>
                          ) : (
                            <span className="font-mono text-[0.71875rem] text-[#64748b]">
                              Planned
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </PanelCard>
              </>
            )}

            {!canErase && !effectiveErased && (
              <p className="rounded-lg border border-[#262d3d] bg-[#131824] px-3.5 py-2.5 text-[0.78125rem] text-[#94a3b8]">
                Erasure requires the{" "}
                <span className="font-mono">ANONYMIZE_CONTRIBUTOR</span>{" "}
                permission. You can inspect this contributor but cannot erase
                it.
              </p>
            )}
          </>
        )}
      </div>

      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[#262d3d] px-6 py-4">
        <div>
          {effectiveErased && !isSubmitting ? (
            canViewAudit ? (
              <button
                type="button"
                onClick={onViewAudit}
                className={SECONDARY_BUTTON_CLASS}
                data-testid="drawer-view-audit"
              >
                <ScrollText className="size-4" aria-hidden="true" />
                View in Compliance Audit
              </button>
            ) : null
          ) : (
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className={SECONDARY_BUTTON_CLASS}
            >
              Close
            </button>
          )}
        </div>
        <div className="flex items-center gap-2.5">
          {showExecute && (
            <button
              type="button"
              onClick={() => onRequestErasure(contributor)}
              disabled={isSubmitting}
              data-testid="drawer-execute-erasure"
              className={DESTRUCTIVE_BUTTON_CLASS}
            >
              <FileX2 className="size-4" aria-hidden="true" />
              Execute Permanent Erasure
            </button>
          )}
          {showRetry && (
            <button
              type="button"
              onClick={() => onRequestErasure(contributor)}
              disabled={isSubmitting || verification.isFetching}
              data-testid="drawer-retry-erasure"
              className={PRIMARY_BUTTON_CLASS}
            >
              <RotateCw className="size-4" aria-hidden="true" />
              Retry Erasure
            </button>
          )}
          {effectiveErased && !isSubmitting && (
            <button
              type="button"
              onClick={onClose}
              className={PRIMARY_BUTTON_CLASS}
            >
              Close
            </button>
          )}
        </div>
      </footer>
    </ModalDialog>
  );
}
