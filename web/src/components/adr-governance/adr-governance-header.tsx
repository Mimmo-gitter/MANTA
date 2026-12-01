
"use client";

import { ChevronDown, SlidersHorizontal } from "lucide-react";

export function ADRGovernanceHeader() {
  return (
    <header className="w-full">
      {/* Breadcrumb */}
      <div className="mb-4 flex items-center gap-3 text-[11px] font-medium tracking-[0.12em]">
        <span className="text-[#8b978e]">
          GOVERNANCE &amp; AUDIT
        </span>

        <span className="text-[#566176]">/</span>

        <span className="text-[#00e599]">
          PENDING APPROVALS
        </span>
      </div>

      {/* Title and scope */}
      <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <h1 className="text-[28px] font-semibold leading-tight tracking-tight text-[#e2e4ef]">
            ADR Governance
          </h1>

          <p className="mt-1 max-w-[650px] text-sm leading-[21px] text-[#b0c1b6]">
            Review and verify sanitized architectural decision records
            before indexing into tenant vector repository.
          </p>
        </div>

        {/* Scope selector — visual layout matching Figma */}
        <div className="flex shrink-0 items-center gap-3 self-start bg-[#0c111b] px-4 py-3 lg:mt-3">
          <SlidersHorizontal className="h-4 w-4 text-[#89978e]" />

          <span className="text-[11px] font-medium tracking-[0.08em] text-[#89978e]">
            SCOPE:
          </span>

          <span className="text-xs text-[#d0d5df]">
            All Scopes
          </span>

          <ChevronDown className="h-3.5 w-3.5 text-[#89978e]" />
        </div>
      </div>
    </header>
  );
}
