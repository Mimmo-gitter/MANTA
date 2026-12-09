# Continuous Integration (CI) Pipeline Guide

## 1. Overview & Architecture

The MANTA Engineering Intelligence Platform enforces a deterministic, path-filtered CI pipeline via GitHub Actions (`.github/workflows/ci.yml`). Push events to `develop` and pull requests execute only the checks relevant to changed paths (avoiding duplicate runs on feature branches), while pushes to `main`, scheduled nightly runs (`03:00 UTC`), and manual `workflow_dispatch` runs execute the full cross-component regression suite.

```
       Pull Request / Push (develop, main) / Nightly / Manual Dispatch
                                     │
                                     ▼
                    Path Filter & Mode (`changes`)
                                     │
         ┌───────────────┬───────────┴───────┬────────────────┐
         ▼               ▼                   ▼                ▼
   Backend Core     Security & DB        PgBouncer        Web Portal
   Lint / Tests     Migrations / RLS    & Webhooks       Lint & Build
   (Ruff, pytest)   (Alembic, Negative)  (Live Pooler)   (Next.js cache)
         │               │                   │                │
         │               │                   │       ┌────────┴────────┐
         │               │                   │       ▼                 ▼
         │               │                   │   Web E2E          Web E2E
         │               │                   │   (Mocked x4)   (Keycloak Live)
         └───────────────┴───────────────────┴───────┴─────────────────┘
                                     │
                                     ▼
                         CI Status Check (`ci-gate`)
                                     │
                      ┌──────────────┴──────────────┐
                      ▼                             ▼
                   [PASS]                        [FAIL]
              Green status check             Red status check
              Merge permitted                Merge BLOCKED by protection
```

---

## 2. Pipeline Stages & Invariants

| Stage | Job Name | Primary Tool | Caching Mechanism | Purpose |
|---|---|---|---|---|
| **Path Detection** | `changes` | `dorny/paths-filter@v3` | N/A | Determines changed component flags and enables full `run_all` mode on `main`, `schedule`, and `workflow_dispatch`. |
| **Backend Lint** | `backend-lint` | `astral-sh/ruff-action@v3` | Built-in action binary cache | Enforces PEP 8 style, import sorting, code cleanliness, and Python 3.12 compatibility (`format --check`, `check`). |
| **Backend Tests** | `backend-test` | `pytest`, `pytest-asyncio`, PostgreSQL 16, Valkey 7 | `astral-sh/setup-uv@v5` (`backend/requirements.txt`) | Executes core backend tests (`tests --ignore=tests/security` and excluding live webhook suites covered by `pgbouncer-integration`) with `REDIS_URL=redis://localhost:6379/0`. |
| **Security Tests** | `security-test` | `pytest`, `pytest-asyncio` | `astral-sh/setup-uv@v5` (`backend/requirements.txt`) | Executes the dedicated tenant boundary security suite (`backend/tests/security`) against migrated PostgreSQL. |
| **Migration Check** | `backend-migrations` | Alembic, PostgreSQL 16 (`pgvector/pgvector:pg16`) | `astral-sh/setup-uv@v5` (`backend/requirements.txt`) | Runs `upgrade head`, `downgrade base`, `upgrade head`, and `alembic check` (drift detection). |
| **Negative RLS Security** | `security-negative-test` | `verify_rls_negative.py --mode all --skip-baseline`, PostgreSQL 16 | `astral-sh/setup-uv@v5` (`backend/requirements.txt`) | Validates RLS tamper detection across all 3 modes in throwaway DBs, skipping redundant baseline migration/test cycles. |
| **PgBouncer Tests** | `pgbouncer-integration` | `docker compose`, `pytest` | `astral-sh/setup-uv@v5` (`backend/requirements.txt`) | Spins up live Postgres & PgBouncer containers for pooler isolation/load and live webhook auth/load/idempotency tests. |
| **Backend Docker Build** | `backend-docker-build` | Docker Buildx (`docker/build-push-action`) | GitHub Actions cache (`type=gha`, `mode=max`) | Validates backend container image compilation using trimmed `.dockerignore` context. |
| **Sandbox Docker Build** | `sandbox-docker-build` | Docker Buildx + `sandbox/scripts/build_and_pin.sh --local` | N/A | Builds `sandbox/Dockerfile` and runs confined smoke tests (`--network none`, `--read-only`, `65534:65534`, `seccomp`, `ruff`/`mypy`/`pytest`/`coverage`/`bandit`/offline CVE DB) on `sandbox/**` changes. |
| **Web Checks** | `web-checks` | Next.js 15, ESLint, Node `--test` (`npm run test:unit`) | npm cache + `web/.next/cache` | Runs ESLint, web unit tests (`npm run test:unit`), builds production Next.js app once, and uploads `web/.next` as an artifact. |
| **Web Docker Build** | `web-docker-build` | Docker Buildx (`docker/build-push-action`, Node 20 Alpine) | GitHub Actions cache (`type=gha`, `mode=max`) | Validates multi-stage standalone Next.js container build from `web/Dockerfile`. |
| **Web E2E (Mocked)** | `web-e2e` | Playwright (`--workers=4`, `FORCE_KEYCLOAK_MOCK=true`) | npm + `~/.cache/ms-playwright` + `web/.next` artifact | Runs mocked/UI Playwright suites in parallel across 4 workers without booting Postgres/Keycloak. |
| **Web E2E (Keycloak)** | `web-e2e-keycloak` | Playwright (`--workers=1`), Keycloak 24 (`manta` realm) | npm + `~/.cache/ms-playwright` + `web/.next` artifact | Triggered on auth/Keycloak changes; boots Keycloak test realm and runs live OIDC journey & session renewal specs serially. |
| **Mobile Quality & Build** | `mobile-ci` (`.github/workflows/mobile-ci.yml`) | Gradle, Ktlint, Android Lint, JUnit | `gradle/actions/setup-gradle@v4` + `--build-cache` | Runs `ktlintCheck`, `lintDevDebug`, `lintStageDebug`, unit tests, and `assembleDebug` in a single Gradle invocation. |
| **Unified Status Gate** | `ci-gate` | Bash status evaluator | N/A | Evaluates all upstream jobs against `changes` outputs; accepts expected `skipped` jobs and blocks on any unexpected skip/failure/cancel. |

