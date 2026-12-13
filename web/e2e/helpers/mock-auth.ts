import type { Page, Route } from "@playwright/test";
import type {
  HealthProbeConfig,
  ProductionFailureSession,
  ProjectItem,
  RepositoryItem,
} from "../../src/types/project";
import type { TenantSettingsResponse } from "../../src/types/tenant-settings";
import type {
  ADRSearchResponse,
  ADRSearchResultItem,
} from "../../src/types/adr-search";
import type {
  ScipCallerLookupResponse,
  ScipGraphResponse,
} from "../../src/types/scip-graph";
import type {
  ScipIndexStatusListResponse,
  ScipRepositoryStatusItem,
  TriggerScipIndexRequest,
  TriggerScipIndexResponse,
} from "../../src/types/scip-index";
import type {
  GithubSlackMappingItem,
  SlackChannelItem,
  SlackUserItem,
} from "../../src/types/slack-mappings";
import type {
  AuditLogEntry,
  AuditLogListResponse,
  AuditOutcome,
} from "../../src/types/audit-log";
import type {
  VerificationRunDetailResponse,
  VerificationRunListResponse,
} from "../../src/types/verification";
import type {
  RefactoringAnalysisResponse,
  RefactoringSuggestionItem,
  RefactoringSuggestionListResponse,
  ScipParityConflictDetail,
  TriggerVerificationResponse,
} from "../../src/types/refactoring-proposals";
import type {
  DiscordChannelItem,
  DiscordMemberItem,
  GithubDiscordMappingItem,
} from "../../src/types/discord-mappings";

export interface MockMemberRow {
  id: string;
  email: string;
  role: string;
}

export interface MockIntegrationRow {
  id: string;
  provider: "github" | "jira" | "slack" | string;
  external_account_id: string;
  webhook_url?: string | null;
  webhook_secret_masked?: string | null;
  is_active: boolean;
  created_at: string;
}

export interface MockWorkspaceOption {
  tenant_id: string;
  tenant_name: string;
  tenant_slug: string;
  role: string;
  is_current: boolean;
}

export interface MockSessionOptions {
  sub?: string;
  name?: string;
  preferredUsername?: string;
  email?: string;
  tenantId?: string;
  tenantName?: string;
  roles?: string[];
  projects?: Array<Partial<ProjectItem>>;
  integrations?: MockIntegrationRow[];
  workspaces?: MockWorkspaceOption[];
}

export const OIDC_STORAGE_KEY =
  "oidc.user:http://localhost:8080/realms/manta:manta-portal";

export function makeMockRepository(
  overrides: Partial<RepositoryItem> = {},
): RepositoryItem {
  return {
    id: "22222222-2222-2222-2222-222222222201",
    tenant_id: "11111111-1111-1111-1111-111111111111",
    project_id: "11111111-1111-1111-1111-111111111101",
    integration_id: "int-gh-1",
    external_repo_id: 1001,
    full_name: "acme/core-api",
    default_branch: "main",
    is_private: true,
    created_at: "2026-11-10T10:00:00Z",
    ...overrides,
  };
}

export function makeMockProject(
  overrides: Partial<ProjectItem> = {},
): ProjectItem {
  return {
    id: "11111111-1111-1111-1111-111111111101",
    tenant_id: "11111111-1111-1111-1111-111111111111",
    name: "Core Platform API",
    slug: "core-platform-api",
    tier_sla_hours: 24,
    authoritative_cd_signal: "github_deployments_api",
    authoritative_deployment_signal: "github_deployments_api",
    lead_time_first_commit_strategy: "earliest_commit",
    wip_limit_per_dev: 3,
    pr_stale_threshold_hours: 48,
    is_active: true,
    created_by: null,
    created_at: "2026-11-10T10:00:00Z",
    updated_at: "2026-11-10T10:00:00Z",
    repositories: [],
    ...overrides,
  };
}

function toBase64Url(input: object | string): string {
  const raw = typeof input === "string" ? input : JSON.stringify(input);
  return Buffer.from(raw, "utf-8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function buildUnsignedJwt(claims: Record<string, unknown>): string {
  const header = toBase64Url({ alg: "RS256", typ: "JWT" });
  const payload = toBase64Url(claims);
  return `${header}.${payload}.mock-signature`;
}

export async function fulfillCorsJson(
  route: Route,
  status: number,
  body?: unknown,
): Promise<void> {
  const req = route.request();
  const origin = req.headers()["origin"] || "http://localhost:3000";
  const corsHeaders = {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers": "Authorization,Content-Type",
  };

  if (req.method() === "OPTIONS" || status === 204) {
    await route.fulfill({
      status: 204,
      headers: corsHeaders,
    });
    return;
  }

  await route.fulfill({
    status,
    contentType: "application/json",
    headers: corsHeaders,
    body: JSON.stringify(body ?? {}),
  });
}

/**
 * Seeds a valid `oidc-client-ts` session into `localStorage` and intercepts
 * `/api/v1/auth/me` plus default `GET /api/v1/projects` and `GET /api/v1/integrations`
 * so E2E tests run against the real auth/RBAC/API client path with zero demo fallbacks.
 */
export async function mockAuthenticatedSession(
  page: Page,
  options: MockSessionOptions = {},
): Promise<void> {
  const sub = options.sub ?? "11111111-aaaa-4444-8888-000000000001";
  const name = options.name ?? "Pavlo Zhuk";
  const email = options.email ?? "p.zhuk@company.com";
  const preferredUsername =
    options.preferredUsername ?? email.split("@")[0] ?? "user";
  const tenantId = options.tenantId ?? "11111111-1111-1111-1111-111111111111";
  const tenantName = options.tenantName ?? "Alpha Workspace";
  const roles = options.roles ?? ["TENANT_ADMIN"];
  const defaultProjects = (options.projects ?? []).map((p) => makeMockProject(p));
  const defaultIntegrations = options.integrations ?? [];
  const defaultSlug =
    tenantName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "workspace";
  const workspaceList: MockWorkspaceOption[] = options.workspaces ?? [
    {
      tenant_id: tenantId,
      tenant_name: tenantName,
      tenant_slug: defaultSlug,
      role: roles[0] ?? "TENANT_ADMIN",
      is_current: true,
    },
  ];
  let activeTenantId =
    workspaceList.find((w) => w.is_current)?.tenant_id ?? tenantId;
  let activeTenantName =
    workspaceList.find((w) => w.tenant_id === activeTenantId)?.tenant_name ??
    tenantName;

  const profile = {
    sub,
    name,
    preferred_username: preferredUsername,
    email,
    tenant_id: tenantId,
    tenant_name: tenantName,
  };

  const now = Math.floor(Date.now() / 1000);
  const idToken = buildUnsignedJwt({
    iss: "http://localhost:8080/realms/manta",
    aud: "manta-portal",
    iat: now,
    exp: now + 3600,
    ...profile,
  });

  await page.addInitScript(
    ({ key, token, userProfile }) => {
      const expiresAt = Math.floor(Date.now() / 1000) + 3600;
      const oidcUser = {
        id_token: token,
        session_state: "e2e-session-state",
        access_token: "e2e-access-token",
        refresh_token: "e2e-refresh-token",
        token_type: "Bearer",
        scope: "openid profile email",
        profile: userProfile,
        expires_at: expiresAt,
      };
      window.localStorage.setItem(key, JSON.stringify(oidcUser));
      window.sessionStorage.removeItem("manta_session_expired");
    },
    { key: OIDC_STORAGE_KEY, token: idToken, userProfile: profile },
  );

  await page.route("**/api/v1/auth/me", async (route) => {
    await fulfillCorsJson(route, 200, {
      ...profile,
      tenant_id: activeTenantId,
      tenant_name: activeTenantName,
      roles,
    });
  });

  await page.route(
    (url) => url.pathname === "/api/v1/auth/workspaces",
    async (route) => {
      if (
        route.request().method() === "GET" ||
        route.request().method() === "OPTIONS"
      ) {
        await fulfillCorsJson(
          route,
          200,
          workspaceList.map((ws) => ({
            ...ws,
            is_current: ws.tenant_id === activeTenantId,
          })),
        );
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => url.pathname === "/api/v1/auth/switch-workspace",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (method === "POST") {
        const body = (route.request().postDataJSON() ?? {}) as {
          tenant_id?: string;
        };
        const target = workspaceList.find(
          (ws) => ws.tenant_id === body.tenant_id,
        );
        if (!target) {
          await fulfillCorsJson(route, 404, {
            detail: "Workspace not found or access revoked.",
          });
          return;
        }
        activeTenantId = target.tenant_id;
        activeTenantName = target.tenant_name;
        await fulfillCorsJson(route, 200, {
          ...target,
          is_current: true,
        });
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => url.pathname === "/api/v1/projects",
    async (route) => {
      if (route.request().method() === "GET" || route.request().method() === "OPTIONS") {
        await fulfillCorsJson(route, 200, defaultProjects);
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => url.pathname === "/api/v1/integrations",
    async (route) => {
      if (route.request().method() === "GET" || route.request().method() === "OPTIONS") {
        await fulfillCorsJson(route, 200, defaultIntegrations);
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => url.pathname === "/api/v1/dead-letters",
    async (route) => {
      if (route.request().method() === "GET" || route.request().method() === "OPTIONS") {
        await fulfillCorsJson(route, 200, {
          items: [],
          unresolved_count: 0,
          total: 0,
          limit: 50,
          offset: 0,
        });
        return;
      }
      await route.fallback();
    },
  );

  const isAdminSession = roles.some(
    (r) => r.trim().toUpperCase() === "TENANT_ADMIN",
  );
  await page.route(
    (url) => url.pathname === "/api/v1/tenants/settings",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!isAdminSession) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: insufficient permissions",
        });
        return;
      }
      if (method === "GET") {
        await fulfillCorsJson(
          route,
          200,
          makeMockTenantSettings({
            tenant_id: activeTenantId,
            slug: defaultSlug,
            name: activeTenantName,
          }),
        );
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => url.pathname === "/api/v1/search/adrs",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (method === "GET") {
        const emptyResponse: ADRSearchResponse = {
          query: new URL(route.request().url()).searchParams.get("q") ?? "",
          items: [],
          total: 0,
          rebuilding: false,
          reindex_status: "idle",
          reindexed_count: 0,
          reindex_total_count: 0,
          ai_processing_mode: "local_only",
          active_embedding_dimensions: 384,
          active_embedding_model: "bge-small-en-v1.5",
          available_patterns: [],
        };
        await fulfillCorsJson(route, 200, emptyResponse);
        return;
      }
      await route.fallback();
    },
  );

  const canViewScip = roles.some((r) =>
    ["DEVELOPER", "SOLUTION_ARCHITECT", "TENANT_ADMIN"].includes(
      r.trim().toUpperCase(),
    ),
  );
  await page.route(
    (url) => url.pathname === "/api/v1/refactoring/scip-indexes",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!canViewScip) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing VIEW_TECH_DEBT_AND_SCIP_GRAPH",
        });
        return;
      }
      if (method === "GET") {
        const emptyList: ScipIndexStatusListResponse = {
          repositories: [],
          total: 0,
        };
        await fulfillCorsJson(route, 200, emptyList);
        return;
      }
      await route.fallback();
    },
  );
}

