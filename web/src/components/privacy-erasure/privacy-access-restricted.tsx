"use client";

import Link from "next/link";
import { ArrowLeft, ShieldX } from "lucide-react";
import { cn } from "@/lib/utils";
import { PRIMARY_BUTTON_CLASS } from "./privacy-primitives";

interface PrivacyAccessRestrictedProps {
  currentRoleLabel: string;
  /** True when the backend itself returned 403 despite the local permission matrix. */
  deniedByServer?: boolean;
}

export function PrivacyAccessRestricted({
  currentRoleLabel,
  deniedByServer = false,
}: PrivacyAccessRestrictedProps) {
  return (
    <div className="flex min-h-[420px] items-center justify-center py-10">
      <section
        role="alert"
        data-testid="privacy-access-restricted"
        className="w-full max-w-[500px] rounded-2xl border border-[#2b3344] bg-[#1e2330] px-5 py-8 text-center sm:px-8"
      >
        <span className="mx-auto flex size-12 items-center justify-center rounded-xl border border-[#ef4444]/50 bg-[#3b1418]">
          <ShieldX className="size-5 text-[#f87171]" aria-hidden="true" />
        </span>
        <h2 className="mt-5 text-[1rem] font-semibold text-[#f1f5f9]">Access Restricted</h2>
        <p className="mt-2.5 text-[0.875rem] leading-[1.3125rem] text-[#94a3b8]">
          {deniedByServer
            ? "The server denied access to the contributor directory for your account in this tenant."
            : "GDPR erasure operations are available only to authorized Tenant Administrators."}
        </p>
        <dl className="mt-5 space-y-2 rounded-xl border border-[#2b3344] bg-[#181d29] px-4 py-3 text-[0.8125rem]">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-left">
            <dt className="text-[#94a3b8]">Current user role</dt>
            <dd className="break-words font-mono text-[0.78125rem] font-semibold text-[#e2e8f0]">{currentRoleLabel}</dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-left">
            <dt className="text-[#94a3b8]">{deniedByServer ? "Required permission" : "Required role"}</dt>
            <dd className="break-all font-mono text-[0.78125rem] font-semibold text-[#00e599]">
              {deniedByServer ? "MANAGE_TENANT_USERS_AND_ROLES" : "Tenant Administrator"}
            </dd>
          </div>
        </dl>
        <Link href="/" className={cn(PRIMARY_BUTTON_CLASS, "mt-6 h-10 px-5")}>
          <ArrowLeft className="size-4" aria-hidden="true" />
          Return to Overview
        </Link>
      </section>
    </div>
  );
}
