# M.A.N.T.A. Defense Demonstration Runbook (Architecture §16)

This runbook documents the end-to-end **11-step Architecture §16 defense demonstration**, including the **Discord Rich Embed** alert fan-out and **Mobile Discord Nudge** showcase, OpenAPI 3.1 verification, and the final incremental production promotion workflow (`develop -> main -> production`).

## 1. Related Artifacts & References

- Automated Runner: [`backend/scripts/defense_demo.py`](../backend/scripts/defense_demo.py)
- OpenAPI 3.1 Exporter: [`backend/scripts/export_openapi.py`](../backend/scripts/export_openapi.py)
- Authoritative OpenAPI 3.1 Schema: [`docs/api/openapi.json`](api/openapi.json)
- Production Live Probe: [`backend/scripts/verify_prod_e2e.py`](../backend/scripts/verify_prod_e2e.py)
- Discord Interactions Setup: [`docs/discord-interactions-setup.md`](discord-interactions-setup.md)
- Production Deployment Guide: [`docs/devops-production-setup-guide.md`](devops-production-setup-guide.md)

---

## 2. Pre-Flight Environment Checklist

Verify these prerequisites before starting the live defense rehearsal:

1. **Production Endpoints & TLS:**
   - Web Portal: `https://manta.mantasolutions.me`
   - Backend API & WSS: `https://api.manta.mantasolutions.me` (`wss://api.manta.mantasolutions.me/api/v1/ws`)
   - Keycloak OIDC: `https://auth.manta.mantasolutions.me/realms/manta`
2. **Container Stack (13 services healthy on Azure VM):**
   - `manta_postgres`, `manta_pgbouncer`, `manta_valkey`, `manta_keycloak`, `manta_app`, `manta_worker`, `manta_sweeper`, `manta_outbox_relay`, `manta_notification_consumer`, `manta_web`, `manta_caddy`, `manta_jaeger`, `manta_docker_socket_proxy`.
3. **Integrations & Mobile Companion:**
   - Discord Bot connected in `/integrations` (Ed25519 Public Key configured for `/blocker`), project `#manta-alerts` channel selected, and GitHub-to-Discord user mappings populated.
   - Slack Bot connected and project alert channel selected in parallel.
   - Android **Release APK** (`prodRelease`) installed on physical device with biometric unlock enabled and FCM push token registered via `/api/v1/mobile/devices/register`.
4. **Demo Accounts Ready:**
   - Tenant A `TENANT_ADMIN` / `SCRUM_MASTER`
   - Tenant A `DEVELOPER` (for HTTP `403` RBAC verification)
   - Tenant B `TENANT_ADMIN` (for cross-tenant `403`/`404`/`WS 1008` verification)

---

## 3. Quick CLI Commands

### Offline / CI Deterministic Verification
```bash
python backend/scripts/export_openapi.py --check
python backend/scripts/defense_demo.py --mode simulation --markdown-report docs/rehearsal-report.md
```

### Live Production Verification & Dress Rehearsal
```bash
python backend/scripts/verify_prod_e2e.py --domain mantasolutions.me --tenant-id "$MANTA_DEMO_TENANT_A_ID"

python backend/scripts/defense_demo.py \
  --mode live \
  --api-url https://api.manta.mantasolutions.me \
  --web-url https://manta.mantasolutions.me \
  --auth-url https://auth.manta.mantasolutions.me \
  --tenant-a-id "$MANTA_DEMO_TENANT_A_ID" \
  --tenant-b-id "$MANTA_DEMO_TENANT_B_ID" \
  --project-id "$MANTA_DEMO_PROJECT_ID" \
  --pr-id "$MANTA_DEMO_PR_ID" \
  --reviewer-login "$MANTA_DEMO_REVIEWER_LOGIN" \
  --markdown-report docs/rehearsal-report.md
```

---

## 4. The 11-Step Defense Demonstration Walkthrough (+ Discord Showcase)

