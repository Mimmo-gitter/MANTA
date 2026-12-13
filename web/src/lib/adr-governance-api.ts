
import { apiRequest } from "@/lib/api-client";
import type {
  ADRApproveRequest,
  ADRDecisionResponse,
  ADRDiffResponse,
  ADRListResponse,
  ADRRejectRequest,
  ADRStatus,
} from "@/types/adr-governance";

export interface ADRListParams {
  status?: ADRStatus;
  project_id?: string;
  repository_id?: string;
  limit?: number;
  offset?: number;
}

/**
 * Fetch ADR governance queue with optional filters and pagination.
 */
export async function listADRs(
  params: ADRListParams = {},
): Promise<ADRListResponse> {
  const query = new URLSearchParams();

  if (params.status) query.set("status", params.status);
  if (params.project_id) query.set("project_id", params.project_id);
  if (params.repository_id) query.set("repository_id", params.repository_id);

  query.set("limit", String(params.limit ?? 50));
  query.set("offset", String(params.offset ?? 0));

  return apiRequest<ADRListResponse>(
    `/api/v1/adrs?${query.toString()}`,
  );
}

/**
 * Fetch raw vs sanitized ADR content and sanitization logs.
 */
export async function getADRDiff(
  adrId: string,
): Promise<ADRDiffResponse> {
  return apiRequest<ADRDiffResponse>(
    `/api/v1/adrs/${encodeURIComponent(adrId)}/diff`,
  );
}

/**
 * Approve a sanitized ADR for tenant-private indexing.
 */
export async function approveADR(
  adrId: string,
  data: ADRApproveRequest,
): Promise<ADRDecisionResponse> {
  return apiRequest<ADRDecisionResponse>(
    `/api/v1/adrs/${encodeURIComponent(adrId)}/approve`,
    {
      method: "POST",
      body: JSON.stringify(data),
    },
  );
}

/**
 * Reject and quarantine an ADR.
 */
export async function rejectADR(
  adrId: string,
  data: ADRRejectRequest,
): Promise<ADRDecisionResponse> {
  return apiRequest<ADRDecisionResponse>(
    `/api/v1/adrs/${encodeURIComponent(adrId)}/reject`,
    {
      method: "POST",
      body: JSON.stringify(data),
    },
  );
}



/**
 * Publish an approved, sanitization-verified ADR globally.
 */
export async function publishGlobalADR(
  adrId: string,
): Promise<ADRDecisionResponse> {
  return apiRequest<ADRDecisionResponse>(
    `/api/v1/adrs/${encodeURIComponent(adrId)}/publish-global`,
    {
      method: "POST",
    },
  );
}
