import { Suspense } from "react";
import { ScipIndexWorkspace } from "@/components/refactoring-verification/scip-index-workspace";

function ScipWorkspaceFallback() {
  return (
    <div className="mx-auto w-full max-w-[1240px] space-y-4 px-4 py-5 sm:px-6">
      <div className="h-14 w-full max-w-80 animate-pulse rounded-[8px] bg-[#0f1422]" />
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="h-20 animate-pulse rounded-[8px] border border-[#1e2636] bg-[#0f1422]"
          />
        ))}
      </div>
      <div className="h-64 animate-pulse rounded-[8px] border border-[#1e2636] bg-[#0f1422]" />
    </div>
  );
}

export default function RefactoringVerificationPage() {
  return (
    <Suspense fallback={<ScipWorkspaceFallback />}>
      <ScipIndexWorkspace />
    </Suspense>
  );
}
