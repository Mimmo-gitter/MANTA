# M.A.N.T.A.

M.A.N.T.A. is an engineering intelligence platform for connecting software delivery data, monitoring delivery health, and supporting evidence-based engineering decisions.

## Architecture

The system has a Next.js 15 web portal (`web/`) and a FastAPI service (`backend/`). The API uses PostgreSQL 16 with `pgvector` as its persistent store; application connections pass through PgBouncer, while migrations connect directly. Valkey provides Streams and transient coordination. Keycloak provides OIDC authentication. Background services process webhook events, relay the transactional outbox to Streams, recover staged events, and send notifications. Optional local LLM inference uses Ollama. Docker Compose also defines Mailpit and Jaeger for local development.

```text
Browser ── OIDC ── Keycloak
   │                 │
   └── Next.js ── FastAPI ── PgBouncer ── PostgreSQL/pgvector
                              ├── Valkey Streams ── workers/consumers
                              ├── integrations (webhooks and APIs)
                              └── optional local/cloud AI providers
```

**Technology:** Python 3.11+ / FastAPI / SQLAlchemy async / Alembic; PostgreSQL 16 / pgvector; PgBouncer; Valkey; Next.js 15 / React 19 / TypeScript; Keycloak; Docker Compose.

## Local development

Prerequisites: Windows PowerShell, Docker Desktop with Linux containers enabled, and Node.js/npm. Python 3.11+ is needed only for backend tools run outside containers.

Before starting:

1. Install and open Docker Desktop. Wait until it displays **“Engine running”** and confirm Linux containers are enabled.
2. Verify Docker Engine access, Node.js, and npm from PowerShell:

   ```powershell
   docker info
   node --version
   npm --version
   ```

   `docker info` should complete successfully and show the Docker Engine details. Docker Desktop must remain running for the whole local development session.

From the repository root, run:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev-up.ps1
```

The script creates `backend/.env` from the development example if needed, installs web dependencies with `npm ci` if `web/node_modules` is absent, starts the Compose services, waits for the API and Keycloak health endpoints (up to three minutes), then runs the Next.js development server in the current terminal. It does not alter application source or use a demo credential. Press Ctrl+C to stop the web server; stop the containers from the repository root with `docker compose --env-file backend/.env -f backend/docker-compose.yml down`. The API is at `http://localhost:8000` (OpenAPI at `/docs`), Keycloak at `http://localhost:8080`, Mailpit at `http://localhost:8025`, and the web portal at `http://localhost:3000`. The generated environment uses development defaults; review `backend/.env.example`, `backend/docker-compose.yml`, and [the deployment setup guide](docs/devops-production-setup-guide.md). Do not commit `backend/.env`.

## Defense quickstart

1. Run the one-command setup above and leave its terminal open. Wait for Next.js to report that it is ready, then open `http://localhost:3000`.
2. Sign in through the local Keycloak realm when redirected. The checked-in realm export contains development users, but there is no repository-identified defense account or documented recommended credential. Confirm the account, tenant, project, and permissions with the project team before presenting.
3. Use the portal navigation to follow the walkthrough. Go directly to a listed local route if it is not visible in navigation. Use a project with populated data; empty or unavailable states are valid when integrations have not been seeded.

### Workspace

| Module and route | Demonstration steps | Prerequisites |
|---|---|---|
| Overview (`/`) | Present the workspace summary and active project telemetry on the landing page. Point out the live dashboard updates if signals are arriving. Read-only. | Signed-in tenant user; accessible projects and ingested signals for populated telemetry. |
| Projects (`/projects`) | Search or filter the directory, open an accessible project, and review its repository and health details. Creating or archiving a project changes data; keep this walkthrough read-only. | Signed-in tenant user and project records. Project creation/archive requires `MANAGE_WEBHOOK_INTEGRATIONS` (tenant-admin access in the UI). |
| Delivery Analytics (`/delivery-analytics`) | Select an accessible project and time window; walk through the metric cards, trends, and deployment signal state shown for that selection. Read-only. | `VIEW_PROJECT_DORA` and project delivery/deployment data. |
| Risks & Alerts (`/risks-alerts`) | Review the risk summary and active list, apply an available filter, open a risk’s details, and describe its status. Acknowledging a risk is a mutation; skip it for a read-only defense. | Risk records and project access under `VIEW_PROJECT_DORA`; acknowledgement also uses that permission with project membership. |