/**
 * Stateful in-memory FastAPI members & invitations mock for E2E suites.
 */
export async function mockMembersEndpoints(
  page: Page,
  initialMembers: MockMemberRow[],
  options?: {
    onInvite?: (
      payload: { email: string; role: string },
    ) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
  },
): Promise<{
  members: MockMemberRow[];
  invitations: Array<{ email: string; role: string }>;
  roleUpdates: Array<{ userId: string; role: string }>;
}> {
  const members = initialMembers.map((m) => ({ ...m }));
  const invitations: Array<{ email: string; role: string }> = [];
  const roleUpdates: Array<{ userId: string; role: string }> = [];

  await page.route(
    (url) => url.pathname === "/api/v1/members",
    async (route) => {
      if (route.request().method() === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      await fulfillCorsJson(route, 200, members);
    },
  );

  await page.route(
    (url) => /^\/api\/v1\/members\/[^/]+\/role$/.test(url.pathname),
    async (route) => {
      if (route.request().method() === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/members\/([^/]+)\/role$/,
      );
      const userId = match ? decodeURIComponent(match[1]) : "";
      const body = route.request().postDataJSON() as { role: string };
      const target = members.find((m) => m.id === userId);
      if (!target) {
        await fulfillCorsJson(route, 404, { detail: "Member not found" });
        return;
      }

      const adminCount = members.filter((m) => m.role === "TENANT_ADMIN").length;
      if (
        target.role === "TENANT_ADMIN" &&
        body.role !== "TENANT_ADMIN" &&
        adminCount <= 1
      ) {
        await fulfillCorsJson(route, 409, {
          detail: "Не можна понизити останнього адміністратора",
        });
        return;
      }

      target.role = body.role;
      roleUpdates.push({ userId, role: body.role });
      await fulfillCorsJson(route, 200, { user_id: userId, role: body.role });
    },
  );

  await page.route(
    (url) => url.pathname === "/api/v1/invitations",
    async (route) => {
      if (route.request().method() === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (route.request().method() === "GET") {
        await fulfillCorsJson(route, 200, []);
        return;
      }
      const payload = route.request().postDataJSON() as {
        email: string;
        role: string;
      };
      if (options?.onInvite) {
        const res = await options.onInvite(payload);
        if (res.status >= 200 && res.status < 300) {
          invitations.push(payload);
        }
        await fulfillCorsJson(route, res.status, res.body);
        return;
      }
      invitations.push(payload);
      await fulfillCorsJson(route, 201, { status: "sent" });
    },
  );

  return { members, invitations, roleUpdates };
}

export interface StatefulProjectsApiOptions {
  currentRoles?: string[];
  healthConfigByProject?: Record<string, Partial<HealthProbeConfig>>;
  healthSignalsByProject?: Record<string, ProductionFailureSession[]>;
}

/**
 * Stateful in-memory projects, repository linking, deployment-signal, and health-sources API mock
 * for Playwright E2E suites. Supports persistence across reloads and RBAC enforcement (403).
 */
export async function setupStatefulProjectsApi(
  page: Page,
  initialProjects: ProjectItem[] = [],
  options?: StatefulProjectsApiOptions,
): Promise<ProjectItem[]> {
  const projects: ProjectItem[] = initialProjects.map((p) => ({
    ...p,
    repositories: [...(p.repositories || [])],
  }));

  const healthConfigs = new Map<string, HealthProbeConfig>();
  const getOrInitHealthConfig = (project: ProjectItem): HealthProbeConfig => {
    const existing = healthConfigs.get(project.id);
    if (existing) return existing;
    const override = options?.healthConfigByProject?.[project.id] ?? {};
    const created: HealthProbeConfig = {
      project_id: project.id,
      tenant_id: project.tenant_id,
      health_probe_enabled: project.health_probe_enabled ?? true,
      health_probe_source: project.health_probe_source ?? "generic",
      health_probe_url: project.health_probe_url ?? null,
      health_probe_interval_seconds: project.health_probe_interval_seconds ?? 60,
      health_status: project.health_status ?? "HEALTHY",
      webhook_url: `http://localhost:8000/api/v1/webhooks/projects/${project.id}/health`,
      project_health_signals_url: `http://localhost:8000/api/v1/projects/${project.id}/health-signals`,
      webhook_secret_masked: "whsec_manta_••••8c41",
      webhook_secret: null,
      updated_at: project.updated_at,
      ...override,
    };
    healthConfigs.set(project.id, created);
    return created;
  };
  let secretSeq = 1;

  const isRoleAdmin = (options?.currentRoles ?? ["TENANT_ADMIN"]).includes(
    "TENANT_ADMIN",
  );

  await page.route(
    (url) => url.pathname === "/api/v1/projects",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (method === "GET") {
        await fulfillCorsJson(route, 200, projects);
        return;
      }
      if (method === "POST") {
        if (!isRoleAdmin) {
          await fulfillCorsJson(route, 403, {
            detail: "Forbidden: insufficient permissions",
          });
          return;
        }
        const body = (route.request().postDataJSON() ?? {}) as {
          name: string;
          slug?: string;
          tier_sla_hours?: number;
          wip_limit_per_dev?: number;
          pr_stale_threshold_hours?: number;
          authoritative_deployment_signal?: string;
          authoritative_cd_signal?: string;
        };
        const slug =
          body.slug ||
          body.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "");
        if (projects.some((p) => p.slug === slug)) {
          await fulfillCorsJson(route, 409, {
            detail: `Project with slug '${slug}' already exists in this tenant.`,
          });
          return;
        }
        const created = makeMockProject({
          id: `11111111-1111-1111-1111-00000000000${projects.length + 1}`,
          name: body.name,
          slug,
          tier_sla_hours: body.tier_sla_hours ?? 24,
          wip_limit_per_dev: body.wip_limit_per_dev ?? 3,
          pr_stale_threshold_hours: body.pr_stale_threshold_hours ?? 48,
          authoritative_deployment_signal:
            body.authoritative_deployment_signal ??
            body.authoritative_cd_signal ??
            "github_deployments_api",
          authoritative_cd_signal:
            body.authoritative_cd_signal ??
            body.authoritative_deployment_signal ??
            "github_deployments_api",
          repositories: [],
        });
        projects.push(created);
        await fulfillCorsJson(route, 201, created);
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => /^\/api\/v1\/projects\/[^/]+$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/projects\/([^/]+)$/,
      );
      const key = match?.[1] ?? "";
      const project = projects.find((p) => p.id === key || p.slug === key);
      if (!project) {
        await fulfillCorsJson(route, 404, { detail: "Project not found" });
        return;
      }
      if (method === "GET") {
        await fulfillCorsJson(route, 200, project);
        return;
      }
      if (method === "PATCH") {
        if (!isRoleAdmin) {
          await fulfillCorsJson(route, 403, {
            detail: "Forbidden: insufficient permissions",
          });
          return;
        }
        const body = (route.request().postDataJSON() ?? {}) as Partial<ProjectItem>;
        if (body.name !== undefined) project.name = body.name;
        if (body.slug !== undefined) project.slug = body.slug;
        if (body.tier_sla_hours !== undefined) project.tier_sla_hours = body.tier_sla_hours;
        if (body.wip_limit_per_dev !== undefined) project.wip_limit_per_dev = body.wip_limit_per_dev;
        if (body.pr_stale_threshold_hours !== undefined)
          project.pr_stale_threshold_hours = body.pr_stale_threshold_hours;
        if (body.lead_time_first_commit_strategy !== undefined)
          project.lead_time_first_commit_strategy = body.lead_time_first_commit_strategy;
        if (body.authoritative_deployment_signal !== undefined) {
          project.authoritative_deployment_signal = body.authoritative_deployment_signal;
          project.authoritative_cd_signal =
            body.authoritative_deployment_signal ?? "github_deployments_api";
        }
        if (body.authoritative_cd_signal !== undefined) {
          project.authoritative_deployment_signal = body.authoritative_cd_signal;
          project.authoritative_cd_signal = body.authoritative_cd_signal;
        }
        project.updated_at = new Date().toISOString();
        await fulfillCorsJson(route, 200, project);
        return;
      }
      if (method === "DELETE") {
        if (!isRoleAdmin) {
          await fulfillCorsJson(route, 403, {
            detail: "Forbidden: insufficient permissions",
          });
          return;
        }
        project.is_active = false;
        project.updated_at = new Date().toISOString();
        await fulfillCorsJson(route, 204);
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => /^\/api\/v1\/projects\/[^/]+\/repositories$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/repositories$/,
      );
      const projectId = match?.[1] ?? "";
      const project = projects.find(
        (p) => p.id === projectId || p.slug === projectId,
      );
      if (!project) {
        await fulfillCorsJson(route, 404, { detail: "Project not found" });
        return;
      }
      if (method === "POST") {
        if (!isRoleAdmin) {
          await fulfillCorsJson(route, 403, {
            detail: "Forbidden: insufficient permissions",
          });
          return;
        }
        const body = (route.request().postDataJSON() ?? {}) as {
          repository_url?: string;
          full_name?: string;
          default_branch?: string;
          is_private?: boolean;
          integration_id?: string;
        };
        const fullName =
          body.full_name ||
          (body.repository_url || "")
            .replace(/^https?:\/\/github\.com\//, "")
            .replace(/\.git$/, "");
        if (
          project.repositories.some(
            (r) => r.full_name.toLowerCase() === fullName.toLowerCase(),
          )
        ) {
          await fulfillCorsJson(route, 409, {
            detail: `Repository '${fullName}' is already linked to this project.`,
          });
          return;
        }
        const repo = makeMockRepository({
          id: `22222222-2222-2222-2222-00000000000${project.repositories.length + 1}`,
          project_id: project.id,
          integration_id: body.integration_id ?? "int-gh-1",
          full_name: fullName,
          default_branch: body.default_branch || "main",
          is_private: body.is_private ?? true,
        });
        project.repositories.push(repo);
        await fulfillCorsJson(route, 201, repo);
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) =>
      /^\/api\/v1\/projects\/[^/]+\/repositories\/[^/]+$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/repositories\/([^/]+)$/,
      );
      const projectId = match?.[1] ?? "";
      const repoId = match?.[2] ?? "";
      const project = projects.find(
        (p) => p.id === projectId || p.slug === projectId,
      );
      if (!project) {
        await fulfillCorsJson(route, 404, { detail: "Project not found" });
        return;
      }
      if (method === "DELETE") {
        if (!isRoleAdmin) {
          await fulfillCorsJson(route, 403, {
            detail: "Forbidden: insufficient permissions",
          });
          return;
        }
        project.repositories = project.repositories.filter((r) => r.id !== repoId);
        await fulfillCorsJson(route, 204);
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) =>
      /^\/api\/v1\/projects\/[^/]+\/deployment-signal$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/deployment-signal$/,
      );
      const projectId = match?.[1] ?? "";
      const project = projects.find(
        (p) => p.id === projectId || p.slug === projectId,
      );
      if (!project) {
        await fulfillCorsJson(route, 404, { detail: "Project not found" });
        return;
      }
      if (method === "GET") {
        await fulfillCorsJson(route, 200, {
          project_id: project.id,
          tenant_id: project.tenant_id,
          authoritative_deployment_signal:
            project.authoritative_deployment_signal ?? "github_deployments_api",
          updated_at: project.updated_at,
        });
        return;
      }
      if (method === "PATCH") {
        if (!isRoleAdmin) {
          await fulfillCorsJson(route, 403, {
            detail: "Forbidden: insufficient permissions",
          });
          return;
        }
        const body = (route.request().postDataJSON() ?? {}) as {
          authoritative_deployment_signal: string;
        };
        project.authoritative_deployment_signal =
          body.authoritative_deployment_signal;
        project.authoritative_cd_signal = body.authoritative_deployment_signal;
        project.updated_at = new Date().toISOString();
        await fulfillCorsJson(route, 200, {
          project_id: project.id,
          tenant_id: project.tenant_id,
          authoritative_deployment_signal:
            project.authoritative_deployment_signal,
          updated_at: project.updated_at,
        });
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => /^\/api\/v1\/projects\/[^/]+\/health-config$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/health-config$/,
      );
      const projectId = match?.[1] ?? "";
      const project = projects.find(
        (p) => p.id === projectId || p.slug === projectId,
      );
      if (!project) {
        await fulfillCorsJson(route, 404, { detail: "Project not found" });
        return;
      }
      const cfg = getOrInitHealthConfig(project);
      if (method === "GET") {
        await fulfillCorsJson(route, 200, {
          ...cfg,
          webhook_secret: null,
        });
        return;
      }
      if (method === "PATCH") {
        if (!isRoleAdmin) {
          await fulfillCorsJson(route, 403, {
            detail: "Forbidden: insufficient permissions",
          });
          return;
        }
        const body = (route.request().postDataJSON() ?? {}) as Partial<{
          health_probe_enabled: boolean;
          health_probe_source: string;
          health_probe_url: string | null;
          health_probe_interval_seconds: number;
          health_webhook_secret: string;
        }>;
        if (body.health_probe_enabled !== undefined) {
          cfg.health_probe_enabled = body.health_probe_enabled;
          project.health_probe_enabled = body.health_probe_enabled;
        }
        if (body.health_probe_source !== undefined) {
          cfg.health_probe_source = body.health_probe_source;
          project.health_probe_source = body.health_probe_source;
        }
        if (body.health_probe_url !== undefined) {
          cfg.health_probe_url = body.health_probe_url;
          project.health_probe_url = body.health_probe_url;
        }
        if (body.health_probe_interval_seconds !== undefined) {
          cfg.health_probe_interval_seconds = body.health_probe_interval_seconds;
          project.health_probe_interval_seconds = body.health_probe_interval_seconds;
        }
        let returnedPlaintext: string | null = null;
        if (body.health_webhook_secret) {
          returnedPlaintext = body.health_webhook_secret;
          cfg.webhook_secret_masked = `whsec_••••${returnedPlaintext.slice(-4)}`;
        }
        cfg.updated_at = new Date().toISOString();
        project.updated_at = cfg.updated_at;
        await fulfillCorsJson(route, 200, {
          ...cfg,
          webhook_secret: returnedPlaintext,
        });
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) =>
      /^\/api\/v1\/projects\/[^/]+\/health-config\/rotate-secret$/.test(
        url.pathname,
      ),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/health-config\/rotate-secret$/,
      );
      const projectId = match?.[1] ?? "";
      const project = projects.find(
        (p) => p.id === projectId || p.slug === projectId,
      );
      if (!project) {
        await fulfillCorsJson(route, 404, { detail: "Project not found" });
        return;
      }
      if (method === "POST") {
        if (!isRoleAdmin) {
          await fulfillCorsJson(route, 403, {
            detail: "Forbidden: insufficient permissions",
          });
          return;
        }
        const cfg = getOrInitHealthConfig(project);
        const suffix = String(1000 + secretSeq).slice(-4);
        secretSeq += 1;
        const freshSecret = `whsec_manta_9f41e82b0c7d41a8e592d31b${suffix}`;
        cfg.webhook_secret_masked = `whsec_manta_••••${suffix}`;
        cfg.updated_at = new Date().toISOString();
        await fulfillCorsJson(route, 200, {
          ...cfg,
          webhook_secret: freshSecret,
        });
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => /^\/api\/v1\/projects\/[^/]+\/health-signals$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/projects\/([^/]+)\/health-signals$/,
      );
      const projectId = match?.[1] ?? "";
      const project = projects.find(
        (p) => p.id === projectId || p.slug === projectId,
      );
      if (!project) {
        await fulfillCorsJson(route, 404, { detail: "Project not found" });
        return;
      }
      if (method === "GET") {
        const list = options?.healthSignalsByProject?.[project.id] ?? [];
        await fulfillCorsJson(route, 200, list);
        return;
      }
      await route.fallback();
    },
  );

  return projects;
}

