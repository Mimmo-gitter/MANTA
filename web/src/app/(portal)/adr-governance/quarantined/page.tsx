"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  FileText,
  Search,
  ShieldAlert,
} from "lucide-react";

import { useADRsQuery } from "@/hooks/use-adr-governance";
import { usePermissions } from "@/hooks/use-permissions";

const PAGE_SIZE = 8;

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unknown date"
    : new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(date);
}

export default function QuarantinedADRsPage() {
  const router = useRouter();
  const { can } = usePermissions();
  const canSearch = can("SEARCH_ADR");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);

  const { data, isLoading, isError, error, refetch, isFetching } =
    useADRsQuery({ status: "quarantined", limit: 200 }, canSearch);

  const items = data?.items ?? [];

  const filteredItems = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return items;

    return items.filter((item) =>
      [
        item.title,
        item.id,
        item.repository_name ?? "",
        item.file_path ?? "",
      ]
        .join(" ")
        .toLowerCase()
        .includes(term),
    );
  }, [items, search]);

  const pageCount = Math.max(
    1,
    Math.ceil(filteredItems.length / PAGE_SIZE),
  );

  const currentPage = Math.min(page, pageCount);

  const pageItems = filteredItems.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  if (!canSearch) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center px-6 text-center">
        <ShieldAlert className="mb-4 h-8 w-8 text-[#f87171]" />

        <h1 className="text-lg font-semibold text-[#e2e8f0]">
          Access restricted
        </h1>

        <p className="mt-2 max-w-md text-sm text-[#8993a7]">
          You do not have permission to view quarantined ADRs.
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-full space-y-5 p-4 sm:p-6 lg:p-8">
      <button
        type="button"
        onClick={() => router.push("/adr-governance")}
        className="inline-flex items-center gap-2 text-xs text-[#9ba7ba] transition-colors hover:text-white"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to ADR Governance
      </button>

      <header className="flex flex-col justify-between gap-4 border-b border-[#293142] pb-5 sm:flex-row sm:items-end">
        <div>
          <div className="mb-2 flex items-center gap-2 font-mono text-[0.6875rem] tracking-[0.16em] text-[#929bad]">
            GOVERNANCE &amp; AUDIT
            <span>/</span>
            <span className="text-[#f87171]">
              ADR QUARANTINE
            </span>
          </div>

          <h1 className="text-2xl font-semibold text-[#e5eaf3]">
            Quarantined ADRs
          </h1>

          <p className="mt-2 max-w-2xl text-sm text-[#9ba7ba]">
            Documents isolated because sanitization or security verification
            could not complete safely.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start rounded-md border border-[#71343c] bg-[#2b1c25] px-3 py-2 sm:self-auto">
          <AlertTriangle className="h-4 w-4 text-[#f87171]" />

          <span className="font-mono text-xs font-semibold text-[#fca5a5]">
            {data?.total ?? items.length} QUARANTINED
          </span>
        </div>
      </header>

      <section className="overflow-hidden rounded-lg border border-[#293142] bg-[#151a27]">
        <div className="flex flex-col gap-3 border-b border-[#293142] p-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-[#e2e8f0]">
              Quarantine Registry
            </h2>

            <p className="mt-1 text-[0.6875rem] text-[#8995a9]">
              Select a record to inspect its failure details and isolation state.
            </p>
          </div>

          <label className="flex h-9 w-full items-center gap-2 rounded-md border border-[#30394b] bg-[#0e1320] px-3 sm:max-w-xs">
            <Search className="h-4 w-4 shrink-0 text-[#77849a]" />

            <input
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
              }}
              placeholder="Search ADRs..."
              className="min-w-0 flex-1 bg-transparent text-xs text-[#e2e8f0] outline-none placeholder:text-[#66738a]"
            />
          </label>
        </div>

        {isLoading ? (
          <div className="space-y-3 p-4">
            {[1, 2, 3].map((row) => (
              <div
                key={row}
                className="h-24 animate-pulse rounded-md bg-[#1d2432]"
              />
            ))}
          </div>
        ) : isError ? (
          <div className="p-6" role="alert">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#fca5a5]">
              <AlertTriangle className="h-4 w-4" />
              Failed to load quarantined ADRs
            </div>

            <p className="mt-2 text-xs text-[#c49ba3]">
              {error instanceof Error
                ? error.message
                : "Unexpected API error."}
            </p>

            <button
              type="button"
              onClick={() => refetch()}
              className="mt-4 rounded-md border border-[#71343c] px-3 py-2 text-xs text-[#fca5a5] hover:bg-[#43232d]"
            >
              Try again
            </button>
          </div>
        ) : pageItems.length === 0 ? (
          <div className="flex min-h-64 flex-col items-center justify-center px-6 py-12 text-center">
            <ShieldAlert className="mb-3 h-8 w-8 text-[#68758b]" />

            <h3 className="text-sm font-semibold text-[#dce3ee]">
              {search
                ? "No matching records"
                : "No quarantined ADRs"}
            </h3>

            <p className="mt-2 max-w-md text-xs leading-5 text-[#8995a9]">
              {search
                ? "Try another search term."
                : "There are currently no ADRs in quarantine. Documents will appear here if a security or sanitization check fails."}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#252d3d]">
            {pageItems.map((item) => (
              <article
                key={item.id}
                className="flex flex-col gap-4 p-4 transition-colors hover:bg-[#1b2230] sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <div className="mt-0.5 rounded-md border border-[#71343c] bg-[#2b1c25] p-2">
                    <FileText className="h-4 w-4 text-[#f87171]" />
                  </div>

                  <div className="min-w-0">
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[0.6875rem] text-[#42d5df]">
                        ADR-{item.id.slice(0, 8).toUpperCase()}
                      </span>

                      <span className="rounded bg-[#3b2029] px-2 py-0.5 font-mono text-[0.6875rem] font-semibold text-[#fca5a5]">
                        QUARANTINED
                      </span>
                    </div>

                    <h3 className="break-words text-sm font-medium text-[#e2e8f0]">
                      {item.title}
                    </h3>

                    <p className="mt-1 break-words text-[0.6875rem] text-[#9ba7ba]">
                      {item.repository_name || "Unknown repository"}
                      {item.file_path ? ` / ${item.file_path}` : ""}
                    </p>

                    <p className="mt-1 text-[0.6875rem] text-[#748198]">
                      Updated {formatDate(item.updated_at)}
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center justify-between gap-4 sm:justify-end">
                  <div className="text-right">
                    <p className="font-mono text-sm text-[#fca5a5]">
                      {item.redaction_count} redactions
                    </p>

                    <p className="mt-1 text-[0.6875rem] text-[#8995a9]">
                      {item.sanitization_verified
                        ? "Sanitization verified"
                        : "Verification incomplete"}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      router.push(
                        `/adr-governance/quarantined/${encodeURIComponent(item.id)}`,
                      )
                    }
                    className="inline-flex h-9 items-center gap-2 rounded-md border border-[#71343c] bg-[#351f29] px-3 text-xs font-semibold text-[#fca5a5] transition-colors hover:bg-[#482632]"
                  >
                    View Details
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[#293142] bg-[#101521] px-4 py-3">
          <span className="text-[0.6875rem] text-[#8995a9]">
            Showing {pageItems.length} of {filteredItems.length} records
            {isFetching ? " · Refreshing..." : ""}
          </span>

          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={currentPage <= 1}
              onClick={() =>
                setPage((value) => Math.max(1, value - 1))
              }
              className="text-xs text-[#9ba7ba] hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
            >
              Previous
            </button>

            <span className="font-mono text-[0.6875rem] text-[#cbd5e1]">
              {currentPage} / {pageCount}
            </span>

            <button
              type="button"
              disabled={currentPage >= pageCount}
              onClick={() =>
                setPage((value) => Math.min(pageCount, value + 1))
              }
              className="text-xs text-[#9ba7ba] hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
            >
              Next
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}