### Engineering

| Module and route | Demonstration steps | Prerequisites |
|---|---|---|
| Sprint & WIP Monitoring (`/sprint-wip`) | Choose an available project and sprint; explain the burndown, WIP by developer, congestion, and sprint-health panels that have data. Read-only. | `VIEW_SPRINT_BURNDOWN_WIP`, project access, and imported sprint/issue history from an integration. |
| Scope Creep (`/scope-creep`) | Filter visible scope alerts and open an alert to review its details. Confirming or dismissing an alert changes its status; do not do so during a read-only walkthrough. | `RECEIVE_SCOPE_CREEP_ALERT`, project access, and scope-alert records. Alert history may be unavailable because the frontend does not call a history endpoint. |
| ADR Knowledge Base (`/adr-knowledge-base`) | Browse the ADR catalog, inspect available search/filter results, and open a record preview. Read-only. | `SEARCH_ADR` and tenant ADR records; populated results require indexed ADR content. |
| Semantic Search (`/semantic-search`) | Enter a query, adjust available ADR filters, and inspect a result and its similarity/details. The implemented search is over ADRs; it does not demonstrate code or issue-tracker search. Read-only. | `SEARCH_ADR`, approved/indexed ADRs, and a working vector search index. |
| Refactoring & Verification (`/refactoring-verification`) | Inspect repository SCIP index freshness, symbols, and the call-graph view; review any existing refactoring proposals. Re-indexing, launching analysis, or triggering verification starts work or changes state, so avoid those actions in the read-only walkthrough. | `VIEW_TECH_DEBT_AND_SCIP_GRAPH`, a project repository with SCIP index data; `TRIGGER_REFACTOR_ANALYSIS` for analysis/re-index actions. Verification availability can depend on the deployed backend endpoint. |
| Verification Evidence (`/verification`) | Filter the verification run list by project or verdict, refresh it, then open a run and inspect its stage evidence. Read-only. | `VIEW_VERIFICATION_EVIDENCE` and persisted verification runs. Navigation also permits `SOLUTION_ARCHITECT`, `QA_ENGINEER`, `DEVELOPER`, or `TENANT_ADMIN`; the API still requires the permission. |

### Administration