export function makeMockTenantSettings(
  overrides: Partial<TenantSettingsResponse> = {},
): TenantSettingsResponse {
  const mode = overrides.ai_processing_mode ?? "cloud_zdr";
  const isLocal = mode === "local_only";

  return {
    tenant_id: "11111111-1111-1111-1111-111111111111",
    slug: "alpha-workspace",
    name: "Alpha Workspace",
    allowed_domain: "acme.com",
    industry: "FinTech",
    tier: "enterprise",
    status: "active",
    max_projects: 25,
    ai_processing_mode: mode,
    retention_days: 90,
    adr_deny_list: {
      version: 1,
      auto_include_tenant_identity: true,
      terms: [],
      entries: [],
    },
    active_embedding_dimensions: isLocal ? 384 : 1536,
    active_embedding_model: isLocal
      ? "bge-small-en-v1.5"
      : "text-embedding-3-small",
    active_llm_model: isLocal ? "llama3.1:8b" : "gpt-4o-mini",
    reindexing: false,
    reindex_status: "idle",
    reindexed_count: 0,
    reindex_total_count: 0,
    reindex_job_id: null,
    reindex_error: null,
    updated_at: "2026-11-28T10:00:00Z",
    ...overrides,
  };
}

export interface StatefulTenantSettingsApiOptions {
  currentRoles?: string[];
  failLocalOnlyWithWanError?: boolean;
  /**
   * Optional sequence of reindex state snapshots served on subsequent GET
   * requests after a mode switch (e.g., running -> completed).
   */
  reindexProgression?: Array<
    Partial<
      Pick<
        TenantSettingsResponse,
        | "reindexing"
        | "reindex_status"
        | "reindexed_count"
        | "reindex_total_count"
        | "reindex_error"
      >
    >
  >;
}

/**
 * Stateful in-memory GET/PATCH /api/v1/tenants/settings mock matching SCRUM-560
 * semantics (RBAC 403, local_only WAN fail-closed 400, diff-only updates, and
 * live re-index status progression across polling requests).
 */
