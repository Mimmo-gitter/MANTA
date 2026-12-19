"use client";

import { useState } from "react";
import { Download, LoaderCircle } from "lucide-react";

import type { DoraDashboardViewModel } from "@/types/dora";

interface DoraPdfExportButtonProps {
  viewModel: DoraDashboardViewModel;
  projectName: string;
}

export function DoraPdfExportButton({
  viewModel,
  projectName,
}: DoraPdfExportButtonProps) {
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleExport = async () => {
    if (isExporting) return;

    setIsExporting(true);
    setError(null);

    try {
      const { exportDoraPdf } = await import("@/lib/dora/export-dora-pdf");

      exportDoraPdf(viewModel, projectName);
    } catch (err) {
      console.error("Failed to export DORA report:", err);
      setError("PDF export failed. Please try again.");
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={handleExport}
        disabled={isExporting}
        aria-busy={isExporting}
        className="inline-flex h-[36px] items-center gap-2 rounded-[6px] border border-[#00e599]/30 bg-[#00e599]/10 px-4 text-[0.75rem] font-medium text-[#00e599] transition-colors hover:bg-[#00e599]/15 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#00e599]"
      >
        {isExporting ? (
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
        ) : (
          <Download className="size-4" aria-hidden="true" />
        )}

        {isExporting ? "Generating PDF..." : "Export PDF"}
      </button>

      {error && (
        <p role="alert" className="text-[0.6875rem] text-[#ff6b6b]">
          {error}
        </p>
      )}
    </div>
  );
}
