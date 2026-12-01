"use client";

import { useState } from "react";
import { useRouter, useParams } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Ban,
  CheckCircle2,
  FileText,
  Info,
  LockKeyhole,
  ShieldAlert,
  ShieldCheck,
  TerminalSquare,
  Workflow,
  XCircle,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { useADRDiffQuery } from "@/hooks/use-adr-governance";
import { usePermissions } from "@/hooks/use-permissions";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function readString(record: JsonRecord, ...keys: string[]) {
  for (const key of keys) {
    const value = record[key];

    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }

  return null;
}

function formatDate(value?: string | null) {
  if (!value) return "Unavailable";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "Unavailable";

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
}

function Panel({
  title,
  icon: Icon,
  children,
  action,
}: {
  title: string;
  icon: LucideIcon;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden border border-[#293142] bg-[#171b27]">
      <div className="flex min-h-[50px] items-center justify-between gap-3 border-b border-[#293142] bg-[#151a26] px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Icon className="h-4 w-4 shrink-0 text-[#9ba7ba]" />

          <h2 className="font-mono text-xs font-bold tracking-[0.12em] text-[#dce3ee]">
            {title}
          </h2>
        </div>

        {action}
      </div>

      {children}
    </section>
  );
}

function MetricCard({
  label,
  value,
  detail,
  tone = "default",
}: {
  label: string;
  value: string;
  detail?: string;
  tone?: "default" | "danger" | "warning" | "success";
}) {
  const tones = {
    default: {
      border: "border-[#293142]",
      value: "text-[#e1e6ef]",
    },
    danger: {
      border: "border-[#71343c]",
      value: "text-[#f87171]",
    },
    warning: {
      border: "border-[#66502c]",
      value: "text-[#fbbf24]",
    },
    success: {
      border: "border-[#164d42]",
      value: "text-[#34d399]",
    },
  };

  return (
    <div className={`min-w-0 border ${tones[tone].border} bg-[#111620] p-3`}>
      <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[#8995a9]">
        {label}
      </p>

      <p
        className={`mt-2 break-words text-sm font-semibold ${tones[tone].value}`}
      >
        {value}
      </p>

      {detail && (
        <p className="mt-1 break-words font-mono text-[10px] leading-4 text-[#8995a9]">
          {detail}
        </p>
      )}
    </div>
  );
}

function MetadataRow({
  label,
  value,
  tone = "default",
}: {
  label: string;
  value: string;
  tone?: "default" | "danger" | "success";
}) {
  const colors = {
    default: "text-[#e0e5ef]",
    danger: "text-[#f87171]",
    success: "text-[#34d399]",
  };

  return (
    <div className="grid grid-cols-[minmax(105px,0.8fr)_minmax(0,1.2fr)] items-center gap-3 border-b border-[#252d3b] py-3 last:border-b-0">
      <span className="text-xs text-[#929bad]">{label}</span>

      <span
        className={`break-words text-right text-xs font-medium ${colors[tone]}`}
      >
        {value}
      </span>
    </div>
  );
}

function PipelineStep({
  number,
  title,
  description,
  status,
  tone,
  icon: Icon,
  detail,
}: {
  number: number;
  title: string;
  description: string;
  status: string;
  tone: "success" | "danger" | "muted";
  icon: LucideIcon;
  detail?: string;
}) {
  const colors = {
    success: {
      icon: "border-[#126b55] bg-[#123b34] text-[#34d399]",
      title: "text-[#e0e7ef]",
      status: "border-[#164d42] bg-[#12352f] text-[#34d399]",
    },
    danger: {
      icon: "border-[#71343c] bg-[#351f29] text-[#f87171]",
      title: "text-[#f87171]",
      status: "border-[#71343c] bg-[#351f29] text-[#f87171]",
    },
    muted: {
      icon: "border-[#30394b] bg-[#171d29] text-[#69758a]",
      title: "text-[#9ba5b6]",
      status: "border-[#30394b] bg-[#171d29] text-[#8995a9]",
    },
  };

  return (
    <div className="relative flex gap-3 pb-5 last:pb-1">
      {number !== 5 && (
        <div className="absolute left-[13px] top-7 h-[calc(100%-18px)] w-px bg-[#30394b]" />
      )}

      <div
        className={`relative z-10 flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-full border ${colors[tone].icon}`}
      >
        <Icon className="h-4 w-4" />
      </div>

      <div className="min-w-0 flex-1 pt-0.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h3 className={`text-xs font-semibold ${colors[tone].title}`}>
            {number}. {title}
          </h3>

          <span
            className={`shrink-0 rounded border px-1.5 py-1 font-mono text-[10px] font-semibold ${colors[tone].status}`}
          >
            {status}
          </span>
        </div>

        <p className="mt-1 text-xs leading-[17px] text-[#929bad]">
          {description}
        </p>

        {detail && (
          <div className="mt-2 rounded border border-[#71343c] bg-[#21151c] px-2.5 py-2 font-mono text-[11px] leading-[16px] text-[#fca5a5]">
            {detail}
          </div>
        )}
      </div>
    </div>
  );
}

export default function QuarantinedADRDetailPage() {
  const router = useRouter();
  const params = useParams<{ adrId: string }>();

  const [showDiagnostic, setShowDiagnostic] = useState(false);

  const { can } = usePermissions();
  const canSearch = can("SEARCH_ADR");

  const adrId = decodeURIComponent(params.adrId);

  const {
    data: adr,
    isLoading,
    isError,
    error,
    refetch,
  } = useADRDiffQuery(canSearch ? adrId : null);

  if (!canSearch) {
    return (
      <main className="flex min-h-[60vh] flex-col items-center justify-center px-6 text-center">
        <ShieldAlert className="mb-4 h-9 w-9 text-[#f87171]" />

        <h1 className="text-xl font-semibold text-[#e2e8f0]">
          Access restricted
        </h1>

        <p className="mt-2 text-sm text-[#8993a7]">
          You do not have permission to inspect quarantined ADRs.
        </p>
      </main>
    );
  }

  if (isLoading) {
    return (
      <main className="space-y-4 p-6">
        <div className="h-9 w-56 animate-pulse rounded bg-[#202838]" />
        <div className="h-48 animate-pulse rounded bg-[#1b2230]" />
        <div className="h-64 animate-pulse rounded bg-[#1b2230]" />
      </main>
    );
  }

  if (isError || !adr) {
    return (
      <main className="p-6">
        <button
          type="button"
          onClick={() => router.push("/adr-governance")}
          className="mb-5 inline-flex items-center gap-2 text-sm text-[#9ba7ba] hover:text-white"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to ADR Governance
        </button>

        <div role="alert" className="border border-[#71343c] bg-[#2b1c25] p-5">
          <p className="text-base font-semibold text-[#fca5a5]">
            Failed to load ADR details
          </p>

          <p className="mt-2 text-sm text-[#c49ba3]">
            {error instanceof Error
              ? error.message
              : "The ADR could not be found."}
          </p>

          <button
            type="button"
            onClick={() => refetch()}
            className="mt-4 border border-[#71343c] px-3 py-2 text-sm text-[#fca5a5]"
          >
            Try again
          </button>
        </div>
      </main>
    );
  }

  const logs = adr.sanitization_logs ?? [];
  const latestLog = logs[0];

  const payload = asRecord(latestLog?.solution_architect_diff_payload);

  const counts = asRecord(latestLog?.presidio_entities_scrubbed);

  const nestedCounts = asRecord(counts.counts);

  const stage = readString(payload, "stage", "failed_stage");
  const errorType = readString(payload, "error_type", "exception_type");
  const errorMessage = readString(
    payload,
    "error_message",
    "exception",
    "message",
  );

  const adrCode = `ADR-${adr.id.slice(0, 8).toUpperCase()}`;

  const metadataRows: [string, string, "default" | "danger" | "success"][] = [
    ["ADR Identifier", adrCode, "default"],
    ["Document Title", adr.title, "default"],
    ["Repository Context", adr.repository_name ?? "Unavailable", "default"],
    [
      "Ingestion Source",
      adr.source_repository_id ? "Git Repository" : "Unavailable",
      "default",
    ],
    ["Source File", adr.file_path ?? "Unavailable", "default"],
    ["Source Commit", adr.source_commit_sha ?? "Unavailable", "default"],
    ["Raw Content Exposure", "Restricted", "success"],
    ["Vector Indexing", "Blocked", "danger"],
  ];

  const entityCategories = ["EMAIL", "API_TOKEN", "IP_ADDRESS", "COMPANY_NAME"];

  return (
    <main className="min-h-full bg-[#10131e] px-4 py-5 text-[#e2e8f0] sm:px-5 lg:px-6 lg:py-6">
      {/* Breadcrumb and top navigation */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tracking-[0.12em] text-[#8b96a9]">
          <span>GOVERNANCE &amp; AUDIT</span>
          <span>/</span>
          <span>SECURITY SANDBOX</span>
          <span>/</span>
          <span className="text-[#dce3ee]">ADR QUARANTINE</span>
        </div>

        <button
          type="button"
          onClick={() => router.push("/adr-governance")}
          className="inline-flex h-[34px] items-center gap-2 border border-[#30394b] bg-[#171c29] px-3 text-xs text-[#c3ccda] transition-colors hover:bg-[#232b3b]"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to ADR Governance
        </button>
      </div>

      {/* Page heading */}
      <header className="mb-5">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold tracking-tight text-[#edf1f8]">
            Quarantined ADR
          </h1>

          <span className="border border-[#16444c] bg-[#12313a] px-2 py-1 font-mono text-[11px] font-semibold text-[#40dce5]">
            {adrCode}
          </span>

          <span className="inline-flex items-center gap-1.5 border border-[#71343c] bg-[#351f29] px-2 py-1 font-mono text-[11px] font-semibold text-[#f87171]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#f87171]" />
            QUARANTINED
          </span>

          <span className="border border-[#59404a] bg-[#211b25] px-2 py-1 font-mono text-[11px] font-semibold text-[#c6a9b2]">
            SECURITY FAILURE
          </span>
        </div>

        <p className="mt-2 max-w-4xl text-sm leading-[21px] text-[#929bad]">
          This document was isolated because the PII scanning process could not
          be completed safely. The processing pipeline has been halted to
          prevent data leakage in strict accordance with the applicable
          governance requirements.
        </p>
      </header>

      {/* Security failure panel */}
      <section className="mb-4 border border-[#71343c] bg-[#151720] p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center border border-[#71343c] bg-[#351f29]">
            <AlertTriangle className="h-5 w-5 text-[#f87171]" />
          </div>

          <div className="min-w-0 flex-1">
            <h2 className="font-mono text-sm font-bold tracking-[0.1em] text-[#f87171]">
              PII SCANNING ENGINE EXCEPTION — HARD STOP
            </h2>

            <p className="mt-1.5 text-sm leading-[19px] text-[#b8c0ce]">
              {errorMessage ??
                "The sanitization process could not be verified successfully. The ingestion pipeline has been halted and the document quarantined."}
            </p>
          </div>
        </div>

        {/* Five metric cards */}
        <div className="mt-4 grid grid-cols-2 gap-2 lg:grid-cols-5">
          <MetricCard
            label="Component"
            value="Microsoft Presidio"
            detail="NER Engine"
          />

          <MetricCard
            label="Target Process"
            value="Deep PII Scrubbing"
            detail="Regex + Entity Recognition"
          />

          <MetricCard
            label="Execution Result"
            value="Failed"
            detail={errorType ?? "Failure recorded"}
            tone="danger"
          />

          <MetricCard
            label="Pipeline State"
            value="Halted"
            detail="Bypasses Disabled"
            tone="warning"
          />

          <MetricCard
            label="Document Isolation"
            value="Active"
            detail="Zero Egress Allowed"
            tone="success"
          />
        </div>

        <div className="mt-4 flex items-center gap-2 border-t border-[#392b37] pt-3 text-xs leading-5 text-[#d6b66d]">
          <Info className="h-4 w-4 shrink-0" />
          Unverified content must not proceed to downstream processing or vector
          indexing.
        </div>
      </section>

      {/* Main two-column layout */}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[1.15fr_0.85fr]">
        {/* LEFT COLUMN */}
        <div className="space-y-4">
          {/* Document metadata */}
          <Panel
            title="DOCUMENT METADATA & INGESTION TRACE"
            icon={FileText}
            action={
              <span className="border border-[#293142] bg-[#111620] px-2 py-1 font-mono text-[10px] text-[#929bad]">
                SOURCE: {adr.source_repository_id ? "GIT" : "UNKNOWN"}
              </span>
            }
          >
            <div className="px-4 py-2">
              {metadataRows.map(([label, value, tone]) => (
                <MetadataRow
                  key={label}
                  label={label}
                  value={value}
                  tone={tone}
                />
              ))}
            </div>
          </Panel>

          {/* Ephemeral enclave */}
          <Panel
            title="EPHEMERAL ENCLAVE BOUNDARY"
            icon={ShieldCheck}
            action={
              <span className="border border-[#164d42] bg-[#12352f] px-2 py-1 font-mono text-[10px] font-semibold text-[#34d399]">
                ISOLATION ACTIVE
              </span>
            }
          >
            <div className="grid grid-cols-1 gap-2 p-4 sm:grid-cols-3">
              <MetricCard
                label="Isolation Status"
                value="Active"
                tone="success"
              />

              <MetricCard
                label="Raw Content"
                value="Restricted"
                tone="default"
              />

              <MetricCard
                label="Downstream Access"
                value="Blocked"
                tone="danger"
              />
            </div>

            <div className="mx-4 mb-4 flex items-start gap-2 border border-[#293142] bg-[#111620] p-3">
              <LockKeyhole className="mt-0.5 h-4 w-4 shrink-0 text-[#8995a9]" />

              <p className="text-xs leading-[19px] text-[#929bad]">
                The unverified document remains isolated until the scanning
                failure is addressed. Unsanitized records are strictly
                quarantined to guarantee zero exposure to search graphs or team
                members.
              </p>
            </div>
          </Panel>
        </div>

        {/* RIGHT COLUMN */}
        <aside className="space-y-4">
          {/* Pipeline lifecycle */}
          <Panel
            title="PIPELINE LIFECYCLE BREAKDOWN"
            icon={Workflow}
            action={
              <span className="border border-[#71343c] bg-[#351f29] px-2 py-1 font-mono text-[10px] font-semibold text-[#f87171]">
                STAGE 2 HALTED
              </span>
            }
          >
            <div className="p-4">
              <PipelineStep
                number={1}
                title="ADR Extraction"
                description="Document structure was extracted successfully."
                status="COMPLETED"
                tone="success"
                icon={CheckCircle2}
              />

              <PipelineStep
                number={2}
                title="PII Scanning (Presidio Engine)"
                description="The scanning process failed during entity recognition."
                status="FAILED — CRITICAL"
                tone="danger"
                icon={XCircle}
                detail={
                  errorMessage ??
                  (errorType
                    ? `Exception: ${errorType}`
                    : "The available diagnostic log does not contain a detailed exception message.")
                }
              />

              <PipelineStep
                number={3}
                title="LLM Pattern Generalization"
                description="Blocked because the upstream scanning stage failed."
                status="NOT STARTED"
                tone="muted"
                icon={Ban}
              />

              <PipelineStep
                number={4}
                title="Human Review"
                description="Manual review is unavailable while the document remains quarantined."
                status="NOT AVAILABLE"
                tone="muted"
                icon={Ban}
              />

              <PipelineStep
                number={5}
                title="Vector Indexing"
                description="The quarantined document has not been indexed."
                status="BLOCKED"
                tone="muted"
                icon={LockKeyhole}
              />
            </div>
          </Panel>

          {/* Security protocol and actions */}
          <Panel title="SECURITY PROTOCOL & ACTIONS" icon={ShieldAlert}>
            <div className="space-y-3 p-4">
              <div className="grid grid-cols-2 gap-2">
                <MetricCard
                  label="Document Storage"
                  value="QUARANTINED"
                  tone="danger"
                />

                <MetricCard
                  label="Vector Search Exposure"
                  value="BLOCKED"
                  tone="default"
                />
              </div>

              <div className="flex items-start gap-2 border border-[#293142] bg-[#111620] p-3">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-[#929bad]" />

                <p className="text-xs leading-[18px] text-[#929bad]">
                  Quarantined ADRs cannot be approved or rejected through the
                  normal review workflow. Resolve the security failure and rerun
                  sanitization before returning the document to review.
                </p>
              </div>

              {/* QUARANTINE RECOVERY ACTIONS */}
              <div className="space-y-2 border-t border-[#293142] pt-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-mono text-[10px] font-semibold tracking-wider text-[#929bad]">
                    RECOVERY ACTIONS
                  </h3>

                  <span className="border border-[#66502d] bg-[#392e20] px-2 py-1 text-[9px] font-semibold text-[#f2bd62]">
                    COMING SOON
                  </span>
                </div>

                <button
                  type="button"
                  disabled
                  title="Coming soon"
                  className="flex w-full cursor-not-allowed items-center justify-between border border-[#30394b] bg-[#171d29] px-3 py-3 text-left opacity-50"
                >
                  <div>
                    <p className="text-xs font-semibold text-[#c0c9d7]">
                      Edit & Resubmit
                    </p>
                    <p className="mt-1 text-[10px] text-[#929bad]">
                      Edit the ADR and submit it for sanitization again.
                    </p>
                  </div>

                  <span className="ml-3 shrink-0 text-[9px] font-semibold text-[#929bad]">
                    SOON
                  </span>
                </button>

                <button
                  type="button"
                  disabled
                  title="Coming soon"
                  className="flex w-full cursor-not-allowed items-center justify-between border border-[#30394b] bg-[#171d29] px-3 py-3 text-left opacity-50"
                >
                  <div>
                    <p className="text-xs font-semibold text-[#c0c9d7]">
                      Retry Sanitization
                    </p>
                    <p className="mt-1 text-[10px] text-[#929bad]">
                      Run the security scanning and sanitization process again.
                    </p>
                  </div>

                  <span className="ml-3 shrink-0 text-[9px] font-semibold text-[#929bad]">
                    SOON
                  </span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => router.push("/adr-governance")}
                className="flex h-[42px] w-full items-center justify-center gap-2 rounded-sm bg-[#16d99b] px-3 text-sm font-semibold text-[#071b17] transition-colors hover:bg-[#2aebb0]"
              >
                <ArrowLeft className="h-4 w-4" />
                Return to Pending Review Queue
              </button>

              <button
                type="button"
                onClick={() => setShowDiagnostic((current) => !current)}
                className="flex h-[38px] w-full items-center justify-center gap-2 border border-[#30394b] bg-[#171d29] px-3 text-xs font-medium text-[#c0c9d7] transition-colors hover:bg-[#222b3b]"
              >
                <TerminalSquare className="h-4 w-4" />
                {showDiagnostic ? "Hide Diagnostic Log" : "View Diagnostic Log"}
              </button>

              {showDiagnostic && (
                <div className="border border-[#30394b] bg-[#10141e] p-3">
                  <div className="mb-3 flex items-center gap-2">
                    <TerminalSquare className="h-4 w-4 text-[#40dce5]" />

                    <span className="font-mono text-xs font-semibold tracking-wide text-[#40dce5]">
                      SANITIZATION DIAGNOSTIC LOG
                    </span>
                  </div>

                  {latestLog ? (
                    <div className="space-y-2 font-mono text-xs leading-[18px] text-[#aeb9ca]">
                      <p className="break-all">
                        <span className="text-[#748198]">LOG ID: </span>
                        {latestLog.id}
                      </p>

                      <p>
                        <span className="text-[#748198]">TIMESTAMP: </span>
                        {formatDate(latestLog.created_at)}
                      </p>

                      <p>
                        <span className="text-[#748198]">STAGE: </span>
                        {stage ?? "Not recorded"}
                      </p>

                      <p>
                        <span className="text-[#748198]">ERROR TYPE: </span>
                        {errorType ?? "Not recorded"}
                      </p>

                      <p className="break-words">
                        <span className="text-[#748198]">ERROR MESSAGE: </span>
                        {errorMessage ?? "Not recorded"}
                      </p>

                      <div className="border-t border-[#293142] pt-2">
                        <p className="mb-2 text-[#748198]">
                          PRESIDIO ENTITIES SCRUBBED
                        </p>

                        <div className="grid grid-cols-2 gap-2">
                          {entityCategories.map((category) => {
                            const value =
                              nestedCounts[category] ?? counts[category];

                            return (
                              <div
                                key={category}
                                className="flex justify-between gap-2 border border-[#293142] bg-[#171d29] px-2 py-2"
                              >
                                <span className="text-[#929bad]">
                                  {category}
                                </span>

                                <span className="text-[#40dce5]">
                                  {typeof value === "number" ? value : "N/A"}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs leading-5 text-[#929bad]">
                      No sanitization diagnostic log is available for this ADR.
                    </p>
                  )}
                </div>
              )}
            </div>
          </Panel>
        </aside>
      </div>
    </main>
  );
}