export async function setupStatefulTenantSettingsApi(
  page: Page,
  initial: Partial<TenantSettingsResponse> = {},
  options: StatefulTenantSettingsApiOptions = {},
): Promise<{
  getState: () => TenantSettingsResponse;
  getPatchPayloads: () => Array<Record<string, unknown>>;
  getGetCount: () => number;
  setReindexState: (
    next: Partial<
      Pick<
        TenantSettingsResponse,
        | "reindexing"
        | "reindex_status"
        | "reindexed_count"
        | "reindex_total_count"
        | "reindex_job_id"
        | "reindex_error"
      >
    >,
  ) => void;
}> {
  let state = makeMockTenantSettings(initial);
  const patchPayloads: Array<Record<string, unknown>> = [];
  let getCount = 0;
  let progressionCursor = -1;
  let jobCounter = 1;

  const isRoleAdmin = (options.currentRoles ?? ["TENANT_ADMIN"]).some(
    (r) => r.trim().toUpperCase() === "TENANT_ADMIN",
  );

  await page.route(
    (url) => url.pathname === "/api/v1/tenants/settings",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }

      if (!isRoleAdmin) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: insufficient permissions",
        });
        return;
      }

      if (method === "GET") {
        getCount += 1;
        if (
          progressionCursor >= 0 &&
          options.reindexProgression &&
          progressionCursor < options.reindexProgression.length
        ) {
          state = {
            ...state,
            ...options.reindexProgression[progressionCursor],
          };
          progressionCursor += 1;
        }
        await fulfillCorsJson(route, 200, state);
        return;
      }

      if (method === "PATCH") {
        const body = (route.request().postDataJSON() ?? {}) as Record<
          string,
          unknown
        >;
        patchPayloads.push(body);

        const allowedKeys = new Set([
          "name",
          "allowed_domain",
          "industry",
          "ai_processing_mode",
          "retention_days",
          "adr_deny_list",
        ]);
        for (const key of Object.keys(body)) {
          if (!allowedKeys.has(key)) {
            await fulfillCorsJson(route, 422, {
              detail: `Extra inputs are not permitted: '${key}'`,
            });
            return;
          }
        }

        if ("adr_deny_list" in body && body.adr_deny_list === null) {
          await fulfillCorsJson(route, 422, {
            detail: "Field 'adr_deny_list' cannot be null",
          });
          return;
        }

        let nextDenyList = state.adr_deny_list;
        if ("adr_deny_list" in body && body.adr_deny_list !== undefined) {
          if (
            typeof body.adr_deny_list !== "object" ||
            Array.isArray(body.adr_deny_list)
          ) {
            await fulfillCorsJson(route, 422, {
              detail: "adr_deny_list must be a configuration object",
            });
            return;
          }
          const rawDeny = body.adr_deny_list as Record<string, unknown>;
          const rawTerms = Array.isArray(rawDeny.terms) ? rawDeny.terms : [];
          const seenTerms = new Set<string>();
          const normalizedTerms: string[] = [];
          for (const rawTerm of rawTerms) {
            const cleaned = String(rawTerm ?? "").trim();
            if (cleaned.length < 2 || cleaned.length > 256) {
              await fulfillCorsJson(route, 422, {
                detail:
                  "Each deny-list term must be between 2 and 256 characters",
              });
              return;
            }
            const key = cleaned.toLowerCase();
            if (!seenTerms.has(key)) {
              seenTerms.add(key);
              normalizedTerms.push(cleaned);
            }
          }

          const rawEntries = Array.isArray(rawDeny.entries)
            ? rawDeny.entries
            : [];
          const normalizedEntries: Array<{
            pattern: string;
            match_mode: "literal" | "regex";
            redaction_class: "EMAIL" | "IP_ADDRESS" | "API_TOKEN" | "COMPANY_NAME";
            case_sensitive: boolean;
          }> = [];
          for (const item of rawEntries) {
            if (!item || typeof item !== "object") continue;
            const entryObj = item as Record<string, unknown>;
            const pattern = String(entryObj.pattern ?? "").trim();
            const match_mode =
              entryObj.match_mode === "regex" ? "regex" : "literal";
            const redaction_class =
              entryObj.redaction_class === "EMAIL" ||
              entryObj.redaction_class === "IP_ADDRESS" ||
              entryObj.redaction_class === "API_TOKEN"
                ? entryObj.redaction_class
                : "COMPANY_NAME";
            const case_sensitive = Boolean(entryObj.case_sensitive);
            if (pattern.length < 2 || pattern.length > 256) {
              await fulfillCorsJson(route, 422, {
                detail:
                  "Deny-list pattern must be between 2 and 256 non-whitespace characters",
              });
              return;
            }
            if (
              match_mode === "regex" &&
              /\([^)]*(?:\+|\*|\{\d+,?\d*\})[^)]*\)(?:\+|\*|\{\d+,?\d*\})/.test(
                pattern,
              )
            ) {
              await fulfillCorsJson(route, 422, {
                detail: "Unsafe nested quantifier detected in deny-list regex pattern",
              });
              return;
            }
            normalizedEntries.push({
              pattern,
              match_mode,
              redaction_class,
              case_sensitive,
            });
          }

          nextDenyList = {
            version: 1,
            auto_include_tenant_identity:
              typeof rawDeny.auto_include_tenant_identity === "boolean"
                ? rawDeny.auto_include_tenant_identity
                : true,
            terms: normalizedTerms,
            entries: normalizedEntries,
          };
        }

        if (
          body.ai_processing_mode === "local_only" &&
          options.failLocalOnlyWithWanError
        ) {
          await fulfillCorsJson(route, 400, {
            detail:
              "Outbound WAN endpoint 'api.openai.com' is strictly forbidden when ai_processing_mode='local_only'.",
          });
          return;
        }

        if (
          body.retention_days !== undefined &&
          (typeof body.retention_days !== "number" ||
            !Number.isInteger(body.retention_days) ||
            body.retention_days < 7 ||
            body.retention_days > 3650)
        ) {
          await fulfillCorsJson(route, 422, {
            detail: "retention_days must be an integer between 7 and 3650",
          });
          return;
        }

        const previousMode = state.ai_processing_mode;
        const nextMode =
          body.ai_processing_mode === "local_only" ||
          body.ai_processing_mode === "cloud_zdr"
            ? body.ai_processing_mode
            : previousMode;
        const modeChanged = nextMode !== previousMode;

        state = {
          ...state,
          name: typeof body.name === "string" ? body.name.trim() : state.name,
          allowed_domain:
            "allowed_domain" in body
              ? typeof body.allowed_domain === "string" &&
                body.allowed_domain.trim()
                ? body.allowed_domain.trim().toLowerCase().replace(/^@+/, "")
                : null
              : state.allowed_domain,
          industry:
            "industry" in body
              ? typeof body.industry === "string" && body.industry.trim()
                ? body.industry.trim()
                : null
              : state.industry,
          retention_days:
            typeof body.retention_days === "number"
              ? body.retention_days
              : state.retention_days,
          adr_deny_list: nextDenyList,
          ai_processing_mode: nextMode,
          active_embedding_dimensions: nextMode === "local_only" ? 384 : 1536,
          active_embedding_model:
            nextMode === "local_only"
              ? "bge-small-en-v1.5"
              : "text-embedding-3-small",
          active_llm_model:
            nextMode === "local_only" ? "llama3.1:8b" : "gpt-4o-mini",
          updated_at: new Date().toISOString(),
        };

        if (modeChanged) {
          state = {
            ...state,
            reindexing: true,
            reindex_status: "queued",
            reindexed_count: 0,
            reindex_total_count: 0,
            reindex_job_id: `reembed-job-${jobCounter++}`,
            reindex_error: null,
          };
          if (options.reindexProgression && options.reindexProgression.length > 0) {
            progressionCursor = 0;
          }
        }

        await fulfillCorsJson(route, 200, state);
        return;
      }

      await route.fallback();
    },
  );

  return {
    getState: () => state,
    getPatchPayloads: () => patchPayloads,
    getGetCount: () => getCount,
    setReindexState: (next) => {
      state = { ...state, ...next };
    },
  };
}

export interface StatefulSlackMappingsOptions {
  connected?: boolean;
  workspaceName?: string;
  initialChannelId?: string | null;
  initialMappings?: GithubSlackMappingItem[];
  channels?: SlackChannelItem[];
  users?: SlackUserItem[];
  channelsScopeWarning?: string | null;
  usersScopeWarning?: string | null;
  failTestAlertMessage?: string | null;
  isAdmin?: boolean;
}

export const DEFAULT_MOCK_SLACK_CHANNELS: SlackChannelItem[] = [
  {
    id: "C07PAY91K2",
    name: "alerts-payments",
    is_private: false,
    is_member: true,
    num_members: 28,
  },
  {
    id: "C07ENG42M9",
    name: "eng-deployments",
    is_private: false,
    is_member: true,
    num_members: 42,
  },
  {
    id: "G01SEC88Z1",
    name: "sec-incidents",
    is_private: true,
    is_member: true,
    num_members: 9,
  },
  {
    id: "C07OPS31A4",
    name: "platform-ops",
    is_private: false,
    is_member: false,
    num_members: 16,
  },
];

