import { getUserManager } from "@/lib/auth";
import { getApiBaseUrl } from "@/lib/runtime-config";

export function buildApiUrl(endpoint: string): string {
  const normalizedEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  return `${getApiBaseUrl()}${normalizedEndpoint}`;
}

interface FastApiValidationItem {
  msg?: string;
}

interface ApiErrorPayload {
  detail?: string | FastApiValidationItem[] | Record<string, unknown>;
}

export class ApiHttpError extends Error {
  readonly status: number;
  readonly detail?: string;
  readonly requestId?: string;
  readonly payload?: unknown;

  constructor(
    status: number,
    message: string,
    detail?: string,
    requestId?: string,
    payload?: unknown,
  ) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.detail = detail;
    this.requestId = requestId;
    this.payload = payload;
  }
}

export function isApiHttpError(error: unknown): error is ApiHttpError {
  return error instanceof ApiHttpError;
}

function extractErrorDetail(payload: ApiErrorPayload): string | undefined {
  if (typeof payload.detail === "string" && payload.detail.trim()) {
    return payload.detail;
  }
  if (Array.isArray(payload.detail)) {
    const messages = payload.detail
      .map((item) => item?.msg)
      .filter((msg): msg is string => typeof msg === "string" && msg.length > 0);
    if (messages.length > 0) {
      return messages.join("; ");
    }
  }
  if (
    typeof payload.detail === "object" &&
    payload.detail !== null &&
    !Array.isArray(payload.detail)
  ) {
    const structuredMsg = payload.detail.message;
    if (typeof structuredMsg === "string" && structuredMsg.trim()) {
      return structuredMsg;
    }
  }
  return undefined;
}

async function parseApiResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    let detail: string | undefined;
    let rawPayload: unknown;

    try {
      const error = (await response.json()) as ApiErrorPayload;
      rawPayload = error;
      detail = extractErrorDetail(error);
      if (detail) {
        message = detail;
      }
    } catch {
      // Keep the default status error message when response body is not JSON.
    }

    throw new ApiHttpError(
      response.status,
      message,
      detail,
      response.headers.get("x-request-id") ??
        response.headers.get("x-correlation-id") ??
        undefined,
      rawPayload,
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

export async function apiRequest<T>(
  endpoint: string,
  options: RequestInit = {},
): Promise<T> {
  const manager = getUserManager();
  let user = await manager.getUser();

  if (!user || user.expired) {
    user = await manager.signinSilent();
  }

  if (!user?.access_token || user.expired) {
    throw new Error("Your session has expired. Please log in again.");
  }

  const response = await fetch(buildApiUrl(endpoint), {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...options.headers,
      Authorization: `Bearer ${user.access_token}`,
    },
  });

  return parseApiResponse<T>(response);
}

/**
 * Execute an unauthenticated JSON request against the backend API (for public flows
 * such as accepting workspace invitations before a portal session exists).
 */
export async function publicApiRequest<T>(
  endpoint: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await fetch(buildApiUrl(endpoint), {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  return parseApiResponse<T>(response);
}