| Module and route | Demonstration steps | Prerequisites |
|---|---|---|
| Workspace Settings (`/workspace-settings`) | Review current tenant settings, including AI processing mode and retention options. Saving changes modifies tenant configuration; do not save during a read-only defense. | `TENANT_ADMIN` and `MANAGE_TENANT_USERS_AND_ROLES`; an initialized tenant settings record. |
| Integrations (`/integrations`) | Show provider connection statuses and existing Jira project mappings. Keep the walkthrough read-only; connecting, disconnecting, or changing mappings mutates configuration. | `TENANT_ADMIN` and `MANAGE_WEBHOOK_INTEGRATIONS`; configured integration records. Provider credentials are not supplied by this repository. |
| Dead Letters (`/dead-letters`) | Filter available failed events and inspect an event’s attempts and error details. Redriving requeues an event; do not redrive during a read-only defense. | `DEAD_LETTER_VIEW` for inspection and dead-letter records. Redrive additionally requires `DEAD_LETTER_REDRIVE`; navigation visibility also checks `MANAGE_WEBHOOK_INTEGRATIONS` and role `TENANT_ADMIN` or `DEVOPS_ENGINEER`. |
| Audit Log (`/audit-log`) | Filter tenant audit events by the available actor, operation, outcome, and date fields; inspect details or export the displayed results. Read-only. | `VIEW_AUDIT_LOG` is required to load audit data; `TENANT_ADMIN` also allows navigation visibility. Audit events must exist. |
| Access & Roles (`/access-roles`) | Review the tenant member list and role assignments. Inviting a member changes access state; keep the defense walkthrough read-only. | `TENANT_ADMIN` and `MANAGE_TENANT_USERS_AND_ROLES`; tenant member records. |
| Privacy & Erasure (`/privacy-erasure`) | Open the page to show its current “Coming soon” placeholder. No erasure workflow is implemented here to demonstrate. | Navigation requires `TENANT_ADMIN` and `MANAGE_TENANT_USERS_AND_ROLES`; functionality beyond the placeholder is unverified/not implemented. |
| ADR Governance (`/adr-governance`) | Review the decision status summary and queue, open an ADR to inspect its details or diff, and explain the review process. Approving, rejecting, or publishing changes decision state; do not act unless assigned and authorized. | `SEARCH_ADR` plus role `SOLUTION_ARCHITECT` or `TENANT_ADMIN` for navigation; approval requires `APPROVE_ADR_TENANT_PRIVATE`, and global publishing requires `PUBLISH_GLOBAL_ADR`. ADR records must exist. |

The section labels and routes follow the frontend navigation. Visible navigation and data depend on tenant content and permissions. Confirm the demo account, tenant, project, integrations, and data with the project team before presenting; the repository does not provide a ready-made defense account or dataset. Prefer the read-only steps above and use mutations only when explicitly authorized.

## Production URLs

The following production endpoints are available for the M.A.N.T.A. platform:

| Service | URL | Description |
|---|---|---|
| **Frontend** | [https://manta.mantasolutions.me/](https://manta.mantasolutions.me/) | M.A.N.T.A. Engineering Intelligence Platform |
| **Keycloak** | [https://auth.manta.mantasolutions.me/](https://auth.manta.mantasolutions.me/) | Authentication and identity management |
| **Backend API** | [https://api.manta.mantasolutions.me/](https://api.manta.mantasolutions.me/) | Backend API endpoints |

**API Documentation (Swagger UI):** [https://api.manta.mantasolutions.me/docs](https://api.manta.mantasolutions.me/docs)

All three production services have been verified as accessible. The Backend API root endpoint requires authentication, so it may return a `401 Unauthorized` response when accessed without credentials.
## Architecture decision records

- [ADR-010: RLS and PgBouncer](docs/adr/010-rls-pgbouncer.md)
- [ADR-011: Outbox and Streams](docs/adr/011-outbox-streams.md)
- [ADR-012: Four-tier verification and mutation](docs/adr/012-four-tier-verification-mutation.md)
- [ADR-013: Dual-mode AI](docs/adr/013-dual-mode-ai.md)

Existing records ADR-001 through ADR-009 retain their numbering and decision history; broken relative references in several were repaired. The new records complement the existing [transactional outbox ADR](docs/adr/001-transactional-outbox.md), [PgBouncer pooling ADR](docs/adr/002-pgbouncer-rls-pooling.md), and other historical decisions.

## Project documentation

- [Documentation index](docs/)
- [API and Keycloak setup](docs/api/keycloak-setup.md)
- [PgBouncer and tenant isolation](docs/pgbouncer.md)
- [Transactional outbox pattern](docs/transactional-outbox-pattern.md)
- [CI/CD and deployment](docs/ci-cd.md)
- [Production setup guide](docs/devops-production-setup-guide.md)
- [Defense demo runbook](docs/defense-demo-runbook.md)
- [Roles and permissions](docs/roles-permissions.md)

The six PDFs supplied for TASK-423-2 were not extractable in this environment. Claims in this README and its ADR links are based on repository source/configuration and documentation, not those PDFs.