export const DEFAULT_MOCK_SLACK_USERS: SlackUserItem[] = [
  {
    id: "U04K892QA",
    username: "olenak",
    real_name: "Olena Kovalenko",
    display_name: "Olena Kovalenko",
    email: "olena.kovalenko@acme.dev",
  },
  {
    id: "U04M318LP",
    username: "dmoroz",
    real_name: "Dmytro Moroz",
    display_name: "Dmytro Moroz",
    email: "dmytro.moroz@acme.dev",
  },
  {
    id: "U04S771BX",
    username: "ishev",
    real_name: "Ihor Shevchenko",
    display_name: "Ihor Shevchenko",
    email: "ihor.shevchenko@acme.dev",
  },
  {
    id: "U04M992KX",
    username: "mlysenko",
    real_name: "Max Lysenko",
    display_name: "Max Lysenko",
    email: "max.lysenko@acme.dev",
  },
  {
    id: "U04P112ZX",
    username: "pzhuk",
    real_name: "Pavlo Zhuk",
    display_name: "Pavlo Zhuk",
    email: "pavlo.zhuk@acme.dev",
  },
];

export async function setupStatefulSlackMappingsApi(
  page: Page,
  projectId: string,
  options: StatefulSlackMappingsOptions = {},
) {
  const connected = options.connected ?? true;
  const isAdmin = options.isAdmin ?? true;
  const workspaceName = options.workspaceName ?? "Acme Consulting";
  let projectChannelId: string | null = options.initialChannelId ?? null;
  let mappings: GithubSlackMappingItem[] = (options.initialMappings ?? []).map(
    (item) => ({ ...item }),
  );
  let channelsList: SlackChannelItem[] = (
    options.channels ?? DEFAULT_MOCK_SLACK_CHANNELS
  ).map((ch) => ({ ...ch }));
  const usersList: SlackUserItem[] = (
    options.users ?? DEFAULT_MOCK_SLACK_USERS
  ).map((user) => ({ ...user }));
  let mappingCounter = mappings.length + 1;
  let slackApiRequestCount = 0;

  // Override /api/v1/integrations so connected vs not-connected states reflect options.connected
  await page.route(
    (url) => url.pathname === "/api/v1/integrations",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (method === "GET") {
        const list: MockIntegrationRow[] = [
          {
            id: "int-gh-1",
            provider: "github",
            external_account_id: "acme-consulting",
            webhook_url: "https://api.manta.local/api/v1/webhooks/github",
            webhook_secret_masked: "****1234",
            is_active: true,
            created_at: "2026-10-01T10:00:00Z",
          },
          ...(connected
            ? [
                {
                  id: "int-slack-1",
                  provider: "slack",
                  external_account_id: workspaceName,
                  webhook_url: "https://api.manta.local/api/v1/webhooks/slack",
                  webhook_secret_masked: "****9999",
                  is_active: true,
                  created_at: "2026-10-02T10:00:00Z",
                },
              ]
            : []),
        ];
        await fulfillCorsJson(route, 200, list);
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => url.pathname.startsWith("/api/v1/slack/"),
    async (route) => {
      const request = route.request();
      const method = request.method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }

      slackApiRequestCount += 1;
      if (!isAdmin) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: requires MANAGE_WEBHOOK_INTEGRATIONS permission",
        });
        return;
      }

      const url = new URL(request.url());
      const path = url.pathname;

      if (path === "/api/v1/slack/channels" && method === "GET") {
        await fulfillCorsJson(route, 200, {
          connected,
          channels: connected && !options.channelsScopeWarning ? channelsList : [],
          scope_warning: options.channelsScopeWarning ?? null,
        });
        return;
      }

      if (path === "/api/v1/slack/users" && method === "GET") {
        await fulfillCorsJson(route, 200, {
          connected,
          users: connected && !options.usersScopeWarning ? usersList : [],
          scope_warning: options.usersScopeWarning ?? null,
        });
        return;
      }

      if (path === `/api/v1/slack/projects/${projectId}/channel`) {
        if (method === "GET") {
          await fulfillCorsJson(route, 200, {
            project_id: projectId,
            slack_channel_id: projectChannelId,
          });
          return;
        }
        if (method === "PUT") {
          const body = (request.postDataJSON() ?? {}) as {
            slack_channel_id?: string | null;
          };
          const nextChannel = body.slack_channel_id
            ? String(body.slack_channel_id).trim().toUpperCase()
            : null;
          projectChannelId = nextChannel;
          await fulfillCorsJson(route, 200, {
            project_id: projectId,
            slack_channel_id: projectChannelId,
          });
          return;
        }
      }

      if (
        path === `/api/v1/slack/projects/${projectId}/test-alert` &&
        method === "POST"
      ) {
        if (!connected) {
          await fulfillCorsJson(route, 400, {
            detail: "Slack workspace integration is not connected.",
          });
          return;
        }
        if (options.failTestAlertMessage) {
          await fulfillCorsJson(route, 502, {
            detail: options.failTestAlertMessage,
          });
          return;
        }
        const body = (request.postDataJSON() ?? {}) as {
          slack_channel_id?: string | null;
        };
        const targetChannel =
          (body.slack_channel_id
            ? String(body.slack_channel_id).trim().toUpperCase()
            : null) || projectChannelId;
        if (!targetChannel) {
          await fulfillCorsJson(route, 400, {
            detail: "No Slack alert channel is configured for this project.",
          });
          return;
        }
        await fulfillCorsJson(route, 200, {
          ok: true,
          project_id: projectId,
          slack_channel_id: targetChannel,
          message_ts: "1733300000.123456",
          latency_ms: 210,
        });
        return;
      }

      if (path === "/api/v1/slack/mappings") {
        if (method === "GET") {
          await fulfillCorsJson(route, 200, mappings);
          return;
        }
        if (method === "POST") {
          const body = (request.postDataJSON() ?? {}) as {
            github_login?: string;
            slack_user_id?: string;
          };
          const gh = String(body.github_login ?? "")
            .trim()
            .replace(/^@+/, "")
            .toLowerCase();
          const sl = String(body.slack_user_id ?? "").trim().toUpperCase();
          if (mappings.some((item) => item.github_login === gh)) {
            await fulfillCorsJson(route, 409, {
              detail: `GitHub user '${gh}' already has a Slack mapping.`,
            });
            return;
          }
          const nowIso = new Date().toISOString();
          const created: GithubSlackMappingItem = {
            id: `00000000-0000-4000-8000-0000000001${String(mappingCounter++).padStart(2, "0")}`,
            github_login: gh,
            slack_user_id: sl,
            created_at: nowIso,
            updated_at: nowIso,
          };
          mappings = [...mappings, created];
          await fulfillCorsJson(route, 201, created);
          return;
        }
      }

      const mappingMatch = path.match(/^\/api\/v1\/slack\/mappings\/([^/]+)$/);
      if (mappingMatch) {
        const mappingId = decodeURIComponent(mappingMatch[1]);
        const idx = mappings.findIndex((item) => item.id === mappingId);
        if (idx === -1) {
          await fulfillCorsJson(route, 404, {
            detail: "GitHub-to-Slack mapping not found.",
          });
          return;
        }
        if (method === "PUT") {
          const body = (request.postDataJSON() ?? {}) as {
            github_login?: string;
            slack_user_id?: string;
          };
          const gh = String(body.github_login ?? "")
            .trim()
            .replace(/^@+/, "")
            .toLowerCase();
          const sl = String(body.slack_user_id ?? "").trim().toUpperCase();
          if (
            mappings.some(
              (item) => item.id !== mappingId && item.github_login === gh,
            )
          ) {
            await fulfillCorsJson(route, 409, {
              detail: `GitHub user '${gh}' already has a Slack mapping.`,
            });
            return;
          }
          const updated: GithubSlackMappingItem = {
            ...mappings[idx],
            github_login: gh,
            slack_user_id: sl,
            updated_at: new Date().toISOString(),
          };
          mappings = mappings.map((item, i) => (i === idx ? updated : item));
          await fulfillCorsJson(route, 200, updated);
          return;
        }
        if (method === "DELETE") {
          mappings = mappings.filter((item) => item.id !== mappingId);
          await fulfillCorsJson(route, 204);
          return;
        }
      }

      await route.fallback();
    },
  );

  return {
    getChannelId: () => projectChannelId,
    getMappings: () => mappings,
    getSlackApiRequestCount: () => slackApiRequestCount,
    setChannels: (next: SlackChannelItem[]) => {
      channelsList = next;
    },
  };
}

export interface StatefulDiscordMappingsOptions {
  connected?: boolean;
  isAdmin?: boolean;
  guildId?: string;
  initialChannelId?: string | null;
  initialMappings?: GithubDiscordMappingItem[];
  channels?: DiscordChannelItem[];
  members?: DiscordMemberItem[];
  channelsPermissionWarning?: string | null;
  membersPermissionWarning?: string | null;
  failTestAlertMessage?: string | null;
}

export const DEFAULT_MOCK_DISCORD_CHANNELS: DiscordChannelItem[] = [
  {
    id: "100000000000000003",
    name: "alerts-payments",
    type: 0,
    parent_id: "100000000000000001",
    position: 1,
  },
  {
    id: "100000000000000004",
    name: "sec-incidents",
    type: 0,
    parent_id: "100000000000000001",
    position: 2,
  },
  {
    id: "100000000000000005",
    name: "release-announces",
    type: 5,
    parent_id: null,
    position: 3,
  },
];

export const DEFAULT_MOCK_DISCORD_MEMBERS: DiscordMemberItem[] = [
  {
    id: "200000000000000001",
    username: "olena.k",
    global_name: "Olena Kovalenko",
    nick: "Olena (BE)",
    display_name: "Olena (BE)",
  },
  {
    id: "200000000000000002",
    username: "dmytro.m",
    global_name: "Dmytro Moroz",
    nick: null,
    display_name: "Dmytro Moroz",
  },
  {
    id: "200000000000000003",
    username: "max.l",
    global_name: "Max Lysenko",
    nick: null,
    display_name: "Max Lysenko",
  },
  {
    id: "200000000000000004",
    username: "pavlo.z",
    global_name: "Pavlo Zhuk",
    nick: null,
    display_name: "Pavlo Zhuk",
  },
];

