"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Lock } from "lucide-react";

import {
  ScopeAlertDrawer,
  type DrawerView,
  type ScopeReviewDecision,
} from "@/components/scope-creep/scope-alert-drawer";
import {
  ScopeAlertsPanel,
  type ScopePanelState,
} from "@/components/scope-creep/scope-alerts-panel";
import { ScopeFilterBar } from "@/components/scope-creep/scope-filter-bar";
import {
  ScopeKpiCards,
  ScopeKpiCardsError,
  ScopeKpiCardsSkeleton,
} from "@/components/scope-creep/scope-kpi-cards";
import { ScopePageHeader } from "@/components/scope-creep/scope-page-header";
import { ScopeReviewModal } from "@/components/scope-creep/scope-review-modal";
import {
  useReviewScopeAlert,
  useScopeAlert,
  useScopeAlertHistory,
  useScopeAlerts,
  useScopeCreepAccess,
  useScopeCreepStream,
} from "@/hooks/use-scope-creep";
import {
  DEFAULT_SCOPE_FILTERS,
  describeReviewError,
  describeScopeError,
} from "@/lib/scope-creep-api";
import type {
  ScopeAlertFilters,
  ScopeAlertListItem,
} from "@/types/scope-creep";

const SEARCH_DEBOUNCE_MS = 300;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function NoAccess() {
  return (
    <div
      data-testid="scope-no-access"
      className="flex min-h-[320px] flex-col items-center justify-center gap-[8px] rounded-[12px] border border-[#262f3b] bg-[#171e26] px-[24px] text-center"
    >
      <Lock className="size-[22px] text-[#8b949e]" aria-hidden="true" />
      <h2 className="text-[1.125rem] font-semibold text-[#e6edf3]">
        Access restricted
      </h2>
      <p className="max-w-[420px] text-[0.8125rem] text-[#8b949e]">
        Scope creep alerts are available to Project Managers, Delivery Directors
        and Tenant Admins.
      </p>
    </div>
  );
}

