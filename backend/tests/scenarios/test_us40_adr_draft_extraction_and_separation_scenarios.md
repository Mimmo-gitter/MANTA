# US-40: Git ADR Markdown Draft Extraction, `adr_sources` RLS & Strict Separation from `anonymized_adrs` Scenarios

**Task:** `SCRUM-565` (`TASK-314-3`: Write scenarios & pytest tests confirming draft extraction & strict separation from `anonymized_adrs`)  
**Parent Story:** `SCRUM-514` (`STORY-314` — `US-40`: Privacy-Preserving Git ADR Extraction)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.50 SP (`1h 00m` / `60m`)  
**Target Modules:** [`backend/app/adr/extraction.py`](../../app/adr/extraction.py), [`backend/app/db/models/models.py`](../../app/db/models/models.py)  
**Authoritative Pytest Suites:** [`backend/tests/test_adr_draft_extraction_and_separation.py`](../test_adr_draft_extraction_and_separation.py), [`backend/tests/test_adr_sources_schema.py`](../test_adr_sources_schema.py)

---

## 1. Objective & Scope

Validate that MANTA's Git ADR extraction pipeline (`fetch_adr_files_from_github` + `store_extracted_adrs`):
1. Discovers and extracts only `docs/adr/<name>.md` files (ignoring `README.md`, `template.md`, nested subdirectories, and non-ADR files).
2. Stores raw Markdown, `file_path`, `commit_sha`, and `content_hash` exclusively in **`adr_sources`**.
3. Creates a linked **`draft`** row in **`anonymized_adrs`** retaining only metadata (`source_repository_id`, `source_commit_sha`, `source_content_hash`, neutral `Draft ADR <hash[:8]>` title, `status="draft"`, `sanitization_verified=False`) while storing **zero** raw source text or file paths.
4. Enforces **idempotency** on unchanged `content_hash` and **PostgreSQL `FORCE ROW LEVEL SECURITY`** isolation on `adr_sources` and `anonymized_adrs` across tenants.

---

## 2. QA Verification Scenarios

### Scenario 1: Git ADR Markdown Draft Extraction & Strict Separation
- **Given:** A Git repository containing `docs/adr/001-acme-secret-migration.md` with raw PII/secrets (`10.240.12.4`, `Acme Corp`, `sk-live-...`) in the Markdown heading and body.
- **When:** `store_extracted_adrs` persists the extracted file for Tenant A.
- **Expected Result:**
  - `adr_sources` receives 1 row containing the exact `raw_markdown`, `file_path="docs/adr/001-acme-secret-migration.md"`, `commit_sha`, and SHA-256 `content_hash`.
  - `anonymized_adrs` receives 1 row with `status="draft"`, `sanitization_verified=False`, `decision_summary=None`, `architecture_pattern=None`, `title="Draft ADR <hash[:8]>"`, and matching `source_repository_id`, `source_commit_sha`, and `source_content_hash`.
  - `anonymized_adrs` contains **zero** raw Markdown text, **zero** PII/secret tokens, and **zero** file paths (`file_path` / `raw_markdown` columns do not exist on `AnonymizedADR`).

### Scenario 2: Idempotent Re-Extraction & Modification Handling
- **Given:** An already extracted ADR in `adr_sources` and `anonymized_adrs`.
- **When:**
  1. `store_extracted_adrs` runs again with the exact same `content_hash`.
  2. `store_extracted_adrs` runs with modified Markdown on a `rejected`/`pending_review` ADR vs an `approved` ADR.
- **Expected Result:**
  1. Reports `unchanged=1, created=0, updated=0` and creates no duplicate rows.
  2. Modified non-approved ADR updates `adr_sources` and resets `anonymized_adrs` back to `status="draft"`, `decision_summary=None`, `sanitization_verified=False`; modified `approved` ADR is skipped (`unchanged=1`).

### Scenario 3: `FORCE ROW LEVEL SECURITY` Tenant Isolation on `adr_sources` & `anonymized_adrs`
- **Given:** Tenant A has extracted ADR rows in `adr_sources` and `anonymized_adrs`.
- **When:** Tenant B queries `adr_sources` and `anonymized_adrs` inside `get_tenant_db_context(tenant_b)` (`app.current_tenant_id = tenant_b`).
- **Expected Result:**
  - PostgreSQL RLS yields **0 rows** for Tenant B on both `adr_sources` and `anonymized_adrs`.

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Pytest Verification |
| --- | --- | --- |
| Git ADR Markdown draft extraction & metadata retention | Scenario 1, 2 | `test_store_extracted_adrs_creates_draft_with_strict_separation`, `test_store_extracted_adrs_idempotency_and_update_resets_draft` |
| `anonymized_adrs` stores zero raw source text or file paths | Scenario 1 | `test_store_extracted_adrs_creates_draft_with_strict_separation`, `test_adr_sources_and_anonymized_adrs_model_separation` |
| RLS isolation on `adr_sources` | Scenario 3 | `test_live_pg_draft_extraction_separation_and_adr_sources_rls`, `test_adr_sources_force_rls_and_cross_tenant_isolation` |
