import { Suspense } from "react";
import { AuditLogWorkspace } from "@/components/audit-log/audit-log-workspace";

function AuditLogFallback() {
  return (
    <div className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8">
      <div className="h-14 w-72 animate-pulse rounded-lg bg-[#111522]" />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="h-24 animate-pulse rounded-lg border border-[#1e293b] bg-[#111522]"
          />
        ))}
      </div>
      <div className="h-72 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
    </div>
  );
}

export default function AuditLogPage() {
  return (
    <Suspense fallback={<AuditLogFallback />}>
      <AuditLogWorkspace />
    </Suspense>
  );
}