function ScopeCreepContent() {
  const hasAccess = useScopeCreepAccess();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const projectParam = searchParams.get("project");
  const initialProjectId =
    projectParam && UUID_RE.test(projectParam)
      ? projectParam
      : DEFAULT_SCOPE_FILTERS.projectId;

  const [filters, setFilters] = useState<ScopeAlertFilters>(() => ({
    ...DEFAULT_SCOPE_FILTERS,
    projectId: initialProjectId,
  }));
  const [searchInput, setSearchInput] = useState("");
  const [view, setView] = useState<DrawerView>("details");
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewDecision, setReviewDecision] = useState<ScopeReviewDecision>("CONFIRMED");
  const [reviewError, setReviewError] = useState<string | null>(null);

  const changeParam = searchParams.get("change");
  const selectedId =
    changeParam && UUID_RE.test(changeParam) ? changeParam : null;

  const list = useScopeAlerts(filters, hasAccess);
  const selectedProjectId =
    filters.projectId !== "ALL"
      ? filters.projectId
      : projectParam && UUID_RE.test(projectParam)
        ? projectParam
        : null;

  const detail = useScopeAlert(selectedProjectId, selectedId);
  const history = useScopeAlertHistory(
    selectedProjectId,
    selectedId,
    view === "history",
  );
  const review = useReviewScopeAlert();

  const { refetch: refetchList } = list;
  const stream = useScopeCreepStream(
    list.data,
    hasAccess && Boolean(list.data),
    refetchList,
  );
  const isLive = stream.status === "connected" && !stream.isResyncing;

  // Debounced server-side search.
  useEffect(() => {
    const handle = window.setTimeout(() => {
      setFilters((prev) =>
        prev.search === searchInput
          ? prev
          : { ...prev, search: searchInput, page: 1 },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [searchInput]);

  const setSelected = useCallback(
    (id: string | null, projectId?: string) => {
      const params = new URLSearchParams(searchParams.toString());
      if (id) {
        params.set("change", id);
        if (projectId) params.set("project", projectId);
      } else {
        params.delete("change");
        params.delete("project");
      }
      const query = params.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    },
    [pathname, router, searchParams],
  );

  const closeDrawer = useCallback(() => {
    setReviewOpen(false);
    setView("details");
    setSelected(null);
  }, [setSelected]);

  const updateFilters = useCallback(
    (patch: Partial<ScopeAlertFilters>) => {
      if (
        "projectId" in patch &&
        patch.projectId !== filters.projectId &&
        selectedId
      ) {
        closeDrawer();
      }
      setFilters((prev) => ({ ...prev, ...patch }));
    },
    [closeDrawer, filters.projectId, selectedId],
  );

  const clearTableFilters = useCallback(() => {
    setSearchInput("");
    setFilters((prev) => ({
      ...prev,
      search: "",
      severity: "ALL",
      reviewStatus: "ALL",
      stage2Status: "ALL",
      page: 1,
    }));
  }, []);

  const openAlert = useCallback(
    (item: ScopeAlertListItem) => {
      setView("details");
      setReviewError(null);
      setSelected(item.id, item.project_id);
    },
    [setSelected],
  );

  const confirmReview = useCallback(() => {
    if (!selectedId || !selectedProjectId || review.isPending) return;

    setReviewError(null);

    review.mutate(
      {
        projectId: selectedProjectId,
        riskId: selectedId,
        decision: reviewDecision,
      },
      {
        onSuccess: () => {
          setReviewOpen(false);
          void detail.refetch();
          void refetchList();
        },
        onError: (error) => {
          setReviewError(describeReviewError(error));
        },
      },
    );
  }, [selectedId, selectedProjectId, review, detail, refetchList, reviewDecision]);

  const refreshAll = useCallback(() => {
    void refetchList();
    if (selectedId) void detail.refetch();
  }, [detail, refetchList, selectedId]);

  const panelState: ScopePanelState = useMemo(() => {
    if (list.data) return { kind: "ready", data: list.data };
    if (list.isError) {
      const info = describeScopeError(list.error);
      return {
        kind: "error",
        statusLabel: info.statusLabel,
        code: info.code,
        isRetrying: list.isFetching,
      };
    }
    return { kind: "loading" };
  }, [list.data, list.error, list.isError, list.isFetching]);

  if (!hasAccess) {
    return (
      <div className="flex w-full flex-col gap-[20px] px-[20px] py-[24px] lg:px-[24px]">
        <ScopePageHeader />
        <NoAccess />
      </div>
    );
  }

  const isInitialLoading = panelState.kind === "loading";
  const data = list.data;
  const detailError = detail.isError
    ? describeScopeError(detail.error).code
    : null;
  const historyError = history.isError
    ? describeScopeError(history.error).code
    : null;

  return (
    <div
      data-testid="scope-creep-page"
      className="flex w-full min-w-0 flex-col gap-[24px] px-[20px] pb-[24px] pt-[17px] lg:px-[24px]"
    >
      <ScopePageHeader />

      <ScopeFilterBar
        filters={filters}
        projects={data?.facets.projects ?? []}
        sprints={data?.facets.sprints ?? []}
        onChange={updateFilters}
        onRefresh={refreshAll}
        isLoading={isInitialLoading}
        isRefreshing={list.isFetching && !isInitialLoading}
        disabled={isInitialLoading}
      />

      {panelState.kind === "ready" ? (
        <ScopeKpiCards summary={panelState.data.summary} isLive={isLive} />
      ) : panelState.kind === "error" ? (
        <ScopeKpiCardsError />
      ) : (
        <ScopeKpiCardsSkeleton />
      )}

      <ScopeAlertsPanel
        state={panelState}
        filters={filters}
        searchInput={searchInput}
        onSearchInput={setSearchInput}
        onClearFilters={clearTableFilters}
        onPageChange={(page) => updateFilters({ page })}
        onInspect={openAlert}
        onRetry={() => void refetchList()}
        selectedId={selectedId}
        isFetching={list.isFetching && !isInitialLoading}
      />

      <ScopeAlertDrawer
        open={selectedId !== null}
        view={view}
        onViewChange={setView}
        onClose={closeDrawer}
        detail={detail.data}
        isLoading={detail.isPending}
        error={detailError}
        onRetry={() => void detail.refetch()}
        history={history.data}
        historyLoading={history.isPending}
        historyError={historyError}
        onRetryHistory={() => void history.refetch()}
        onRequestReview={(decision) => {
          setReviewDecision(decision);
          setReviewError(null);
          setReviewOpen(true);
        }}
        reviewError={reviewOpen ? null : reviewError}
      />

      <ScopeReviewModal
        decision={reviewDecision}
        alert={
          reviewOpen && detail.data && detail.data.review_status !== "REVIEWED"
            ? detail.data
            : null
        }
        isSubmitting={review.isPending}
        errorMessage={reviewError}
        onCancel={() => {
          setReviewOpen(false);
          setReviewError(null);
        }}
        onConfirm={confirmReview}
      />
    </div>
  );
}

export default function ScopeCreepPage() {
  return (
    <Suspense fallback={null}>
      <ScopeCreepContent />
    </Suspense>
  );
}
