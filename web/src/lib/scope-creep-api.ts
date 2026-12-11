import { apiRequest, isApiHttpError } from "@/lib/api-client";
import type {
  ScopeAlertDetail,
  ScopeAlertFilters,
  ScopeAlertHistoryResponse,
  ScopeAlertListResponse,
  ScopeReviewResponse,
} from "@/types/scope-creep";

export const SCOPE_ALERTS_PAGE_SIZE = 10;
export const SCOPE_SEARCH_MAX_LENGTH = 120;

export const DEFAULT_SCOPE_FILTERS: ScopeAlertFilters = {
  projectId: "ALL",
  sprint: "active",
  period: "7d",
  severity: "ALL",
  reviewStatus: "ALL",
  stage2Status: "ALL",
  search: "",
  page: 1,
};

/** Query string for GET /api/v1/scope-creep/alerts (stable order, trimmed search). */
export function buildScopeAlertsQuery(
  filters: ScopeAlertFilters,
  pageSize: number = SCOPE_ALERTS_PAGE_SIZE,
): string {
  const params = new URLSearchParams();
  if (filters.projectId !== "ALL") params.set("project_id", filters.projectId);
  params.set("sprint", filters.sprint || "active");
  params.set("period", filters.period);
  if (filters.severity !== "ALL") params.set("severity", filters.severity);
  if (filters.reviewStatus !== "ALL") {
    params.set("review_status", filters.reviewStatus);
  }
  if (filters.stage2Status !== "ALL") {
    params.set("stage2_status", filters.stage2Status);
  }
  const search = filters.search.trim().slice(0, SCOPE_SEARCH_MAX_LENGTH);
  if (search) params.set("q", search);
  params.set("page", String(Math.max(1, Math.floor(filters.page) || 1)));
  params.set("page_size", String(pageSize));
  return params.toString();
}

export function fetchScopeAlerts(
  filters: ScopeAlertFilters,
): Promise<ScopeAlertListResponse> {
  return apiRequest<ScopeAlertListResponse>(
    `/api/v1/scope-creep/alerts?${buildScopeAlertsQuery(filters)}`,
  );
}

export function fetchScopeAlert(changeId: string): Promise<ScopeAlertDetail> {
  return apiRequest<ScopeAlertDetail>(
    `/api/v1/scope-creep/alerts/${encodeURIComponent(changeId)}`,
  );
}

export function fetchScopeAlertHistory(
  changeId: string,
): Promise<ScopeAlertHistoryResponse> {
  return apiRequest<ScopeAlertHistoryResponse>(
    `/api/v1/scope-creep/alerts/${encodeURIComponent(changeId)}/history`,
  );
}

export function reviewScopeAlert(
  changeId: string,
): Promise<ScopeReviewResponse> {
  return apiRequest<ScopeReviewResponse>(
    `/api/v1/scope-creep/alerts/${encodeURIComponent(changeId)}/review`,
    { method: "POST" },
  );
}

export interface ScopeErrorPresentation {
  /** e.g. "HTTP 503", or null when the request never reached the server. */
  statusLabel: string | null;
  /** One-line technical line for the error code box. */
  code: string;
  forbidden: boolean;
}

/** Turn any fetch error into the design's "ERR_...: detail (request_id: ...)" line. */
export function describeScopeError(error: unknown): ScopeErrorPresentation {
  if (isApiHttpError(error)) {
    const detail = error.detail ?? error.message;
    const kind =
      error.status >= 500
        ? `ERR_UPSTREAM_${error.status}`
        : `ERR_HTTP_${error.status}`;
    const requestId = error.requestId
      ? ` (request_id: ${error.requestId})`
      : "";
    return {
      statusLabel: `HTTP ${error.status}`,
      code: `${kind}: ${detail}${requestId}`,
      forbidden: error.status === 403,
    };
  }
  const message =
    error instanceof Error && error.message
      ? error.message
      : "The request could not be completed.";
  return {
    statusLabel: null,
    code: `ERR_NETWORK: ${message}`,
    forbidden: false,
  };
}

export function describeReviewError(error: unknown): string {
  if (isApiHttpError(error)) {
    if (error.status === 403) {
      return "You don't have permission to review alerts for this project.";
    }
    if (error.status === 404) {
      return "This alert no longer exists.";
    }
    return error.detail ?? `Review failed (HTTP ${error.status}).`;
  }
  return error instanceof Error && error.message
    ? error.message
    : "Review failed. Please try again.";
}
