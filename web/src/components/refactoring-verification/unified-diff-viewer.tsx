"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, FileCode2, FlaskConical } from "lucide-react";
import { parseUnifiedDiff } from "@/lib/refactoring-proposals-api";
import { cn } from "@/lib/utils";

interface UnifiedDiffViewerProps {
  diff?: string | null;
  testId?: string;
}

interface GeneratedUnitTestsViewerProps {
  code?: string | null;
  testId?: string;
}

function useTransientCopyState() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copyText = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  return { copied, copyText };
}

/** Semantic unified diff renderer with per-file headers, old/new line numbers, and copy support. */
export function UnifiedDiffViewer({ diff, testId }: UnifiedDiffViewerProps) {
  const parsed = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const { copied, copyText } = useTransientCopyState();

  if (parsed.files.length === 0) {
    return (
      <div
        data-testid={testId ?? "proposal-diff-empty"}
        className="rounded-lg border border-[#292e3d] bg-[#0c111b] px-5 py-8 text-center text-xs text-[#8998b0]"
      >
        No unified diff was included for this refactoring proposal.
      </div>
    );
  }

  return (
    <div data-testid={testId ?? "proposal-diff-viewer"} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 font-mono text-[0.6875rem]">
          <span className="text-[#9aa8bf]">
            {parsed.files.length} {parsed.files.length === 1 ? "file" : "files"}
          </span>
          <span className="rounded border border-[#103c32] bg-[#103c32]/60 px-2 py-0.5 font-bold text-[#00e599]">
            +{parsed.additions}
          </span>
          <span className="rounded border border-[#f87171]/35 bg-[#f87171]/15 px-2 py-0.5 font-bold text-[#f87171]">
            -{parsed.deletions}
          </span>
        </div>

        <button
          type="button"
          onClick={() => void copyText(diff ?? "")}
          data-testid="proposal-copy-diff-btn"
          className="inline-flex items-center gap-1.5 rounded-md border border-[#292e3d] bg-[#1d2230] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#cbd5e1] transition-colors hover:border-[#39d5e0]/50 hover:text-white"
        >
          {copied ? (
            <>
              <Check className="size-3 text-[#00e599]" aria-hidden="true" />
              <span>Copied Diff</span>
            </>
          ) : (
            <>
              <Copy className="size-3" aria-hidden="true" />
              <span>Copy Diff</span>
            </>
          )}
        </button>
      </div>

      {parsed.files.map((file, fileIdx) => (
        <section
          key={`${file.path}-${fileIdx}`}
          data-testid={`proposal-diff-file-${fileIdx}`}
          className="overflow-hidden rounded-lg border border-[#292e3d] bg-[#0c111b]"
        >
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#292e3d] bg-[#151a28] px-3 py-2 sm:px-3.5">
            <span className="inline-flex min-w-0 max-w-full items-center gap-2 font-mono text-xs font-semibold text-[#e2e8f0]">
              <FileCode2
                className="size-3.5 shrink-0 text-[#39d5e0]"
                aria-hidden="true"
              />
              <span className="min-w-0 break-all sm:truncate sm:break-normal">{file.path}</span>
            </span>

            <div className="flex items-center gap-2 font-mono text-[0.6875rem]">
              <span className="text-[#00e599]">+{file.additions}</span>
              <span className="text-[#f87171]">-{file.deletions}</span>
            </div>
          </header>

          <div
            tabIndex={0}
            role="region"
            aria-label={`Unified diff for ${file.path}`}
            className="max-h-[420px] overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
          >
            <table className="w-full border-collapse font-mono text-[0.71875rem] leading-[1.1875rem]">
              <tbody>
                {file.lines.map((line, lineIdx) => {
                  const rowBg =
                    line.type === "add"
                      ? "bg-[#00e599]/[0.09] text-[#bbf7d0]"
                      : line.type === "delete"
                        ? "bg-[#f87171]/[0.10] text-[#fecaca]"
                        : line.type === "hunk"
                          ? "bg-[#12313a]/65 text-[#39d5e0]"
                          : line.type === "meta"
                            ? "bg-[#111522] text-[#69778f]"
                            : "text-[#cbd5e1]";

                  return (
                    <tr key={lineIdx} className={rowBg}>
                      <td className="w-8 select-none border-r border-[#1e293b] px-1.5 py-0.5 text-right text-[0.6875rem] text-[#69778f] sm:w-10 sm:px-2">
                        {line.oldLine ?? ""}
                      </td>
                      <td className="w-8 select-none border-r border-[#1e293b] px-1.5 py-0.5 text-right text-[0.6875rem] text-[#69778f] sm:w-10 sm:px-2">
                        {line.newLine ?? ""}
                      </td>
                      <td className="px-3 py-0.5 whitespace-pre">
                        <span
                          className={cn(
                            line.type === "add" && "text-[#00e599]",
                            line.type === "delete" && "text-[#f87171]",
                          )}
                        >
                          {line.content}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}

/** Line-numbered monospace viewer for LLM-generated regression unit tests. */
export function GeneratedUnitTestsViewer({
  code,
  testId,
}: GeneratedUnitTestsViewerProps) {
  const { copied, copyText } = useTransientCopyState();
  const lines = useMemo(() => {
    if (typeof code !== "string" || !code.trim()) return [];
    return code.replace(/\r\n/g, "\n").split("\n");
  }, [code]);

  if (lines.length === 0) {
    return (
      <div
        data-testid={testId ?? "proposal-tests-empty"}
        className="rounded-lg border border-[#292e3d] bg-[#0c111b] px-5 py-8 text-center text-xs text-[#8998b0]"
      >
        No generated unit tests were attached to this refactoring proposal.
      </div>
    );
  }

  return (
    <div data-testid={testId ?? "proposal-tests-viewer"} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-2 font-mono text-[0.6875rem] text-[#9aa8bf]">
          <FlaskConical
            className="size-3.5 text-[#00e599]"
            aria-hidden="true"
          />
          <span>Generated Regression Unit Tests · {lines.length} lines</span>
        </div>

        <button
          type="button"
          onClick={() => void copyText(code ?? "")}
          data-testid="proposal-copy-tests-btn"
          className="inline-flex items-center gap-1.5 rounded-md border border-[#292e3d] bg-[#1d2230] px-2.5 py-1 font-mono text-[0.6875rem] font-medium text-[#cbd5e1] transition-colors hover:border-[#39d5e0]/50 hover:text-white"
        >
          {copied ? (
            <>
              <Check className="size-3 text-[#00e599]" aria-hidden="true" />
              <span>Copied Tests</span>
            </>
          ) : (
            <>
              <Copy className="size-3" aria-hidden="true" />
              <span>Copy Unit Tests</span>
            </>
          )}
        </button>
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-label="Generated regression unit tests code"
        className="max-h-[440px] overflow-auto rounded-lg border border-[#292e3d] bg-[#0c111b] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
      >
        <table className="w-full border-collapse font-mono text-[0.71875rem] leading-[1.1875rem]">
          <tbody>
            {lines.map((line, idx) => (
              <tr key={idx} className="hover:bg-[#191e2b]/60">
                <td className="w-11 select-none border-r border-[#1e293b] px-2.5 py-0.5 text-right text-[0.6875rem] text-[#69778f]">
                  {idx + 1}
                </td>
                <td className="px-3.5 py-0.5 whitespace-pre text-[#e2e8f0]">
                  {line}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