---

## 3. Configuring Branch Protection on GitHub (`develop`)

To ensure no code can be merged into `develop` without passing all CI checks, follow these repository configuration steps on GitHub:

### Option A: Via GitHub Web Interface
1. Go to your repository on GitHub: `https://github.com/Mimmo-gitter/MANTA`.
2. Click **Settings** (tab at the top) $\rightarrow$ **Branches** (in the left navigation).
3. Under **Branch protection rules**, click **Add branch protection rule** (or **Add branch ruleset**).
4. Configure the rule for the `develop` branch:
   - **Branch name pattern**: `develop`
   - Check **Require a pull request before merging**
     - *(Optional)* Require approvals (e.g., 1 approval)
   - Check **Require status checks to pass before merging**
   - Check **Require branches to be up to date before merging**
   - In the **Status checks that are required** search box, select:
     - **`CI Status Check`** *(recommended single unified gate because component jobs are path-filtered and may legitimately be `skipped` when unrelated components change)*
5. Click **Create** or **Save changes**.

*(Repeat the same rule for the `main` branch to guarantee production release protection).*

---

### Option B: Via GitHub CLI (`gh`)
If using GitHub CLI with admin privileges:
```bash
gh api \
  --method PUT \
  -H "Accept: application/vnd.github+json" \
  /repos/Mimmo-gitter/MANTA/branches/develop/protection \
  -f required_status_checks.strict=true \
  -F 'required_status_checks[contexts][]=CI Status Check' \
  -f enforce_admins=false \
  -f required_pull_request_reviews.required_approving_review_count=1 \
  -f restrictions=null
```

---

## 4. Local Developer Commands

Developers can run checks locally before pushing:

### Backend
```bash
# Lint and format checks
ruff check .
ruff format --check .

# Auto-fix formatting and imports
ruff format .
ruff check --fix .

# Run test suite
python -m pytest backend/tests -v

# Run migration lifecycle & drift check (requires running PostgreSQL with pgvector)
python backend/scripts/verify_migrations.py --step all
```

