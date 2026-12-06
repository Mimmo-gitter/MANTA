import { apiRequest } from "@/lib/api-client";
import {
  toAcknowledgeRequestBody,
  type AcknowledgeInput,
  type AcknowledgeRiskResponse,
} from "@/lib/risk-acknowledge";

/**
 * The acting user is derived by the backend from the token: no user id is sent.
 * The body carries only the sign-off details (remediation note, escalation silence choice).
 */
export async function acknowledgeRisk(
  projectId: string,
  riskId: string,
  input: AcknowledgeInput,
): Promise<AcknowledgeRiskResponse> {
  return apiRequest<AcknowledgeRiskResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/risks/${encodeURIComponent(riskId)}/acknowledge`,
    { method: "POST", body: JSON.stringify(toAcknowledgeRequestBody(input)) },
  );
}
