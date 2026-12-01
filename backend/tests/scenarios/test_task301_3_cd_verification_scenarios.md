# TASK-301-3 (SCRUM-524): CD Verification & Rollback Drill Test Scenarios

## Scope
Automated CD verification tests and workflow drill scripts for `STORY-301` (`SRS-CD-001`):
1. **CVE Scan Gate Blocking Promotion**: Verify `CRITICAL` CVE findings block image promotion prior to VM rollout in `.github/workflows/cd.yml`.
2. **Fault-Injected `/health` Rollback Drill**: Verify simulated `/health` readiness probe failure triggers automatic rollback to the previous image digest within `<= 5` minutes (`300s`) and restores healthy service.
3. **Post-Deploy Smoke Verification**: Verify `/health` and core API endpoints pass deterministically in CI/CD.

---

## Scenario 1: CRITICAL CVE Scan Gate Blocks Image Promotion
- **Given** a Trivy vulnerability scan JSON report containing at least one `CRITICAL` severity CVE.
- **When** `backend/scripts/verify_cd_cve_gate.py --report <path>` evaluates the report.
- **Then** promotion is blocked (`allowed=False`, exit code `1`) and the blocking `CRITICAL` CVE IDs are reported.
- **And** when a report contains only `HIGH`/`MEDIUM`/`LOW` vulnerabilities (0 `CRITICAL`), promotion is allowed (`allowed=True`, exit code `0`).
- **And** workflow policy validation confirms `.github/workflows/cd.yml` enforces a blocking `CRITICAL` scan gate (`exit-code: "1"`, no `continue-on-error: true`) before the VM deploy job via `needs:`.

## Scenario 2: Fault-Injected `/health` Failure Triggers Rollback in <= 5 Minutes
- **Given** a healthy baseline service running `previous_digest` returning `HTTP 200 {"status": "ok"}` on `/health`.
- **When** a candidate digest `candidate_digest` is rolled out with an injected `/health` fault (`503 Service Unavailable` or probe timeout).
- **Then** `backend/scripts/cd_rollback_drill.py` detects consecutive readiness probe failures, automatically rolls back the active digest to `previous_digest`, confirms `/health` returns `HTTP 200 {"status": "ok"}`, and completes within `<= 300` seconds (`<= 5` minutes).

## Scenario 3: Post-Deploy `/health` and Core API Smoke Verification
- **Given** the MANTA FastAPI backend service.
- **When** `backend/scripts/cd_smoke_test.py --mode asgi` (or `--mode http --base-url <url>`) executes.
- **Then** `GET /health` returns `200 {"status": "ok"}`, `GET /metrics` returns `200`, `GET /openapi.json` includes core API paths, and unauthenticated requests to core protected routes (`/api/v1/auth/me`, `/api/v1/dora/portfolio`, `/api/v1/integrations`, `/api/v1/adrs`) deterministically return `401 Unauthorized`.
