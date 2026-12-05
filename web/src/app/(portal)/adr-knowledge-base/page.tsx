import { Suspense } from "react";
import { ADRKnowledgeWorkspace } from "@/components/adr-search/adr-knowledge-workspace";

function ADRKBFallback() {
  return (
    <div className="mx-auto w-full max-w-[1240px] space-y-4 px-4 py-5 sm:px-6">
      <div className="h-14 w-72 animate-pulse rounded-[8px] bg-[#0f1422]" />
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="h-20 animate-pulse rounded-[8px] border border-[#1e2636] bg-[#0f1422]"
          />
        ))}
      </div>
      <div className="h-24 w-full animate-pulse rounded-[8px] border border-[#1e2636] bg-[#0f1422]" />
    </div>
  );
}

export default function ADRKnowledgeBasePage() {
  return (
    <Suspense fallback={<ADRKBFallback />}>
      <ADRKnowledgeWorkspace mode="catalog" />
    </Suspense>
  );
}
