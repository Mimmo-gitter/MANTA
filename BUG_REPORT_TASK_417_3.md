# Bug Report — TASK-417-3 (SCRUM-657 / US-63)

**Date:** 2026-12-16 (All 7 bugs fixed & verified 2026-12-17)  
**Branch:** `feature/SCRUM-657_pytest_GDPR_full-lifecycle_erasure_verification`  
**Context:** Discovered during end-to-end QA verification of GDPR Article 17 contributor erasure while authoring [`backend/tests/test_task_417_3_gdpr_erasure_lifecycle.py`](backend/tests/test_task_417_3_gdpr_erasure_lifecycle.py) and [`web/e2e/privacy-erasure.spec.ts`](web/e2e/privacy-erasure.spec.ts).

---

## Bug 1: False `ALREADY_ERASED` / `salt_destroyed=True` and `0`-record preview after KMS outage before retry completes

- **Severity:** High (Compliance State Misrepresentation / Broken Recovery)
- **Status:** Fixed (`is_erased` kept `False` on KMS failure; `_count_pending_salt_rows` checked by both `_run_db_erasure_step` and `preview_erasure_scope` before reporting `ALREADY_ERASED` / `0` records)
- **Locations:**
  - `backend/app/compliance/service.py` (`_destroy_salts_with_kms_fallback`, lines 261–278; `_run_db_erasure_step`, lines 461–474 and 493–495; `preview_erasure_scope`, lines 732–737)
- **Observed Behavior:**
  1. When `kms_destroyer` raises an exception (`KMSUnavailableError`), `_destroy_salts_with_kms_fallback` queues a `compliance.destroy_salt` retry job and sets `srow.is_erased = True` while leaving `srow.salt_vault_ref` intact. However, `_run_db_erasure_step` still immediately overwrites `contributor.salt_secret = DELETED_SENTINEL` (line 493) and `contributor.is_erased = True` (line 494).
  2. If an admin or retry script calls `POST /api/v1/compliance/anonymize-contributor` again before the `compliance.destroy_salt` worker finishes, line 461 (`if contributor.is_erased and contributor.salt_secret == DELETED_SENTINEL:`) short-circuits and falsely returns `status="ALREADY_ERASED"`, `salt_destroyed=True`, `salt_destruction_queued=False` — even though `ContributorPseudonymSalt.salt_vault_ref` is still live in KMS.
  3. Similarly, `preview_erasure_scope` short-circuits at line 732 (`if contributor.is_erased: return estimated_records=0`), making its pending-salt check at lines 770–771 (`ContributorPseudonymSalt.salt_vault_ref != DELETED_SENTINEL`) unreachable whenever `contributor.is_erased` is `True`.
- **Expected Behavior:**
  - Subsequent `anonymize-contributor` and `erasure-preview` calls must inspect whether any linked `ContributorPseudonymSalt` still has `salt_vault_ref != "[DELETED]"` and avoid reporting `salt_destroyed=True` until KMS destruction has actually completed.

---

## Bug 2: `DELETE /api/v1/contributors/{pseudonym_id}/erase` returns HTTP `404` on already-erased contributor