export async function setupStatefulDiscordMappingsApi(
  page: Page,
  projectId: string,
  options: StatefulDiscordMappingsOptions = {},
) {
  const connected = options.connected ?? true;
  const isAdmin = options.isAdmin ?? true;
  const guildId = options.guildId ?? "123456789012345678";
  let projectChannelId: string | null = options.initialChannelId ?? null;
  let mappings: GithubDiscordMappingItem[] = (options.initialMappings ?? []).map(
    (item) => ({ ...item }),
  );
  let channelsList: DiscordChannelItem[] = (
    options.channels ?? DEFAULT_MOCK_DISCORD_CHANNELS
  ).map((ch) => ({ ...ch }));
  const membersList: DiscordMemberItem[] = (
    options.members ?? DEFAULT_MOCK_DISCORD_MEMBERS
  ).map((m) => ({ ...m }));
  let mappingCounter = mappings.length + 1;
  let discordApiRequestCount = 0;

  await page.route(
    (url) => url.pathname === "/api/v1/integrations",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (method === "GET") {
        const list: MockIntegrationRow[] = [
          {
            id: "int-gh-1",
            provider: "github",
            external_account_id: "acme-consulting",
            webhook_url: "https://api.manta.local/api/v1/webhooks/github",
            webhook_secret_masked: "****1234",
            is_active: true,
            created_at: "2026-10-01T10:00:00Z",
          },
          ...(connected
            ? [
                {
                  id: "int-discord-1",
                  provider: "discord",
                  external_account_id: guildId,
                  webhook_url:
                    "https://api.manta.local/api/v1/webhooks/integrations/int-discord-1",
                  webhook_secret_masked: "****aaaa",
                  is_active: true,
                  created_at: "2026-10-02T10:00:00Z",
                },
              ]
            : []),
        ];
        await fulfillCorsJson(route, 200, list);
        return;
      }
      await route.fallback();
    },
  );

  await page.route(
    (url) => url.pathname.startsWith("/api/v1/discord/"),
    async (route) => {
      const request = route.request();
      const method = request.method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }

      discordApiRequestCount += 1;
      if (!isAdmin) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: requires MANAGE_WEBHOOK_INTEGRATIONS permission",
        });
        return;
      }

      const url = new URL(request.url());
      const path = url.pathname;

      if (path === "/api/v1/discord/channels" && method === "GET") {
        await fulfillCorsJson(route, 200, {
          connected,
          channels:
            connected && !options.channelsPermissionWarning ? channelsList : [],
          permission_warning: options.channelsPermissionWarning ?? null,
        });
        return;
      }

      if (path === "/api/v1/discord/members" && method === "GET") {
        await fulfillCorsJson(route, 200, {
          connected,
          members:
            connected && !options.membersPermissionWarning ? membersList : [],
          permission_warning: options.membersPermissionWarning ?? null,
        });
        return;
      }

      if (path === `/api/v1/discord/projects/${projectId}/channel`) {
        if (method === "GET") {
          await fulfillCorsJson(route, 200, {
            project_id: projectId,
            discord_channel_id: projectChannelId,
          });
          return;
        }
        if (method === "PUT") {
          const body = (request.postDataJSON() ?? {}) as {
            discord_channel_id?: string | null;
          };
          const nextChannel = body.discord_channel_id
            ? String(body.discord_channel_id).trim()
            : null;
          projectChannelId = nextChannel;
          await fulfillCorsJson(route, 200, {
            project_id: projectId,
            discord_channel_id: projectChannelId,
          });
          return;
        }
      }

      if (
        path === `/api/v1/discord/projects/${projectId}/test-alert` &&
        method === "POST"
      ) {
        if (!connected) {
          await fulfillCorsJson(route, 400, {
            detail: "Discord integration is not connected.",
          });
          return;
        }
        if (options.failTestAlertMessage) {
          await fulfillCorsJson(route, 502, {
            detail: options.failTestAlertMessage,
          });
          return;
        }
        const body = (request.postDataJSON() ?? {}) as {
          discord_channel_id?: string | null;
        };
        const targetChannel =
          (body.discord_channel_id
            ? String(body.discord_channel_id).trim()
            : null) || projectChannelId;
        if (!targetChannel) {
          await fulfillCorsJson(route, 400, {
            detail: "No Discord alert channel is configured for this project.",
          });
          return;
        }
        await fulfillCorsJson(route, 200, {
          ok: true,
          project_id: projectId,
          discord_channel_id: targetChannel,
          message_id: "1314555666777888999",
          latency_ms: 185,
        });
        return;
      }

      if (path === "/api/v1/discord/mappings") {
        if (method === "GET") {
          await fulfillCorsJson(route, 200, mappings);
          return;
        }
        if (method === "POST") {
          const body = (request.postDataJSON() ?? {}) as {
            github_login?: string;
            discord_user_id?: string;
          };
          const gh = String(body.github_login ?? "")
            .trim()
            .replace(/^@+/, "")
            .toLowerCase();
          const du = String(body.discord_user_id ?? "").trim();
          if (mappings.some((item) => item.github_login === gh)) {
            await fulfillCorsJson(route, 409, {
              detail: `GitHub user '${gh}' already has a Discord mapping.`,
            });
            return;
          }
          const nowIso = new Date().toISOString();
          const created: GithubDiscordMappingItem = {
            id: `00000000-0000-4000-8000-0000000002${String(mappingCounter++).padStart(2, "0")}`,
            github_login: gh,
            discord_user_id: du,
            created_at: nowIso,
            updated_at: nowIso,
          };
          mappings = [...mappings, created];
          await fulfillCorsJson(route, 201, created);
          return;
        }
      }

      const mappingMatch = path.match(/^\/api\/v1\/discord\/mappings\/([^/]+)$/);
      if (mappingMatch) {
        const mappingId = decodeURIComponent(mappingMatch[1]);
        const idx = mappings.findIndex((item) => item.id === mappingId);
        if (idx === -1) {
          await fulfillCorsJson(route, 404, {
            detail: "GitHub-to-Discord mapping not found.",
          });
          return;
        }
        if (method === "PUT") {
          const body = (request.postDataJSON() ?? {}) as {
            github_login?: string;
            discord_user_id?: string;
          };
          const gh = String(body.github_login ?? "")
            .trim()
            .replace(/^@+/, "")
            .toLowerCase();
          const du = String(body.discord_user_id ?? "").trim();
          if (
            mappings.some(
              (item) => item.id !== mappingId && item.github_login === gh,
            )
          ) {
            await fulfillCorsJson(route, 409, {
              detail: `GitHub user '${gh}' already has a Discord mapping.`,
            });
            return;
          }
          const updated: GithubDiscordMappingItem = {
            ...mappings[idx],
            github_login: gh,
            discord_user_id: du,
            updated_at: new Date().toISOString(),
          };
          mappings = mappings.map((item, i) => (i === idx ? updated : item));
          await fulfillCorsJson(route, 200, updated);
          return;
        }
        if (method === "DELETE") {
          mappings = mappings.filter((item) => item.id !== mappingId);
          await fulfillCorsJson(route, 204);
          return;
        }
      }

      await route.fallback();
    },
  );

  return {
    getChannelId: () => projectChannelId,
    getMappings: () => mappings,
    getDiscordApiRequestCount: () => discordApiRequestCount,
    setChannels: (next: DiscordChannelItem[]) => {
      channelsList = next;
    },
  };
}

export interface StatefulAdrSearchOptions {
  tenantId?: string;
  items: ADRSearchResultItem[];
  aiProcessingMode?: string;
  activeEmbeddingDimensions?: number;
  activeEmbeddingModel?: string;
  reindexProgression?: Array<{
    rebuilding: boolean;
    reindex_status: string;
    reindexed_count: number;
    reindex_total_count: number;
  }>;
  failWith503?: boolean;
}