### Web Portal
```bash
cd web
npm run lint
npm run build
npm run test:e2e
```

### Mobile App (Android)
Before building locally, ensure `mobile/app/google-services.json` exists (it is git-ignored and must **never** be committed). Either download the real file from Firebase Console or copy the mock template for local builds and unit tests:
```bash
cd mobile

# One-time local setup (mock config for local builds/tests; never commit google-services.json)
cp app/google-services.json.example app/google-services.json

# Code format check (Ktlint)
./gradlew ktlintCheck

# Auto-format Kotlin code
./gradlew ktlintFormat

# Static analysis (Android Lint - dev and stage debug variants)
./gradlew lintDevDebug lintStageDebug

# Run unit tests (dev and stage debug variants)
./gradlew testDevDebugUnitTest testStageDebugUnitTest

# Build debug APKs (dev and stage flavors)
./gradlew assembleDebug
```

---

## 5. Continuous Delivery (CD) & Production Operations

Production deployments are automated via GitHub Actions (`.github/workflows/deploy.yml`) on pushes to `production` or manual `workflow_dispatch`. Every candidate image (`manta-backend`, `manta-web`, `manta-sandbox-python`) is pushed by immutable SHA tag, scanned by a blocking **Trivy 0-CRITICAL-CVE gate** (`cve-scan-gate`, `exit-code: "1"`), and only promoted to `:latest` and rolled out to the Azure VM if zero `CRITICAL` vulnerabilities are found.

### 5.0 Intermediate Wave-1 Production Promotion (`develop -> main -> production`)

Before promoting `develop` to `production`, verify whether `origin/production` carries any direct hotfix/docs commits not yet in `develop` (e.g., `git log --oneline develop..origin/production`), merge/reconcile them into `develop` first, and then promote cleanly via pull requests:
1. Merge `develop` $\rightarrow$ `main` (triggers full `run_all=true` `CI Status Check` gate).
2. Merge `main` $\rightarrow$ `production` (triggers `.github/workflows/deploy.yml`: build $\rightarrow$ Trivy 0-CRITICAL-CVE gate $\rightarrow$ Alembic migrations $\rightarrow$ rollout including `manta_notification_consumer` $\rightarrow$ HTTPS verification).

### 5.1 Production CD Pipeline Architecture

```
  Push to `production` / `workflow_dispatch`
                      │
                      ▼
       Build & Push Images (GHCR)
  manta-backend:<sha> & manta-web:<sha>
                      │
                      ▼
     CVE Scan Gate (CRITICAL = BLOCK)
   `verify_cd_cve_gate.py` / Trivy scan
                      │
                      ▼
       Deploy to Azure VM over SSH
  docker compose (base + prod + cd overlays)
  postgres/valkey/pgbouncer -> db-init -> app/web/caddy
                      │
                      ▼
   Health & Endpoint Verification (<= 180s + 60s)
  /health, /env.js (no localhost), OIDC discovery
                      │
           ┌──────────┴──────────┐
           ▼                     ▼
        [PASS]                [FAIL]
  Prune old images     Automatic Rollback to
  Report PASS webhook  previous image digest (<= 5m)
```

### 5.2 Live Domain Topology

