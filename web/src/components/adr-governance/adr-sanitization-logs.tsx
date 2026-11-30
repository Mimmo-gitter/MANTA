"use client";

import {
  Activity,
  Clock3,
  FileSearch,
  ShieldCheck,
  Sparkles,
} from "lucide-react";

import type { ADRSanitizationLogItem } from "@/types/adr-governance";

interface ADRSanitizationLogsProps {
  logs: ADRSanitizationLogItem[];
}

function formatDate(value: string) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function getEntityEntries(entities: Record<string, unknown>) {
  return Object.entries(entities).filter(
    ([, value]) => typeof value === "number" && value > 0
  );
}

export function ADRSanitizationLogs({
  logs,
}: ADRSanitizationLogsProps) {
  return (
    <section className="overflow-hidden rounded-lg border border-[#272d3b] bg-[#151a25]">
      <div className="flex items-center justify-between border-b border-[#272d3b] bg-[#1b202c] px-4 py-3">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-[#00d9e5]" />
          <h2 className="text-sm font-semibold text-[#e2e8f0]">
            Sanitization Logs
          </h2>
        </div>

        <span className="rounded border border-[#343b4d] bg-[#222938] px-2 py-1 font-mono text-[10px] text-[#aeb7c9]">
          {logs.length} EVENTS
        </span>
      </div>

      {logs.length === 0 ? (
        <div className="flex min-h-[140px] flex-col items-center justify-center px-5 text-center">
          <FileSearch className="mb-2 h-6 w-6 text-[#657087]" />
          <p className="text-xs font-medium text-[#cbd5e1]">
            No sanitization logs available
          </p>
          <p className="mt-1 text-[10px] text-[#7c879d]">
            The backend has not returned any log entries for this ADR.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-[#272d3b]">
          {logs.map((log) => {
            const entityEntries = getEntityEntries(
              log.presidio_entities_scrubbed
            );

            const totalEntities = entityEntries.reduce(
              (total, [, count]) => total + (count as number),
              0
            );

            return (
              <article key={log.id} className="space-y-3 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="flex h-7 w-7 items-center justify-center rounded bg-[#12313a]">
                      <ShieldCheck className="h-3.5 w-3.5 text-[#00d9e5]" />
                    </span>
                    <div>
                      <p className="text-xs font-medium text-[#e2e8f0]">
                        Sanitization event
                      </p>
                      <p className="font-mono text-[9px] text-[#737f94]">
                        LOG-{log.id.slice(0, 8).toUpperCase()}
                      </p>
                    </div>
                  </div>

                  <span className="flex items-center gap-1.5 text-[10px] text-[#8993a7]">
                    <Clock3 className="h-3 w-3" />
                    {formatDate(log.created_at)}
                  </span>
                </div>

                {log.raw_input_snippet && (
                  <div className="rounded-md border border-[#343044] bg-[#1e1b29] p-3">
                    <p className="mb-1.5 text-[9px] font-semibold tracking-wider text-[#b6a2c9]">
                      RAW INPUT SNIPPET
                    </p>
                    <p className="break-words font-mono text-[10px] leading-5 text-[#b9afc5]">
                      {log.raw_input_snippet}
                    </p>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="rounded-md border border-[#293344] bg-[#111722] p-3">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-[9px] font-semibold tracking-wider text-[#8993a7]">
                        PRESIDIO ENTITIES
                      </span>
                      <span className="font-mono text-sm font-semibold text-[#00d9e5]">
                        {totalEntities}
                      </span>
                    </div>

                    {entityEntries.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {entityEntries.map(([name, count]) => (
                          <span
                            key={name}
                            className="rounded border border-[#344253] bg-[#1c2936] px-2 py-1 text-[9px] text-[#a9c5d4]"
                          >
                            {name}: {String(count)}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-[10px] text-[#737f94]">
                        No numeric entity counts provided
                      </p>
                    )}
                  </div>

                  <div className="rounded-md border border-[#293344] bg-[#111722] p-3">
                    <div className="mb-2 flex items-center gap-2">
                      <Sparkles className="h-3.5 w-3.5 text-[#b69aff]" />
                      <span className="text-[9px] font-semibold tracking-wider text-[#8993a7]">
                        LLM ABSTRACTION
                      </span>
                    </div>

                    <p className="font-mono text-lg font-semibold text-[#c4b5fd]">
                      {log.llm_abstraction_prompt_tokens ?? "—"}
                    </p>
                    <p className="text-[9px] text-[#737f94]">
                      Prompt tokens
                    </p>
                  </div>
                </div>

                {log.solution_architect_diff_payload && (
                  <details className="group rounded-md border border-[#293344] bg-[#111722]">
                    <summary className="cursor-pointer px-3 py-2.5 text-[10px] font-medium text-[#aeb8c9] transition hover:text-[#00d9e5]">
                      View Solution Architect diff payload
                    </summary>
                    <pre className="max-h-64 overflow-auto border-t border-[#293344] p-3 font-mono text-[10px] leading-5 text-[#8993a7]">
                      {JSON.stringify(
                        log.solution_architect_diff_payload,
                        null,
                        2
                      )}
                    </pre>
                  </details>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
