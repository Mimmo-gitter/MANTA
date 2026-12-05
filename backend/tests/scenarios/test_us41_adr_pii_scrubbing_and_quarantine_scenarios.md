# US-41: ADR PII/Secret Scrubbing, `ADRSanitizationLog` Counts & Fail-Closed Scanner Quarantine Scenarios

**Task:** `SCRUM-569` (`TASK-315-3`: Write scenarios & pytest tests covering all 4 PII/secret categories, report counts & scanner quarantine)  
**Parent Story:** `SCRUM-515` (`STORY-315` — `US-41`: Presidio PII & Secret Scrubbing)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Modules:** [`backend/app/adr/scrubber.py`](../../app/adr/scrubber.py), [`backend/app/adr/service.py`](../../app/adr/service.py)  
**Authoritative Pytest Suites:** [`backend/tests/test_adr_pii_scrubbing_and_quarantine.py`](../test_adr_pii_scrubbing_and_quarantine.py), [`backend/tests/test_adr_scrubbing_and_generalization.py`](../test_adr_scrubbing_and_generalization.py)

---

## 1. Objective & Scope

Validate that MANTA's ADR scrubbing pipeline (`ADRScrubber` + `scrub_adr_source`):
1. Redacts all **4 PII/secret categories** (`EMAIL`, `IP_ADDRESS`, `API_TOKEN`, `COMPANY_NAME`) with deterministic typed placeholders:
   - `[REDACTED_EMAIL]`
   - `[REDACTED_IP_ADDRESS]`
   - `[REDACTED_API_TOKEN]`
   - `[REDACTED_COMPANY_NAME]`
2. Detects emails, IPv4/IPv6 addresses, GitHub tokens (`ghp_...`, `github_pat_...`), API keys, high-entropy strings, and tenant-configured deny-list terms (literal & regex).
3. Persists accurate per-category and total redaction counts in `ADRSanitizationLog.presidio_entities_scrubbed` while keeping `raw_input_snippet` free of unredacted secrets.
4. Preserves non-sensitive architectural prose, software version numbers (e.g., `PostgreSQL 16.2`, `Redis v7.2.1`), and 40-character Git commit SHAs.
5. Enforces **fail-closed quarantine**: any scanner failure or missing/empty `ADRSource` transitions `AnonymizedADR.status` to `"quarantined"`, clears `decision_summary` and vector embeddings, sets `sanitization_verified = False`, and records an `ADRSanitizationLog` row with `raw_input_snippet = None` and zero counts.

---

## 2. QA Verification Scenarios

### Scenario 1: All 4 PII/Secret Categories Redacted with Typed Placeholders & Non-Sensitive Text Preserved
- **Given:** Raw ADR Markdown containing:
  - `EMAIL`: `oncall@acme-corp.example`, `secops@acme-corp.example`
  - `IP_ADDRESS`: IPv4 `10.42.8.15` and IPv6 `2001:db8::42`
  - `API_TOKEN`: GitHub token (`ghp_...` / `github_pat_...`), provider key (`sk-live-...`), and high-entropy secret (`token=...`)
  - `COMPANY_NAME`: Tenant deny-list terms and regex matches (e.g., `Acme Financial Corp.`, `Project Falcon`, `PROJ-4096`)
  - Non-sensitive architectural prose, software versions (`PostgreSQL 16.2`, `Redis v7.2.1`), and a 40-character Git commit SHA.
- **When:** `ADRScrubber.scrub_text(...)` processes the raw Markdown.
- **Expected Result:**
  - All 4 placeholders (`[REDACTED_EMAIL]`, `[REDACTED_IP_ADDRESS]`, `[REDACTED_API_TOKEN]`, `[REDACTED_COMPANY_NAME]`) appear in `scrubbed_text`.
  - None of the original emails, IPs, tokens, or deny-list terms remain in `scrubbed_text`.
  - Non-sensitive architectural prose, software version numbers, and the 40-char commit SHA are preserved intact.

### Scenario 2: `ADRSanitizationLog` Per-Category Counts & Scrubbed Snippet Persistence
- **Given:** A tenant with a configured `adr_deny_list`, a draft `AnonymizedADR`, and an `ADRSource` containing sensitive data in both title and body.
- **When:** `scrub_adr_source(db, tenant_id=..., adr_id=...)` executes with `persist_log=True`.
- **Expected Result:**
  - `outcome.quarantined` is `False`.
  - An `ADRSanitizationLog` row is written with `presidio_entities_scrubbed` containing exact per-category counts (`EMAIL`, `IP_ADDRESS`, `API_TOKEN`, `COMPANY_NAME`) and `total_redactions == sum(counts.values())`.
  - `extract_redaction_summary(log.presidio_entities_scrubbed)` matches `outcome.total_redactions` and `outcome.counts`.
  - `log.raw_input_snippet` and `log.solution_architect_diff_payload` contain only scrubbed text and zero raw secrets.

### Scenario 3: Fail-Closed Quarantine on Simulated Scanner Failure
- **Given:** An `ADRScrubber` whose Presidio `AnalyzerEngine.analyze(...)` raises an unexpected exception (e.g., `RuntimeError("simulated presidio engine crash")`).
- **When:** `scrub_adr_source(db, tenant_id=..., adr_id=...)` runs against a draft `AnonymizedADR` (even if pre-populated with stale summary/embeddings).
- **Expected Result:**
  - `outcome.quarantined` is `True`, `outcome.scrubbed_title` is `None`, `outcome.scrubbed_markdown` is `None`, and `outcome.total_redactions == 0`.
  - `AnonymizedADR.status == "quarantined"`, `sanitization_verified is False`, `decision_summary is None`, `embedding_384 is None`, and `embedding_1536 is None`.
  - `ADRSanitizationLog` is written with `raw_input_snippet = None`, zero counts for all 4 categories, and `solution_architect_diff_payload` recording `status = "quarantined"`, `stage = "presidio_scrub"`, and `error_type = "ADRScannerFailureError"`.

### Scenario 4: Fail-Closed Quarantine on Missing or Empty `ADRSource`
- **Given:** An `AnonymizedADR` with either no `ADRSource` row or an empty/whitespace-only `raw_markdown`.
- **When:** `scrub_adr_source(db, tenant_id=..., adr_id=...)` executes.
- **Expected Result:**
  - `outcome.quarantined` is `True` and `AnonymizedADR.status == "quarantined"`.
  - `ADRSanitizationLog` records `raw_input_snippet = None`, zero counts, `stage = "source_lookup"`, and `error_type = "MissingADRSourceError"`.
