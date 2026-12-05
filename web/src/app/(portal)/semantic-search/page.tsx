import { Suspense } from "react";
import { ADRKnowledgeWorkspace } from "@/components/adr-search/adr-knowledge-workspace";

function SemanticSearchFallback() {
  return (
    <div className="mx-auto w-full max-w-[1240px] space-y-4 px-4 py-5 sm:px-6">
      <div className="h-14 w-72 animate-pulse rounded-[8px] bg-[#0f1422]" />
      <div className="h-24 w-full animate-pulse rounded-[8px] border border-[#1e2636] bg-[#0f1422]" />
      <div className="h-32 w-full animate-pulse rounded-[8px] border border-[#1e2636] bg-[#0f1422]" />
    </div>
  );
}

export default function SemanticSearchPage() {
  return (
    <Suspense fallback={<SemanticSearchFallback />}>
      <ADRKnowledgeWorkspace mode="search" />
    </Suspense>
  );
}