export async function setupStatefulAdrSearchApi(
  page: Page,
  options: StatefulAdrSearchOptions,
) {
  let fail503 = Boolean(options.failWith503);
  let pollIndex = 0;
  const progression = options.reindexProgression ?? [];
  const recordedRequests: Array<{
    q: string;
    pattern: string;
    visibility: string;
    projectId: string;
    minSimilarity: number;
  }> = [];

  await page.route(
    (url) => url.pathname === "/api/v1/search/adrs",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (method !== "GET") {
        await route.fallback();
        return;
      }

      const url = new URL(route.request().url());
      const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim();
      const pattern = (url.searchParams.get("architecture_pattern") ?? "").trim();
      const visibility = (url.searchParams.get("visibility") ?? "").trim().toUpperCase();
      const projectId = (url.searchParams.get("project_id") ?? "").trim();
      const minSimilarity = Number(url.searchParams.get("min_similarity") ?? "0") || 0;
      const limit = Number(url.searchParams.get("limit") ?? "10") || 10;

      recordedRequests.push({
        q,
        pattern,
        visibility,
        projectId,
        minSimilarity,
      });

      if (fail503 && q.length > 0) {
        await fulfillCorsJson(route, 503, {
          detail: `AI embedding service unavailable for mode '${options.aiProcessingMode ?? "local_only"}': Connection refused`,
        });
        return;
      }

      const availablePatterns = Array.from(
        new Set(
          options.items
            .filter(
              (item) =>
                item.status === "approved" &&
                item.sanitization_verified &&
                (!options.tenantId || item.tenant_id === options.tenantId),
            )
            .map((item) => item.architecture_pattern)
            .filter((p): p is string => Boolean(p)),
        ),
      ).sort();

      const filtered = options.items
        .filter((item) => {
          if (options.tenantId && item.tenant_id !== options.tenantId) {
            return false;
          }
          if (item.status !== "approved" || !item.sanitization_verified) {
            return false;
          }
          if (pattern && item.architecture_pattern !== pattern) {
            return false;
          }
          if (visibility && item.visibility.toUpperCase() !== visibility) {
            return false;
          }
          if (projectId && item.project_id !== projectId) {
            return false;
          }
          if (q.length > 0) {
            const sim = item.similarity ?? 0;
            const hay = `${item.title} ${item.decision_summary ?? ""} ${item.architecture_pattern ?? ""}`.toLowerCase();
            const qTokens = q.toLowerCase().split(/\s+/).filter(Boolean);
            const hasTokenOverlap = qTokens.some((token) => hay.includes(token));
            const effectiveSimilarity = hasTokenOverlap ? sim : Math.min(sim, 0.18);
            return effectiveSimilarity >= minSimilarity;
          }
          return true;
        })
        .map((item) => {
          if (q.length === 0) {
            return { ...item, similarity: null };
          }
          const hay = `${item.title} ${item.decision_summary ?? ""} ${item.architecture_pattern ?? ""}`.toLowerCase();
          const qTokens = q.toLowerCase().split(/\s+/).filter(Boolean);
          const hasTokenOverlap = qTokens.some((token) => hay.includes(token));
          const computedSim = hasTokenOverlap
            ? (item.similarity ?? 0.85)
            : Math.min(item.similarity ?? 0.18, 0.18);
          return { ...item, similarity: computedSim };
        })
        .sort((a, b) => {
          if (q.length > 0) {
            return (b.similarity ?? 0) - (a.similarity ?? 0);
          }
          return (
            new Date(b.approved_at ?? b.created_at).getTime() -
            new Date(a.approved_at ?? a.created_at).getTime()
          );
        })
        .slice(0, limit);

      const rebuildStage =
        progression.length > 0
          ? progression[Math.min(pollIndex++, progression.length - 1)]
          : {
              rebuilding: false,
              reindex_status: "idle",
              reindexed_count: 0,
              reindex_total_count: 0,
            };

      const payload: ADRSearchResponse = {
        query: q,
        items: filtered,
        total: filtered.length,
        rebuilding: rebuildStage.rebuilding,
        reindex_status: rebuildStage.reindex_status,
        reindexed_count: rebuildStage.reindexed_count,
        reindex_total_count: rebuildStage.reindex_total_count,
        ai_processing_mode: options.aiProcessingMode ?? "local_only",
        active_embedding_dimensions: options.activeEmbeddingDimensions ?? 384,
        active_embedding_model: options.activeEmbeddingModel ?? "bge-small-en-v1.5",
        available_patterns: availablePatterns,
      };

      await fulfillCorsJson(route, 200, payload);
    },
  );

  return {
    getRequests: () => recordedRequests,
    setFail503: (next: boolean) => {
      fail503 = next;
    },
  };
}

export interface StatefulScipIndexOptions {
  repositories: ScipRepositoryStatusItem[];
  canView?: boolean;
  canTrigger?: boolean;
  completeAfterPolls?: number;
  graphsByRepo?: Record<
    string,
    ScipGraphResponse | ((url: URL) => ScipGraphResponse)
  >;
  callersByRepo?: Record<string, Record<string, ScipCallerLookupResponse>>;
}

export async function setupStatefulScipIndexApi(
  page: Page,
  options: StatefulScipIndexOptions,
) {
  const repos = options.repositories.map((item) => ({ ...item }));
  const canView = options.canView ?? true;
  const canTrigger = options.canTrigger ?? true;
  const completeAfterPolls = options.completeAfterPolls ?? 1;
  let jobCounter = 1;
  const triggeredPayloads: Array<{
    repositoryId: string;
    payload: TriggerScipIndexRequest;
  }> = [];
  const graphRequests: Array<{
    projectId: string;
    repositoryId: string | null;
    rootSymbol: string | null;
    depth: string | null;
  }> = [];
  const callerRequests: Array<{
    repositoryId: string;
    symbol: string;
    depth: string | null;
  }> = [];
  const pendingCompletions = new Map<
    string,
    { commitSha: string; remainingPolls: number }
  >();

  await page.route(
    (url) => url.pathname === "/api/v1/refactoring/scip-indexes",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!canView) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission VIEW_TECH_DEBT_AND_SCIP_GRAPH",
        });
        return;
      }
      if (method !== "GET") {
        await route.fallback();
        return;
      }

      for (const [repoId, pending] of pendingCompletions.entries()) {
        if (pending.remainingPolls <= 0) {
          const target = repos.find((r) => r.repository_id === repoId);
          if (target) {
            target.commit_sha = pending.commitSha;
            target.latest_commit_sha = pending.commitSha;
            target.freshness = "FRESH";
            target.symbols_count = Math.max(target.symbols_count, 18240);
            target.indexer_version = target.indexer_version ?? "scip-ts 0.3.14";
            target.indexed_at = new Date().toISOString();
            target.graph_loaded_in_ram = true;
            target.scip_protobuf_storage_uri = `s3://manta-scip/tenants/alpha/${pending.commitSha.slice(0, 7)}.scip`;
          }
          pendingCompletions.delete(repoId);
        } else {
          pending.remainingPolls -= 1;
        }
      }

      const url = new URL(route.request().url());
      const projectId = (url.searchParams.get("project_id") ?? "").trim();
      const filtered = projectId
        ? repos.filter((r) => r.project_id === projectId)
        : repos;

      const payload: ScipIndexStatusListResponse = {
        repositories: filtered,
        total: filtered.length,
      };
      await fulfillCorsJson(route, 200, payload);
    },
  );

  await page.route(
    (url) => /^\/api\/v1\/refactoring\/repositories\/[^/]+\/scip-index$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!canTrigger) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission TRIGGER_REFACTOR_ANALYSIS",
        });
        return;
      }
      if (method !== "POST") {
        await route.fallback();
        return;
      }

      const match = new URL(route.request().url()).pathname.match(
        /^\/api\/v1\/refactoring\/repositories\/([^/]+)\/scip-index$/,
      );
      const repoId = match ? decodeURIComponent(match[1]) : "";
      const target = repos.find((r) => r.repository_id === repoId);
      if (!target) {
        await fulfillCorsJson(route, 404, {
          detail: `Repository ${repoId} not found`,
        });
        return;
      }

      const body = (route.request().postDataJSON() ?? {}) as TriggerScipIndexRequest;
      const priority = body.priority === "high" ? "high" : "default";
      const resolvedSha =
        body.commit_sha?.trim() ||
        target.latest_commit_sha ||
        "0000000000000000000000000000000000000000";

      triggeredPayloads.push({ repositoryId: repoId, payload: body });
      pendingCompletions.set(repoId, {
        commitSha: resolvedSha,
        remainingPolls: completeAfterPolls,
      });

      const response: TriggerScipIndexResponse = {
        job_id: `scip-94a2c81${jobCounter++}`,
        repository_id: repoId,
        commit_sha: resolvedSha,
        priority,
        queue: priority === "high" ? "arq:queue:high" : "arq:queue:default",
        status: "queued",
      };
      await fulfillCorsJson(route, 202, response);
    },
  );

  await page.route(
    (url) =>
      /^\/api\/v1\/refactoring\/projects\/[^/]+\/scip-graph$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!canView) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission VIEW_TECH_DEBT_AND_SCIP_GRAPH",
        });
        return;
      }
      if (method !== "GET") {
        await route.fallback();
        return;
      }

      const url = new URL(route.request().url());
      const match = url.pathname.match(
        /^\/api\/v1\/refactoring\/projects\/([^/]+)\/scip-graph$/,
      );
      const projectId = match ? decodeURIComponent(match[1]) : "";
      const repoId = url.searchParams.get("repository_id");
      const rootSymbol = url.searchParams.get("root_symbol");
      const depth = url.searchParams.get("depth");
      graphRequests.push({ projectId, repositoryId: repoId, rootSymbol, depth });

      const targetRepo =
        repos.find((r) => (repoId ? r.repository_id === repoId : r.project_id === projectId)) ??
        null;

      if (!targetRepo) {
        await fulfillCorsJson(route, 404, { detail: "Repository not found" });
        return;
      }

      const handlerOrGraph = options.graphsByRepo?.[targetRepo.repository_id];
      const payload: ScipGraphResponse = handlerOrGraph
        ? typeof handlerOrGraph === "function"
          ? handlerOrGraph(url)
          : handlerOrGraph
        : {
            project_id: projectId,
            repository_id: targetRepo.repository_id,
            commit_sha: targetRepo.commit_sha,
            freshness: targetRepo.freshness,
            symbols_count: targetRepo.symbols_count,
            nodes: [],
            edges: [],
            lookup_ms: 0.4,
          };

      await fulfillCorsJson(route, 200, payload);
    },
  );

  await page.route(
    (url) =>
      /^\/api\/v1\/refactoring\/repositories\/[^/]+\/scip-index\/callers$/.test(
        url.pathname,
      ),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!canView) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission VIEW_TECH_DEBT_AND_SCIP_GRAPH",
        });
        return;
      }
      if (method !== "GET") {
        await route.fallback();
        return;
      }

      const url = new URL(route.request().url());
      const match = url.pathname.match(
        /^\/api\/v1\/refactoring\/repositories\/([^/]+)\/scip-index\/callers$/,
      );
      const repositoryId = match ? decodeURIComponent(match[1]) : "";
      const symbol = url.searchParams.get("symbol") ?? "";
      const depth = url.searchParams.get("depth");
      callerRequests.push({ repositoryId, symbol, depth });

      const repoItem = repos.find((r) => r.repository_id === repositoryId);
      const repoLookupMap = options.callersByRepo?.[repositoryId] ?? {};
      const matched = repoLookupMap[symbol];

      if (matched) {
        await fulfillCorsJson(route, 200, matched);
        return;
      }

      const fallbackResponse: ScipCallerLookupResponse = {
        repository_id: repositoryId,
        commit_sha: repoItem?.commit_sha ?? "0000000",
        target_symbol: symbol,
        node: null,
        callers: [],
        callees: [],
        lookup_ms: 0.35,
      };
      await fulfillCorsJson(route, 200, fallbackResponse);
    },
  );

  return {
    getTriggeredPayloads: () => triggeredPayloads,
    getGraphRequests: () => graphRequests,
    getCallerRequests: () => callerRequests,
  };
}

