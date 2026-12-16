# Bug Report — TASK-423-3 (SCRUM-679 / US-66)

**Date:** 2026-12-15  
**Branch:** `feature/SCRUM-679_uninterrupted_11-step_NURE_defense-dress_rehearsal`  
**Context:** Discovered while executing the 11-step NURE defense dress rehearsal (`defense_demo.py --mode simulation`, `defense_demo.py --mode live --steps 1`, `verify_prod_e2e.py`, and `export_openapi.py --check`).

---

## Live Rehearsal Environment Blockers (Not Code Bugs)

Executing the full **uninterrupted live** 11-step rehearsal (`Web + Mobile APK + Discord + Prod`) from this local workstation is blocked on external credentials/hardware that are not stored in the repository:
1. Live Keycloak demo bearer tokens (`MANTA_DEMO_ADMIN_TOKEN`, `MANTA_DEMO_DEVELOPER_TOKEN`, `MANTA_DEMO_TENANT_B_TOKEN`) and seeded live IDs (`MANTA_DEMO_TENANT_A_ID`, `MANTA_DEMO_TENANT_B_ID`, `MANTA_DEMO_PROJECT_ID`, `MANTA_DEMO_PR_ID`, `MANTA_DEMO_WEBHOOK_INTEGRATION_ID`, `MANTA_DEMO_WEBHOOK_SECRET`).
2. Physical Android device with the `prodRelease` APK, biometric unlock, and registered FCM device token.
3. Live Web Portal browser session and SSH/Docker access to the production Azure VM (`135.225.60.233`) for Step 10 (`manta_worker` `SIGKILL` drill).

---

## Bug 1: `defense_demo.py --mode live` Steps 4–7 are identical read-only `GET /verification/runs` checks

- **Severity:** Medium (Incomplete Live Verification)
- **Location:** `backend/scripts/defense_demo.py` (`live_4_to_7`, lines 912–925)
- **Observed Behavior:**
  - In `--mode live`, Steps 4 (`defect_injection`), 5 (`sandbox_stage0_tiers1_3`), 6 (`tier4_mutation_failure`), and 7 (`outbox_and_commit_status`) all invoke the same `live_4_to_7()` helper, which only calls `GET /api/v1/verification/runs?project_id=...&limit=5` and returns `PASS` as long as HTTP `200` is returned — even if `items` is empty (`recent_run_count == 0`).
  - It does not trigger a candidate verification run (`POST /api/v1/verification/suggestions/{id}/verify`), does not assert `VERIFICATION_FAILED` / `tier_4_mutation` / Architecture §9.5 `evidence_report`, and does not check GitHub `manta/verification` commit status or `verification.failed` outbox delivery.
- **Expected Behavior:**
  - `--mode live` Steps 4–7 should trigger or inspect an actual verification run, verify `VERIFICATION_FAILED` + §9.5 `evidence_report` fields, and report `FAIL` (or `SKIP`) if no verification run exists.

---

## Bug 2: `defense_demo.py --mode live` Step 9 only tests the WSS upgrade handshake, not `last_seq` replay or `REPLAY_GAP`

- **Severity:** Medium (Incomplete Live Verification)
- **Location:** `backend/scripts/defense_demo.py` (`live_9`, lines 939–950) and `backend/scripts/verify_prod_e2e.py` (`check_wss_upgrade`, lines 190–193)
- **Observed Behavior:**
  - `live_9()` only calls `check_wss_upgrade(...)` and does not send/receive WebSocket frames to test ordered `last_seq` replay or `REPLAY_GAP` resync.
  - Furthermore, when `admin_token` is `None`, `check_wss_upgrade` returns `ok=True` on HTTP `403`, so Step 9 reports `PASS` without an authenticated WebSocket session.
- **Expected Behavior:**
  - Require `admin_token` for Step 9 (`SKIP` when absent) and exercise an authenticated WebSocket connection verifying `last_seq` replay / `REPLAY_GAP`.

---

## Bug 3: `defense_demo.py --mode live` Step 10 runs `docker kill` locally instead of on the remote production VM

- **Severity:** Medium (Environment Mismatch)
- **Location:** `backend/scripts/defense_demo.py` (`live_10`, lines 952–966)
- **Observed Behavior:**
  - When `--allow-destructive` is passed in `--mode live`, `live_10()` executes `docker kill -s SIGKILL manta_worker` on the local machine running the CLI rather than on the remote Azure production VM, and never checks that `manta_worker` restarted or recovered stranded jobs.
- **Expected Behavior:**
  - Support remote execution (e.g., via configured SSH target) and verify post-`SIGKILL` worker health/recovery.

---

## Bug 4: `defense_demo.py --mode live` Step 1 domain parsing breaks for non-`manta.` URLs

- **Severity:** Low (CLI / URL Parsing)
- **Location:** `backend/scripts/defense_demo.py` (`_run_live_steps`, line 858)
- **Observed Behavior:**
  - `domain = cfg.web_url.replace("https://manta.", "").replace("http://", "").rstrip("/")` leaves `https://` in `domain` whenever `--web-url` does not start with `https://manta.` (for example, a staging host), causing `verify_prod_e2e.py` to query `manta.https://...`.
- **Expected Behavior:**
  - Parse `cfg.web_url` with `urllib.parse.urlparse(cfg.web_url).hostname` and strip a leading `manta.` prefix if present.

---

## Bug 5: Deprecated `status.HTTP_422_UNPROCESSABLE_ENTITY` in `pull_requests/router.py`

- **Severity:** Low (Deprecation Warning)
- **Location:** `backend/app/pull_requests/router.py` (lines 84, 130)
- **Observed Behavior:**
  - Running `defense_demo.py --mode simulation` emits `StarletteDeprecationWarning: 'HTTP_422_UNPROCESSABLE_ENTITY' is deprecated. Use 'HTTP_422_UNPROCESSABLE_CONTENT' instead.` when Step 8 exercises `/nudge-discord` `422` handling.
- **Expected Behavior:**
  - Replace `status.HTTP_422_UNPROCESSABLE_ENTITY` with `status.HTTP_422_UNPROCESSABLE_CONTENT`.
