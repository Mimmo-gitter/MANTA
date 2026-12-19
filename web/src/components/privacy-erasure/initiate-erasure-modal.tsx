"use client";

import * as React from "react";
import { useId, useMemo, useState } from "react";
import { ChevronDown, FileX2, X } from "lucide-react";
import {
  formatProviderLabel,
  getContributorDisplayName,
  getPseudonymShortRef,
} from "@/lib/contributors-api";
import { cn } from "@/lib/utils";
import type { ContributorSummaryResponse } from "../../types/contributors";
import {
  ModalDialog,
  PRIMARY_BUTTON_CLASS,
  PRIVACY_FOCUS_RING,
  SECONDARY_BUTTON_CLASS,
  SECTION_LABEL_CLASS,
} from "./privacy-primitives";
import { useErasurePreviewQuery } from "@/hooks/use-contributors";

export const ERASURE_CONSEQUENCES = [
  <>
    Personal fields in PostgreSQL will be permanently overwritten with{" "}
    <code className="font-mono text-[#e2e8f0]">[DELETED]</code>.
  </>,
  <>The contributor KMS cryptographic salt will be irreversibly destroyed.</>,
  <>
    Discord and Slack identity mappings and linked metric snapshots will be
    removed.
  </>,
  <>Author-attributed ADR vector embeddings will be purged and re-indexed.</>,
  <>
    Real-time Redis stream entries referencing the contributor will be trimmed.
  </>,
  <>
    An immutable audit record will be written for tenant compliance
    verification.
  </>,
];

interface InitiateErasureModalProps {
  open: boolean;
  activeContributors: readonly ContributorSummaryResponse[];
  initialPseudonymId: string | null;
  tenantName: string;
  tenantLabel: string;
  onCancel: () => void;
  onContinue: (contributor: ContributorSummaryResponse) => void;
}