export interface MockAuditLogApiOptions {
  canView?: boolean;
  entries?: AuditLogEntry[];
}

export interface RecordedAuditLogRequest {
  actor: string | null;
  operation: string | null;
  outcome: string | null;
  from_date: string | null;
  to_date: string | null;
  limit: number;
  offset: number;
}

export async function setupStatefulAuditLogApi(
  page: Page,
  options: MockAuditLogApiOptions = {},
) {
  const canView = options.canView ?? true;
  const entries = [...(options.entries ?? [])];
  const requests: RecordedAuditLogRequest[] = [];

  await page.route(
    (url) => url.pathname === "/api/v1/audit-log",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!canView) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission VIEW_AUDIT_LOG",
        });
        return;
      }
      if (method !== "GET") {
        await route.fallback();
        return;
      }

      const url = new URL(route.request().url());
      const actor = url.searchParams.get("actor");
      const operation = url.searchParams.get("operation");
      const outcome = url.searchParams.get("outcome") as AuditOutcome | null;
      const fromDate = url.searchParams.get("from_date");
      const toDate = url.searchParams.get("to_date");
      const limit = Math.min(
        200,
        Math.max(1, Number(url.searchParams.get("limit") ?? 50)),
      );
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0));

      requests.push({
        actor,
        operation,
        outcome,
        from_date: fromDate,
        to_date: toDate,
        limit,
        offset,
      });

      const filtered = entries.filter((entry) => {
        if (actor && actor.trim()) {
          const needle = actor.trim().toLowerCase();
          const haystack = [
            entry.actor,
            entry.actor_email ?? "",
            entry.actor_name ?? "",
            entry.actor_id ?? "",
          ]
            .join(" ")
            .toLowerCase();
          if (!haystack.includes(needle)) return false;
        }
        if (operation && operation.trim()) {
          const opNeedle = operation.trim().toLowerCase();
          if (!entry.operation.toLowerCase().includes(opNeedle)) return false;
        }
        if (outcome === "ALLOWED" || outcome === "DENIED") {
          if (entry.outcome !== outcome) return false;
        }
        if (fromDate) {
          if (Date.parse(entry.occurred_at) < Date.parse(fromDate)) return false;
        }
        if (toDate) {
          if (Date.parse(entry.occurred_at) > Date.parse(toDate)) return false;
        }
        return true;
      });

      const payload: AuditLogListResponse = {
        items: filtered.slice(offset, offset + limit),
        total: filtered.length,
        limit,
        offset,
      };
      await fulfillCorsJson(route, 200, payload);
    },
  );

  return {
    getRequests: () => requests,
  };
}

export interface MockRefactoringProposalsApiOptions {
  suggestions?: RefactoringSuggestionItem[];
  analysisByProject?: Record<
    string,
    | RefactoringAnalysisResponse
    | ((body: Record<string, unknown>) =>
        | { status: 200; body: RefactoringAnalysisResponse }
        | { status: 409; body: { detail: ScipParityConflictDetail } })
  >;
  verifyHandler?: (
    suggestionId: string,
  ) =>
    | { status: number; body: TriggerVerificationResponse | { detail: string } };
}

export async function setupStatefulRefactoringProposalsApi(
  page: Page,
  options: MockRefactoringProposalsApiOptions = {},
) {
  const suggestions = [...(options.suggestions ?? [])];
  const analyzeRequests: Array<{
    projectId: string;
    body: Record<string, unknown>;
  }> = [];
  const verifyRequests: string[] = [];

  await page.route(
    (url) => url.pathname === "/api/v1/refactoring/suggestions",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (method !== "GET") {
        await route.fallback();
        return;
      }
      const url = new URL(route.request().url());
      const projectId = url.searchParams.get("project_id");
      const repositoryId = url.searchParams.get("repository_id");
      const statusFilter = url.searchParams.get("status");

      const filtered = suggestions.filter((item) => {
        if (projectId && item.project_id !== projectId) return false;
        if (repositoryId && item.repository_id !== repositoryId) return false;
        if (
          statusFilter &&
          item.status.toUpperCase() !== statusFilter.toUpperCase()
        ) {
          return false;
        }
        return true;
      });

      const payload: RefactoringSuggestionListResponse = {
        suggestions: filtered,
        total: filtered.length,
      };
      await fulfillCorsJson(route, 200, payload);
    },
  );

  await page.route(
    (url) =>
      /^\/api\/v1\/refactoring\/projects\/[^/]+\/analyze$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (method !== "POST") {
        await route.fallback();
        return;
      }

      const url = new URL(route.request().url());
      const match = url.pathname.match(
        /^\/api\/v1\/refactoring\/projects\/([^/]+)\/analyze$/,
      );
      const projectId = match ? decodeURIComponent(match[1]) : "";
      let body: Record<string, unknown> = {};
      try {
        body = (route.request().postDataJSON() ?? {}) as Record<
          string,
          unknown
        >;
      } catch {
        body = {};
      }
      analyzeRequests.push({ projectId, body });

      const handler = options.analysisByProject?.[projectId];
      if (!handler) {
        await fulfillCorsJson(route, 404, { detail: "Project not found" });
        return;
      }

      const result =
        typeof handler === "function"
          ? handler(body)
          : { status: 200 as const, body: handler };

      if (result.status === 200) {
        for (const s of result.body.suggestions) {
          if (!suggestions.some((existing) => existing.id === s.id)) {
            suggestions.unshift(s);
          }
        }
      }

      await fulfillCorsJson(route, result.status, result.body);
    },
  );

  await page.route(
    (url) =>
      /^\/api\/v1\/verification\/suggestions\/[^/]+\/verify$/.test(
        url.pathname,
      ),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (method !== "POST") {
        await route.fallback();
        return;
      }
      const url = new URL(route.request().url());
      const match = url.pathname.match(
        /^\/api\/v1\/verification\/suggestions\/([^/]+)\/verify$/,
      );
      const suggestionId = match ? decodeURIComponent(match[1]) : "";
      verifyRequests.push(suggestionId);

      if (options.verifyHandler) {
        const outcome = options.verifyHandler(suggestionId);
        if (outcome.status >= 200 && outcome.status < 300) {
          const target = suggestions.find((s) => s.id === suggestionId);
          const verifyBody = outcome.body as TriggerVerificationResponse;
          if (target && (verifyBody.verdict || verifyBody.status)) {
            target.status = String(verifyBody.verdict ?? verifyBody.status);
          }
        }
        await fulfillCorsJson(route, outcome.status, outcome.body);
        return;
      }

      await fulfillCorsJson(route, 404, { detail: "Not Found" });
    },
  );

  return {
    getAnalyzeRequests: () => analyzeRequests,
    getVerifyRequests: () => verifyRequests,
  };
}

export interface MockVerificationApiOptions {
  canView?: boolean;
  runs?: VerificationRunDetailResponse[];
}

export async function setupStatefulVerificationApi(
  page: Page,
  options: MockVerificationApiOptions = {},
) {
  const canView = options.canView ?? true;
  const runs = [...(options.runs ?? [])];
  const requests: string[] = [];

  await page.route(
    (url) => url.pathname === "/api/v1/verification/runs",
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!canView) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission VIEW_VERIFICATION_EVIDENCE",
        });
        return;
      }
      if (method !== "GET") {
        await route.fallback();
        return;
      }

      const url = new URL(route.request().url());
      requests.push(url.pathname + url.search);

      const projectId = url.searchParams.get("project_id");
      const repositoryId = url.searchParams.get("repository_id");
      const verdict = url.searchParams.get("verdict");
      const limit = Math.min(
        200,
        Math.max(1, Number(url.searchParams.get("limit") ?? 25)),
      );
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0));

      const filtered = runs.filter((r) => {
        if (projectId && r.project_id !== projectId) return false;
        if (repositoryId && r.repository_id !== repositoryId) return false;
        if (verdict && r.verdict !== verdict) return false;
        return true;
      });

      const payload: VerificationRunListResponse = {
        items: filtered.slice(offset, offset + limit),
        total: filtered.length,
      };
      await fulfillCorsJson(route, 200, payload);
    },
  );

  await page.route(
    (url) => /^\/api\/v1\/verification\/runs\/[^/]+$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      if (method === "OPTIONS") {
        await fulfillCorsJson(route, 204);
        return;
      }
      if (!canView) {
        await fulfillCorsJson(route, 403, {
          detail: "Forbidden: missing permission VIEW_VERIFICATION_EVIDENCE",
        });
        return;
      }
      if (method !== "GET") {
        await route.fallback();
        return;
      }

      const url = new URL(route.request().url());
      requests.push(url.pathname);
      const match = url.pathname.match(/^\/api\/v1\/verification\/runs\/([^/]+)$/);
      const runId = match ? decodeURIComponent(match[1]) : "";
      const found = runs.find((r) => r.id === runId);
      if (!found) {
        await fulfillCorsJson(route, 404, {
          detail: `Verification run '${runId}' not found.`,
        });
        return;
      }
      await fulfillCorsJson(route, 200, found);
    },
  );

  return {
    getRequests: () => requests,
  };
}
