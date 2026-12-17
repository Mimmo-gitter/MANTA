# Bug Report — TASK-412-3 (SCRUM-639 / US-58)

**Date:** 2026-12-15  
**Branch:** `feature/SCRUM-639_pytest_tests_verifying_verdict/commit-status_lifecycle`  
**Context:** Discovered while implementing and executing the TASK-412-3 pytest suite ([`backend/tests/test_task_412_3_verdict_status_evidence_rls_rbac.py`](backend/tests/test_task_412_3_verdict_status_evidence_rls_rbac.py)) covering the canonical verdict/commit-status lifecycle, Architecture §9.5 JSON evidence contract, and RLS/RBAC isolation.

---

## Bug 1: `VERIFICATION_GITHUB_PUBLISH_ENABLED` feature flag is ignored at runtime

- **Severity:** Medium (Configuration / Operational Control)
- **Location:**
  - `backend/app/verification/github_status.py` (`_publishing_enabled`, lines 451–452)
  - `backend/app/config.py` (`Settings`, line 22 `extra="ignore"`)
  - `docs/github-branch-protection.md` (line 56)
- **Observed Behavior:**
  - `docs/github-branch-protection.md` instructs operators to `set VERIFICATION_GITHUB_PUBLISH_ENABLED=false to disable publishing`, and `_publishing_enabled()` reads `getattr(settings, "VERIFICATION_GITHUB_PUBLISH_ENABLED", True)`.
  - However, `VERIFICATION_GITHUB_PUBLISH_ENABLED` is not declared as a field on `Settings` in `backend/app/config.py`, and `Settings.model_config` specifies `extra="ignore"`. Consequently, setting `VERIFICATION_GITHUB_PUBLISH_ENABLED=false` in `.env` or environment variables is silently dropped by Pydantic and `_publishing_enabled()` always returns `True`.
- **Expected Behavior:**
  - Declare `VERIFICATION_GITHUB_PUBLISH_ENABLED: bool = True` on `Settings` in `backend/app/config.py`.

---

## Bug 2: `state_for_verdict(VerificationVerdict.UNVERIFIED)` returns `"failure"` instead of `"pending"`

- **Severity:** Medium (Lifecycle Contract Mismatch)
- **Location:** `backend/app/verification/github_status.py` (`state_for_verdict`, lines 63–66)
- **Observed Behavior:**
  - `state_for_verdict` returns `STATE_SUCCESS` (`"success"`) only for `VERIFIED_AGAINST_DEFINED_CHECKS` and falls back to `STATE_FAILURE` (`"failure"`) for every other value, including `VerificationVerdict.UNVERIFIED`.
  - Under the tri-state lifecycle contract (`UNVERIFIED` / `pending` -> `VERIFIED_AGAINST_DEFINED_CHECKS` / `success` | `VERIFICATION_FAILED` / `failure`), mapping `UNVERIFIED` to `"failure"` misrepresents an unverified or in-progress run as a hard check failure.
- **Expected Behavior:**
  - `state_for_verdict(VerificationVerdict.UNVERIFIED)` should return `STATE_PENDING` (`"pending"`), and `STATE_FAILURE` (`"failure"`) should only be returned for `VerificationVerdict.VERIFICATION_FAILED`.

---

## Bug 3: Triggering verification without explicit `commit_sha` skips GitHub commit status publishing

- **Severity:** Medium (Missing Lifecycle Hook / Silent No-Op)
- **Location:** `backend/app/verification/service.py` (`execute_full_verification_pipeline`, lines 630–690, and `trigger_suggestion_verification`, lines 1127–1135)
- **Observed Behavior:**
  - `TriggerVerificationRequest.commit_sha` is optional (`None` by default). When `POST /api/v1/verification/suggestions/{suggestion_id}/verify` is called without `commit_sha`, `execute_full_verification_pipeline` resolves `project_id`, `pull_request_id`, and `proposed_diff` from `RefactoringSuggestion`, but never resolves `PullRequest.head_sha` as a fallback `commit_sha`.
  - Because `publish_pending_status` and `publish_final_status_and_pr` skip `post_commit_status` whenever `commit_sha` is `None`, both `pending` and `success`/`failure` GitHub commit status calls are silently skipped.
- **Expected Behavior:**
  - When `request.commit_sha` is `None` and `resolved_pr_id` is present, resolve `PullRequest.head_sha` (under tenant RLS) so `TestRun.commit_sha`, `VerificationEvidenceReport.commit_sha`, and `manta/verification` commit status calls are populated automatically.