/** Step 1: choose the active contributor to erase and review the cascading scope. */
export function InitiateErasureModal({
  open,
  activeContributors,
  initialPseudonymId,
  tenantName,
  tenantLabel,
  onCancel,
  onContinue,
}: InitiateErasureModalProps) {
  const titleId = useId();
  const selectId = useId();
  // null = no explicit pick yet → fall back to the inspected contributor, then the first active one.
  const [pickedId, setPickedId] = useState<string | null>(null);

  const selected = useMemo(() => {
    const byId = (id: string | null) =>
      id ? activeContributors.find((c) => c.pseudonym_id === id) : undefined;
    return (
      byId(pickedId) ??
      byId(initialPseudonymId) ??
      activeContributors[0] ??
      null
    );
  }, [activeContributors, pickedId, initialPseudonymId]);
  const selectedId = selected?.pseudonym_id ?? "";
  const previewQuery = useErasurePreviewQuery(
    selectedId || null,
    open && Boolean(selectedId),
  );

  const handleCancel = () => {
    setPickedId(null);
    onCancel();
  };

  return (
    <ModalDialog
      open={open}
      onClose={handleCancel}
      labelledBy={titleId}
      variant="modal"
      testId="initiate-erasure-modal"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[#262d3d] px-4 py-4 sm:px-6">
        <div className="flex items-center gap-3">
          <span className="flex size-9 items-center justify-center rounded-lg border border-[#ef4444]/50 bg-[#3b1418]">
            <FileX2 className="size-4 text-[#f87171]" aria-hidden="true" />
          </span>
          <h2 id={titleId} className="text-[1rem] font-semibold text-[#f1f5f9]">
            Initiate GDPR Erasure
          </h2>
        </div>
        <button
          type="button"
          onClick={handleCancel}
          aria-label="Close initiate erasure dialog"
          className={cn(
            "flex size-9 items-center justify-center rounded-lg border border-[#2b3344] bg-[#161b27] text-[#94a3b8] hover:text-white",
            PRIVACY_FOCUS_RING,
          )}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </header>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-5 sm:px-6">
        {activeContributors.length === 0 ? (
          <p className="rounded-lg border border-[#262d3d] bg-[#131824] px-4 py-3 text-[0.8125rem] text-[#94a3b8]">
            There are no active contributors in this tenant. All loaded
            identities are already erased.
          </p>
        ) : (
          <>
            <div>
              <label
                htmlFor={selectId}
                className={cn(SECTION_LABEL_CLASS, "mb-1.5 block")}
              >
                Contributor Pseudonym
              </label>
              <div className="relative">
                <select
                  id={selectId}
                  value={selectedId}
                  onChange={(event) => setPickedId(event.target.value)}
                  data-testid="initiate-contributor-select"
                  className="h-10 w-full appearance-none rounded-lg border border-[#2b3344] bg-[#131824] pl-3 pr-9 font-mono text-[0.78125rem] text-[#e2e8f0] focus:border-[#00e599]/60 focus:outline-none focus:ring-1 focus:ring-[#00e599]"
                >
                  {activeContributors.map((c) => (
                    <option key={c.pseudonym_id} value={c.pseudonym_id}>
                      #{getPseudonymShortRef(c.pseudonym_id)} ·{" "}
                      {getContributorDisplayName(c)} (
                      {formatProviderLabel(c.provider)})
                    </option>
                  ))}
                </select>
                <ChevronDown
                  className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-[#64748b]"
                  aria-hidden="true"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <span className={cn(SECTION_LABEL_CLASS, "mb-1.5 block")}>
                  Provider
                </span>
                <div className="flex h-10 items-center rounded-lg border border-[#2b3344] bg-[#131824] px-3 text-[0.8125rem] text-[#e2e8f0]">
                  {selected ? formatProviderLabel(selected.provider) : "—"}
                </div>
              </div>
              <div>
                <span className={cn(SECTION_LABEL_CLASS, "mb-1.5 block")}>
                  Tenant Context
                </span>
                <div
                  className="flex h-10 items-center truncate rounded-lg border border-[#2b3344] bg-[#131824] px-3 text-[0.8125rem] text-[#e2e8f0]"
                  title={tenantName}
                >
                  {tenantName || "Tenant unavailable"}
                </div>
              </div>
            </div>

            {selected && (
              <div className="space-y-2.5 rounded-lg border border-[#2b3344] bg-[#1e2432] px-4 py-2.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <span className={SECTION_LABEL_CLASS}>
                      Selected Pseudonym
                    </span>
                    <p
                      className="mt-1 font-mono text-[0.78125rem] text-[#e2e8f0]"
                      title={selected.pseudonym_id}
                    >
                      #{getPseudonymShortRef(selected.pseudonym_id)}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <span className={SECTION_LABEL_CLASS}>Estimated Scope</span>

                    <p
                      className="mt-1 font-mono text-[0.75rem] text-[#fbbf24]"
                      aria-live="polite"
                      data-testid="erasure-estimated-scope"
                    >
                      {!selected
                        ? "—"
                        : previewQuery.isPending
                          ? "Calculating…"
                          : previewQuery.isError
                            ? "Unavailable"
                            : `${previewQuery.data.estimated_records} records`}
                    </p>
                  </div>
                </div>
                {previewQuery.data?.breakdown && (
                  <dl
                    data-testid="erasure-scope-breakdown"
                    className="grid grid-cols-2 gap-x-3 gap-y-1 border-t border-[#2b3344] pt-2 text-[0.6875rem] sm:grid-cols-3"
                  >
                    {[
                      ["Salts", previewQuery.data.breakdown.salts],
                      ["Discord", previewQuery.data.breakdown.discord_mappings],
                      ["Slack", previewQuery.data.breakdown.slack_mappings],
                      ["Metrics", previewQuery.data.breakdown.metric_snapshots],
                      ["ADRs", previewQuery.data.breakdown.anonymized_adrs],
                      ["Sources", previewQuery.data.breakdown.adr_sources],
                    ].map(([label, count]) => (
                      <div
                        key={String(label)}
                        className="flex items-center justify-between gap-1 font-mono"
                      >
                        <dt className="text-[#94a3b8]">{label}</dt>
                        <dd className="text-[#e2e8f0]">{count}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            )}
          </>
        )}

        <div className="rounded-xl border border-[#38bdf8]/45 bg-[#0f1f2c] px-4 py-3">
          <p className="text-[0.75rem] font-medium uppercase tracking-[0.06em] text-[#38bdf8]">
            Security &amp; Compliance Notice
          </p>
          <ul className="mt-2 space-y-1 pl-4 text-[0.75rem] leading-[1.125rem] text-[#cbd5e1]">
            {ERASURE_CONSEQUENCES.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        </div>
      </div>

      <footer className="flex flex-wrap justify-end gap-2.5 border-t border-[#262d3d] bg-[#151a24] px-4 py-4 sm:px-6">
        <button
          type="button"
          onClick={handleCancel}
          className={SECONDARY_BUTTON_CLASS}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => {
            if (!selected) return;
            setPickedId(null);
            onContinue(selected);
          }}
          disabled={!selected}
          data-testid="initiate-continue"
          className={PRIMARY_BUTTON_CLASS}
        >
          Continue
        </button>
      </footer>
    </ModalDialog>
  );
}
