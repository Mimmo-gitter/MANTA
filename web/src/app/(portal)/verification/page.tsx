import { Suspense } from "react";
import { VerificationRunList } from "@/components/verification/verification-run-list";

function VerificationListFallback() {
  return (
    <div className="min-h-full space-y-6 p-4 sm:p-6 lg:p-8">
      <div className="h-14 w-full max-w-72 animate-pulse rounded-lg bg-[#111522]" />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="h-24 animate-pulse rounded-lg border border-[#1e293b] bg-[#111522]"
          />
        ))}
      </div>
      <div className="h-64 animate-pulse rounded-xl border border-[#292e3d] bg-[#111522]" />
    </div>
  );
}

export default function VerificationPage() {
  return (
    <Suspense fallback={<VerificationListFallback />}>
      <VerificationRunList />
    </Suspense>
  );
}