| Step | Scenario / Action | Expected System Outcome & SLA | Fallback / Recovery |
|---:|---|---|---|
| **1** | **Platform Health & CD Readiness** | Valid TLS certs, `/health` 200, `/env.js` clean (no `localhost`), `/openapi.json` 3.1, and `manta_notification_consumer` running healthy. | Run `verify_prod_e2e.py` and inspect `docker compose ps` on VM. |
| **2** | **OIDC Auth & `/dashboard-state`** | Admin signs in via Keycloak PKCE; Portal & Android hydrate DORA metrics, active risks, and initial `last_seq` cursor in `<2s`. | Refresh session via `/api/v1/auth/refresh` if token expired. |
| **3** | **Signed PR Webhook Ingestion** | GitHub PR webhook (`X-Hub-Signature-256`) stages durably in `webhook_events` and returns `HTTP 202` in **`<50ms`**; duplicate delivery is ignored idempotently. | Inspect `/dead-letters` and `manta_webhook_ack_latency_seconds` in `/metrics`. |
| **4** | **Intentional Defect Injection** | Submit candidate refactoring / PR commit with a weakened assertion (surviving mutant) via `POST /api/v1/verification/suggestions/{id}/verify`. | Re-trigger verification on the seeded demo suggestion ID. |
| **5** | **Ephemeral Sandbox Stage-0 & Tiers 1–3** | Worker claims job under gVisor (`runsc`) + seccomp allowlist; Stage-0 static gates and Tiers 1–3 targeted tests pass inside `<120s`. | Verify `manta_docker_socket_proxy` and pinned `SANDBOX_IMAGE_DIGEST`. |
| **6** | **Tier-4 Mutation Testing Failure** | Diff-targeted mutation testing detects surviving mutant (`mutation_score < threshold`), persisting `VERIFICATION_FAILED` and full Architecture §9.5 `evidence_report` JSONB. | Inspect `GET /api/v1/verification/runs/{run_id}` for mutant breakdown. |
| **7** | **Transactional Outbox & Commit Status** | Same DB transaction commits `TestRun` + atomic `verification.failed` `OutboxEvent` (`project_id`, `run_id`, `pull_request_id`, `commit_sha`, `mutation_score`, `failed_stage`); GitHub commit status updates. | Verify `outbox-relay` logs (`tenant_stream:{tenant_id}`). |
| **8** | **Parallel `<5s` Alert Fan-Out + Discord Nudge Showcase** | `notification-consumer` fans out **in parallel (`<5s`)** across WebSocket + Android FCM Push + Slack Block Kit + **Discord Rich Embed** (severity color, timestamp, dashboard link) with `0` duplicates on redelivery. Manager taps **Nudge on Discord** in Android `ActionsScreen` -> `BiometricPrompt` -> `POST /api/v1/pull-requests/{pr_id}/nudge-discord` sends Bot DM (or falls back cleanly to `<@discord_user_id>` channel mention on Discord `50007`; `422` if unmapped; `403` for `DEVELOPER`). | Show `50007` channel mention fallback if recipient has Guild DMs disabled. |
| **9** | **WebSocket `last_seq` Replay & `REPLAY_GAP`** | Toggle client offline, emit intermediate events, reconnect with `?last_seq=S1` to verify ordered replay; reconnect with evicted cursor to trigger `REPLAY_GAP` + automatic `/dashboard-state` resync. | Confirm `last_seq` monotonically advances in Portal & Android `EncryptedStorage`. |
| **10** | **Worker `SIGKILL` Crash & Recovery** | Send `SIGKILL` to `manta_worker` mid-execution (`--allow-destructive` or staging drill); fencing lease + 5s `sweeper` recover staged work with zero lost jobs or split-brain writes. | Verify container restarts (`unless-stopped`) and pending count drops to `0`. |
| **11** | **Cross-Tenant Isolation & RBAC Proof** | Tenant B JWT receives `HTTP 403`/`404` (`0` DB rows under PostgreSQL `FORCE RLS`) and `WS 1008` on Tenant A resources; `DEVELOPER` receives `HTTP 403` on `/nudge-discord` and `/discord/mappings`. | Re-run `python backend/scripts/verify_rls_negative.py --mode all --skip-baseline -v`. |

---

## 5. Final Incremental Promotion (`develop -> main -> production`)

1. Ensure all CI gates are green on `develop` (`backend-lint`, `backend-test`, `security-test`, `backend-migrations`, `security-negative-test`, `pgbouncer-integration`, `web-checks`, `web-e2e`).
2. Promote `develop -> main` via PR/merge and verify `ci-gate` passes with `run_all=true`.
3. Promote `main -> production` so `.github/workflows/deploy.yml` executes:
   - Multi-image build & GHCR push (`manta-backend`, `manta-web`, `manta-sandbox-python`).
   - **Trivy 0-CRITICAL-CVE** blocking scan across all 3 images.
   - **Anchore Syft** CycloneDX + SPDX SBOM generation and **Sigstore Cosign** signing + attestations.
   - Pre-deploy Cosign admission gate and Azure VM rollout verifying all 13 containers including `manta_notification_consumer`.
4. Confirm zero OpenAPI drift prior to tagging release:
   ```bash
   python backend/scripts/export_openapi.py --check
   ```