All external traffic terminates TLS (Let's Encrypt via Caddy 2) on ports `80/tcp` and `443/tcp` and is routed over the internal Docker bridge network `manta_net` (`infra/caddy/Caddyfile`):

| Public Origin | Upstream Service | Purpose |
| :--- | :--- | :--- |
| `https://manta.<domain>` (`manta.mantasolutions.me`) | `web:3000` (Next.js standalone) | Web Portal UI & runtime `/env.js` configuration |
| `https://api.manta.<domain>` (`api.manta.mantasolutions.me`) | `app:8000` (FastAPI / Uvicorn) | REST API, `/health`, `/metrics`, and webhooks |
| `wss://api.manta.<domain>/api/v1/ws/tenants/{tenant_id}/stream` | `app:8000` (`flush_interval -1`) | Authenticated real-time WebSocket stream |
| `https://auth.manta.<domain>` (`auth.manta.mantasolutions.me`) | `keycloak:8080` (Keycloak 24) | OIDC PKCE (`S256`) login, token refresh, and logout |

### 5.3 Required GitHub Secrets & Variables

Configure the following in **Repository $\rightarrow$ Settings $\rightarrow$ Secrets and variables $\rightarrow$ Actions** (scoped to the `production` environment):

| Name | Type | Purpose |
| :--- | :--- | :--- |
| `VM_HOST` | Secret | Public IP or DNS hostname of the production Azure VM |
| `VM_USER` | Secret | SSH deploy user on the production VM |
| `SSH_PRIVATE_KEY` | Secret | Ed25519 private key for non-interactive SSH deployment |
| `GITHUB_TOKEN` | Built-in | Authenticates `docker login ghcr.io` to push/pull `manta-backend` and `manta-web` |
| `MANTA_HEALTH_WEBHOOK_URL` | Variable | Optional MANTA health signal webhook URL for deploy PASS/FAIL reporting |
| `MANTA_HEALTH_WEBHOOK_SECRET` | Secret | HMAC/header secret (`X-Webhook-Secret`) for the health webhook |
| `GOOGLE_SERVICES_JSON` | Secret | Base64-encoded `mobile/app/google-services.json` for Mobile CI (optional; falls back to `mobile/app/google-services.json.example` if unset) |

Runtime application secrets (database credentials, `ENCRYPTION_MASTER_KEY`, `OIDC_*`, `SMTP_*`, `CORS_ORIGINS`) reside in `~/apps/manta/backend/.env.prod` on the VM (see [devops-production-setup-guide.md](./devops-production-setup-guide.md)).

### 5.4 VM Bootstrap & Firewall Hardening

1. **Host prerequisites**: Ubuntu LTS with Docker Engine and Docker Compose `v2.24+` (required for `!reset` in `backend/docker-compose.prod.yml` and `backend/docker-compose.cd.yml`).
2. **Application directory**: Clone repository to `~/apps/manta` on branch `production` and provision `~/apps/manta/backend/.env.prod` from `backend/.env.prod.example`.
3. **Firewall / NSG rules**: Only ports **`22` (SSH)**, **`80` (HTTP $\rightarrow$ HTTPS redirect)**, and **`443` (HTTPS/WSS)** may be exposed externally. All internal service ports MUST remain closed:
   - `5432` (PostgreSQL), `6432` (PgBouncer), `6379` (Valkey), `8000` (Uvicorn), `8080` (Keycloak), `9101` (Worker metrics), `1025`/`8025` (Mailpit), `16686`/`4317`/`4318` (Jaeger/OTLP).

### 5.5 Rollback Runbook & Verification Commands

If a deployment fails `/health` readiness or post-deploy smoke checks, roll back to the previous known-good commit SHA / image digest (`<PREVIOUS_SHA>`) within **$\le 5$ minutes**:

```bash
cd ~/apps/manta
export IMAGE_TAG="<PREVIOUS_SHA>"
docker compose --env-file backend/.env.prod \
  -f backend/docker-compose.yml \
  -f backend/docker-compose.prod.yml \
  -f backend/docker-compose.cd.yml \
  pull

docker compose --env-file backend/.env.prod \
  -f backend/docker-compose.yml \
  -f backend/docker-compose.prod.yml \
  -f backend/docker-compose.cd.yml \
  up -d --remove-orphans

# Confirm healthy API & portal
curl -fsS --resolve "api.manta.mantasolutions.me:443:127.0.0.1" https://api.manta.mantasolutions.me/health
```

#### Automated CD & Live E2E Verification Scripts

```bash
# 1. Verify Trivy CVE gate blocks CRITICAL findings
python backend/scripts/verify_cd_cve_gate.py --report trivy-report.json

# 2. Run fault-injected /health rollback drill (SLA <= 300s)
python backend/scripts/cd_rollback_drill.py --json

# 3. Run deterministic post-deploy /health and core API smoke checks
python backend/scripts/cd_smoke_test.py --mode http --base-url https://api.manta.mantasolutions.me

# 4. Run live TLS, WSS upgrade, and external firewall port-closure check
python backend/scripts/verify_prod_e2e.py --domain mantasolutions.me --json
```
