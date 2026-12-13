# US-66: GDPR Article 17 Contributor Erasure & Downstream Purge BDD Scenarios

**Task:** `SCRUM-630` (`TASK-410-0`: Sprint 4 BDD scenarios)  
**Related Story:** `US-66` / `SCRUM-655` (GDPR Article 17 Erasure)  
**Target Modules:** [`backend/app/compliance/`](../../app/compliance/), [`backend/tests/test_scrum655_gdpr_erasure.py`](../test_scrum655_gdpr_erasure.py)

---

## 1. Objective & Scope

Validate end-to-end GDPR Article 17 ("Right to Erasure") compliance:
1. **Strict RBAC (`ANONYMIZE_CONTRIBUTOR`):** Only `TENANT_ADMIN` may invoke contributor erasure; all other 8 roles receive HTTP `403 Forbidden`.
2. **Cryptographic Erasure & PII Scrubbing:** Destroying the contributor's per-contributor pseudonym salt via KMS/vault irreversibly unlinks historical pseudonymized telemetry and replaces PII with `DELETED_SENTINEL` across `contributors`, `github_slack_mappings`, and `github_discord_mappings`.
3. **Downstream Purge & Auditability:** Triggers downstream ADR re-embedding/purge jobs, fails closed on KMS unavailability, and records an immutable `AuditLog` entry without leaking erased PII.

---

## 2. BDD Verification Scenarios

### Scenario 1: RBAC Enforcement (`TENANT_ADMIN` Allowed, Non-Admins Denied)
- **Given:** A contributor exists in Tenant A, and callers hold `DEVELOPER`, `QA_ENGINEER`, `DEVOPS_ENGINEER`, `SOLUTION_ARCHITECT`, or `TENANT_ADMIN` roles.
- **When:** Each caller sends an erasure request for the contributor.
- **Expected Result:**
  - All non-`TENANT_ADMIN` roles receive HTTP `403 Forbidden`.
  - `TENANT_ADMIN` within Tenant A succeeds; cross-tenant `TENANT_ADMIN` (Tenant B) is blocked by RLS (`404` / zero rows affected).

### Scenario 2: Salt Destruction & `DELETED_SENTINEL` Replacement
- **Given:** Contributor `alice@acme.com` has a `ContributorPseudonymSalt` and linked Slack/Discord mappings in Tenant A.
- **When:** `TENANT_ADMIN` executes GDPR Article 17 erasure.
- **Expected Result:**
  - `ContributorPseudonymSalt` is destroyed (`COMPLIANCE_DESTROY_SALT_JOB_TYPE` / KMS purge).
  - Contributor identity fields and Slack/Discord mapping identifiers are replaced with `DELETED_SENTINEL`.
  - Downstream ADR re-embedding/purge job (`ADR_REEMBED_JOB_TYPE`) is enqueued on `arq:queue:high`.

### Scenario 3: Fail-Closed on KMS / Vault Unavailability
- **Given:** The KMS/vault service raises `KMSUnavailableError` during salt destruction.
- **When:** Erasure is attempted.
- **Expected Result:**
  - The operation fails closed without leaving partial/inconsistent erasure state, and logs the failed compliance audit attempt.

### Scenario 4: Immutable Audit Log Without Erased PII
- **Given:** Erasure completes for a contributor in Tenant A.
- **When:** `TENANT_ADMIN` inspects `/api/v1/audit-log`.
- **Expected Result:**
  - An audit event records the erasure action, actor, timestamp, and `DELETED_SENTINEL` reference, with zero raw email/name PII retained in `payload_after`.
