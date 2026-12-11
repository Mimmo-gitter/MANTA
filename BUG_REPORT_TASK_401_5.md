# Bug Report — TASK-401-5 (SCRUM-603 / SCRUM-598)

**Date:** 2026-12-10  
**Branch:** `feature/SCRUM-603_Fix_vacuous_CD_CVE_verification_test`  
**Context:** Discovered while executing `pytest` suites for TASK-401-5.

---

## Bug 1: `cd_rollback_drill.py` fails loopback `/health` probe when `HTTP_PROXY` is set

- **Severity:** Medium
- **Location:** `backend/scripts/cd_rollback_drill.py` (`_probe_health`, lines 136–147)
- **Affected Tests:**
  - `backend/tests/test_cd_verification.py::test_health_503_fault_triggers_automatic_rollback_within_sla`
  - `backend/tests/test_cd_verification.py::test_health_timeout_fault_triggers_automatic_rollback_within_sla`
  - `backend/tests/test_cd_verification.py::test_rollback_drill_fails_when_digest_is_not_restored`
  - `backend/tests/test_cd_verification.py::test_rollback_drill_cli_json_output`
- **Steps to Reproduce:**
  1. Ensure `HTTP_PROXY` / `HTTPS_PROXY` is set in the environment (e.g., `http://127.0.0.1:50151`) without `NO_PROXY=127.0.0.1,localhost`.
  2. Run `python -m pytest tests/test_cd_verification.py -q` from `backend/`.
- **Actual Result:**
  - All 4 rollback drill tests fail with:
    `error='Baseline /health probe failed before candidate rollout.'`
  - Calling `urllib.request.urlopen("http://127.0.0.1:<port>/health")` directly raises:
    `urllib.error.HTTPError: HTTP Error 400: Bad Request`
    because `urlopen` routes `127.0.0.1` through `HTTP_PROXY`.
- **Expected Result:**
  - Loopback `/health` probes to `127.0.0.1` in `_probe_health` should bypass proxies (e.g., using `urllib.request.build_opener(urllib.request.ProxyHandler({}))`).
- **Workaround:** Run with `NO_PROXY=127.0.0.1,localhost`.

---

## Bug 2: Leftover duplicate `backend/backend/` directory breaks repository hygiene test

- **Severity:** Low / Medium
- **Location:** `backend/backend/` (contains `app`, `migrations`, `tests`)
- **Affected Test:**
  - `backend/tests/test_stabilization_task_401_1.py::test_dead_processors_duplicate_backend_and_debug_scripts_removed`
- **Steps to Reproduce:**
  1. Run `python -m pytest tests/test_stabilization_task_401_1.py -q` from `backend/`.
- **Actual Result:**
  - Fails with:
    `AssertionError: Expected dead/stray artifact to be removed: C:\Users\Dell\OneDrive\Documents\GitHub\MANTA\backend\backend`
- **Expected Result:**
  - The duplicate `backend/backend/` directory should not exist in the repository/workspace.

---

## Bug 3: Stale role/action counts in `test_role_permissions_matrix.py`

- **Severity:** Low
- **Location:** `backend/tests/test_role_permissions_matrix.py` (lines 115–163, 246)
- **Actual Result:**
  - Test names, docstrings, comments, and assertion messages still reference `"seven canonical roles"`, `"fifteen actions"`, `"105 explicit cells"`, and `"other 6 roles"`, whereas the test assertions actually validate 9 roles, 21 actions, and `9 * 21 = 189` cells.
- **Expected Result:**
  - Update test names, docstrings, comments, and assertion messages to reflect the 9-role / 21-action matrix.