---

## Bug 4: Newly created verified refactoring PR head commit lacks `manta/verification: success` status

- **Severity:** Medium (Branch Protection Deadlock)
- **Location:** `backend/app/verification/github_status.py` (`_create_pr` lines 344–413, `publish_final_status_and_pr` lines 509–525)
- **Observed Behavior:**
  - `publish_final_status_and_pr` posts `manta/verification: success` onto the input `commit_sha` (the base commit), then calls `create_verified_pull_request`, which creates a new commit `new_sha` on branch `manta/refactor-<suggestion_id[:8]>` and opens a pull request against `target.default_branch`.
  - No `manta/verification: success` commit status is posted onto `new_sha`. As documented in `docs/github-branch-protection.md` ("A new commit has no status ... so the merge stays blocked"), enabling the `manta/verification` required status check blocks merging M.A.N.T.A.'s own verified refactoring PRs.
- **Expected Behavior:**
  - After creating `new_sha` for a `VERIFIED_AGAINST_DEFINED_CHECKS` run, also post `manta/verification: success` on `new_sha` (when `commit_sha` / status publishing is active) so the PR head commit satisfies branch protection.

---

## Bug 5: Architecture §9.5 evidence gaps for Stage-0 `TestResult.failure_message` and Tier-4 `surviving_mutants`

- **Severity:** Medium (Evidence Contract Completeness)
- **Locations:**
  - `backend/app/verification/schemas.py` (`MutationEvidenceSummary`, lines 203–215) & `backend/app/verification/service.py` (`_mutation_evidence_from_result`, lines 583–594)
  - `backend/app/verification/service.py` (`execute_full_verification_pipeline`, lines 839–851) vs `backend/app/verification/static_gates.py` (lines 637–638)
- **Observed Behavior:**
  1. `MutationEvidenceSummary` does not include `surviving_mutants`, even though `MutationVerificationResult.surviving_mutants` (`backend/app/verification/mutation_engine.py`, line 280) builds full surviving-mutant diagnostics and `web/src/types/verification.ts` (line 51) declares `surviving_mutants?: SurvivingMutantItem[]`.
  2. In `execute_full_verification_pipeline`, Stage-0 `TestResult` rows only copy `g.error_message`. When Ruff SAST, Mypy, or Offline CVE fails with structured `findings`, `StaticGateStageResult.error_message` remains `None` (`static_gates.py` lines 637–638), so the persisted Stage-0 `TestResult.failure_message` is `None` (unlike `execute_stage0_verification_run` in `service.py` lines 388–394, which formats `gate_res.findings`).
- **Expected Behavior:**
  - Include `surviving_mutants` in `MutationEvidenceSummary` and `_mutation_evidence_from_result`.
  - Format `g.findings` into `TestResult.failure_message` in `execute_full_verification_pipeline` when `g.error_message` is `None`.

---

## Bug 6: Deprecated `status.HTTP_422_UNPROCESSABLE_ENTITY` used in verification service

- **Severity:** Low (Deprecation Warning)
- **Location:** `backend/app/verification/service.py` (lines 1122, 1151)
- **Observed Behavior:**
  - `trigger_suggestion_verification` raises `HTTPException` with `status.HTTP_422_UNPROCESSABLE_ENTITY`, which triggers Starlette `DeprecationWarning` (`'HTTP_422_UNPROCESSABLE_ENTITY' is deprecated. Use 'HTTP_422_UNPROCESSABLE_CONTENT' instead.`).
- **Expected Behavior:**
  - Replace `status.HTTP_422_UNPROCESSABLE_ENTITY` with `status.HTTP_422_UNPROCESSABLE_CONTENT`.

---

## Bug 7: `TestRun`, `TestResult`, and `TestRunStatus` emit `PytestCollectionWarning` when imported into tests

- **Severity:** Low (Test Hygiene)
- **Location:**
  - `backend/app/db/models/models.py` (`TestRun`, line 1483; `TestResult`, line 1526)
  - `backend/app/verification/schemas.py` (`TestRunStatus`, line 20)
- **Observed Behavior:**
  - Importing these classes directly into pytest modules causes pytest to attempt test-class collection because their names start with `Test`, emitting `PytestCollectionWarning: cannot collect test class 'TestRun' because it has a __init__ constructor` (observed in `tests/test_scrum637_verification_evidence_and_api.py`).
- **Expected Behavior:**
  - Add `__test__ = False` on `TestRun`, `TestResult`, and `TestRunStatus` (or keep module-qualified imports in test files).