- **Severity:** High (Misleading HTTP Status / Non-Idempotent Endpoint)
- **Status:** Fixed (`DELETE /api/v1/contributors/{pseudonym_id}/erase` passes `treat_already_erased_as_success=True` to `erase_contributor_pii` so repeat calls return HTTP `200`, reserving `404` for nonexistent/cross-tenant records while keeping `erase_contributor_pii()`'s default boolean contract intact)
- **Locations:**
  - `backend/app/contributors/service.py` (`erase_contributor_pii`, lines 141–164)
  - `backend/app/contributors/router.py` (`erase_contributor`, lines 57–75)
- **Observed Behavior:**
  - `erase_contributor_pii` delegates to `anonymize_contributor_in_session` and returns `resp.status == "ERASED"` (line 163).
  - When called on an existing contributor that was already erased (`resp.status == "ALREADY_ERASED"`), `erase_contributor_pii` returns `False`. `erase_contributor` in `contributors/router.py` checks `if not erased:` (line 65) and raises `HTTPException(status_code=404, detail="Contributor '...' not found.")`.
- **Expected Behavior:**
  - `DELETE /api/v1/contributors/{pseudonym_id}/erase` should return HTTP `200` (idempotent erasure confirmation) or a dedicated status when the contributor exists and is already erased, reserving HTTP `404` strictly for nonexistent or cross-tenant pseudonyms.

---

## Bug 3: `User.github_handle` is ignored in downstream cascade when erasing by `user_id` or `email` without `contributor.raw_handle`

- **Severity:** Medium (Incomplete Cascading Purge of Chat Identity Mappings)
- **Status:** Fixed (`_resolve_linked_user_handles` resolves `User.github_handle` via `user_id`, `ContributorPseudonymSalt.user_id`, and contributor email for both preview and cascade deletion)
- **Locations:**
  - `backend/app/compliance/service.py` (`_collect_match_tokens`, lines 99–128; `_find_contributor`, lines 174–214; `_run_db_erasure_step`, line 477)
- **Observed Behavior:**
  - When `req` identifies a target via `user_id` or `email` (with `req.github_handle = None`) and the matched `Contributor` row has `raw_handle = None` (e.g., ingested only with commit author email/name before handle enrichment), `_find_contributor` never returns the linked `User.github_handle` to `_run_db_erasure_step`.
  - Consequently, `_collect_match_tokens` populates `handles_lower` only from `contributor.raw_handle`, `contributor.external_actor_id`, and `req.github_handle` (lines 116–122), skipping `github_discord_mappings` and `github_slack_mappings` rows keyed on `User.github_handle`.
- **Expected Behavior:**
  - Resolve any associated `User.github_handle` (via `req.user_id`, `ContributorPseudonymSalt.user_id`, or `User.email`) and include it in `handles_lower` / `tokens` during both `preview_erasure_scope` and `_run_db_erasure_step`.

---

## Bug 4: `contributors.external_actor_id` remains unmasked in API responses and `/privacy-erasure` UI after erasure

- **Severity:** Medium (Residual External Identifier Exposure Post-Erasure)
- **Status:** Fixed (`get_decrypted_contributor` returns `"[DELETED]"` for `external_actor_id` when `is_erased=True`, and `/privacy-erasure` UI components + client search filter mask `external_actor_id` for erased records)
- **Locations:**
  - `backend/app/compliance/service.py` (`_run_db_erasure_step`, lines 489–495)
  - `backend/app/contributors/service.py` (`get_decrypted_contributor`, lines 185–196)
  - `web/src/components/privacy-erasure/contributors-table.tsx` (lines 355–360)
  - `web/src/components/privacy-erasure/contributor-details-drawer.tsx` (lines 339–344)
  - `web/src/components/privacy-erasure/erasure-confirmation-modal.tsx` (lines 121–125)
- **Observed Behavior:**
  - `Contributor` overwrites `raw_name`, `raw_email`, `raw_handle`, and `salt_secret` with `"[DELETED]"`, but leaves `external_actor_id` untouched (to preserve the composite uniqueness constraint `uq_contributors_tenant_provider_actor`).
  - `get_decrypted_contributor` returns the raw `external_actor_id` even when `is_erased=True`, and `ContributorsTable` (`External ID` column) plus `ContributorDetailsDrawer` render it verbatim alongside `[DELETED]` badges.
- **Expected Behavior:**
  - When `contributor.is_erased` is `True`, API responses (`get_decrypted_contributor`) and UI views should mask or omit `external_actor_id` (returning `"[DELETED]"`) so erased contributors cannot be trivially correlated back to external GitHub/Jira/Linear IDs.

---

## Bug 5: Unescaped SQL `ILIKE` substring matching on `MetricSnapshot.metric` can unlink unrelated tenant metrics

- **Severity:** Medium (Over-Broad Data Deletion Risk)
- **Status:** Fixed (`_build_metric_snapshot_predicates` uses `_escape_like` with `escape="\\"` and restricts metric unlinking to `pseudonym_id` plus exact/delimited handles and emails)
- **Locations:**
  - `backend/app/compliance/service.py` (`_run_db_erasure_step`, lines 520–530; `preview_erasure_scope`, lines 814–830)
- **Observed Behavior:**
  - Both erasure and preview build `MetricSnapshot.metric.ilike(f"%{tok}%")` for every token with `len(tok) >= 3` — including contributor first/full name, handle, external actor ID, and unescaped `%` / `_` SQL wildcard characters.
  - A contributor whose name, handle, or external actor ID is a 3+ character common term (e.g., `"api"`, `"dev"`, `"max"`, `"ana"`, `"100"`) or contains `_` / `%` can match and permanently delete unrelated tenant/project metric snapshots.
- **Expected Behavior:**
  - Escape SQL `LIKE` wildcards (`%`, `_`, `\`) and restrict `MetricSnapshot` unlinking to canonical contributor references (e.g., exact `pseudonym_id` or structured `contributor:<token>:` key prefixes) rather than arbitrary substring matching on human names.

---

## Bug 6: Frontend `ErasurePreviewResponse` drops the 7-category `breakdown` returned by backend

- **Severity:** Low (Incomplete UI Contract / Missing Scope Detail)
- **Status:** Fixed (`ErasurePreviewBreakdown` added to `ErasurePreviewResponse` in `web/src/lib/contributors-api.ts` and rendered via `erasure-scope-breakdown` in `InitiateErasureModal`)
- **Locations:**
  - `backend/app/compliance/schemas.py` (`ErasurePreviewBreakdown`, lines 61–69; `ErasurePreviewResponse`, lines 71–74)
  - `web/src/lib/contributors-api.ts` (`ErasurePreviewResponse`, lines 528–531)
  - `web/src/components/privacy-erasure/initiate-erasure-modal.tsx` (`erasure-estimated-scope`, lines 191–207)
- **Observed Behavior:**
  - `GET /api/v1/compliance/erasure-preview/{pseudonym_id}` returns `breakdown` (`contributor`, `salts`, `discord_mappings`, `slack_mappings`, `metric_snapshots`, `anonymized_adrs`, `adr_sources`), but the TypeScript interface omits `breakdown` and `InitiateErasureModal` renders only the scalar `"N records"` total.
- **Expected Behavior:**
  - Extend `ErasurePreviewResponse` in `web/src/lib/contributors-api.ts` with `breakdown` and surface the per-category counts in `InitiateErasureModal` before administrators proceed to confirmation.

---

## Bug 7: `audit_log` entry records pre-Redis/pre-enqueue counts instead of post-commit outcomes

- **Severity:** Low (Audit Trail Completeness)
- **Status:** Fixed (`record_audit_event` moved to the end of `_execute_post_commit_work` so `AuditLog.payload_after` captures exact post-commit `redis_entries_trimmed`, `reembed_jobs_queued`, and `salt_destruction_queued`)
- **Locations:**
  - `backend/app/compliance/service.py` (`_run_db_erasure_step`, lines 572–597; `_execute_post_commit_work`, lines 625–668)
- **Observed Behavior:**
  - `record_audit_event` runs inside `_run_db_erasure_step` before `_execute_post_commit_work` trims Redis streams and pushes `QUEUE_HIGH` retry / ADR re-embed jobs.
  - As a result, `AuditLog.payload_after` never includes `redis_entries_trimmed`, logs `"reembed_jobs_pending"` rather than actual `reembed_jobs_queued`, and records `"salt_destruction_queued": bool(retry_items)` optimistically even if Redis enqueueing subsequently fails (lines 650–651).
- **Expected Behavior:**
  - Record an audit update (or emit a follow-up audit entry) after `_execute_post_commit_work` completes so `audit_log` reflects actual `redis_entries_trimmed`, `salt_destruction_queued`, and `reembed_jobs_queued` outcomes.
