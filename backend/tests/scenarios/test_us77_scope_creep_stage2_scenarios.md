# US-77: Scope Creep Stage-2 Semantic Verification & Alerting BDD Scenarios

**Task:** `SCRUM-630` (`TASK-410-0`: Sprint 4 BDD scenarios)  
**Related Stories:** `US-60` (Stage-1 Lexical Diff), `US-77` (Stage-2 Scope Creep Semantic Verification & Alerting)  
**Target Modules:** [`backend/app/scope_creep/lexical_diff.py`](../../app/scope_creep/lexical_diff.py), [`backend/app/jira/service.py`](../../app/jira/service.py)

---

## 1. Objective & Scope

Validate the two-stage Acceptance Criteria (AC) scope-creep pipeline from Jira webhook ingestion (`jira:issue_updated`) through Stage-1 lexical filtering, Stage-2 semantic verification, alert dispatch, and tenant isolation:
1. **Cosmetic Suppression:** Stage-1 filters cosmetic AC edits so zero unnecessary LLM calls are triggered.
2. **Stage-2 Semantic Escalation:** Real constraint/scope changes (`polarity`, `modal_shift`, `numeric`, `volume_expansion`) trigger Stage-2 verification and emit `POSSIBLE_SCOPE_CHANGE` alerts for `PROJECT_MANAGER` / `SCRUM_MASTER`.
3. **Policy & Tenant Isolation:** `local_only` tenants never call external WAN LLMs during Stage-2 verification, and alerts remain isolated under PostgreSQL RLS.

---

## 2. BDD Verification Scenarios

### Scenario 1: Cosmetic AC Edit Suppressed at Stage 1 (Zero LLM Calls)
- **Given:** A Jira Story in Tenant A has AC `"The auth service must lock accounts after 5 failed attempts."`
- **When:** A `jira:issue_updated` webhook reformats whitespace and converts `- ` bullets to `1. ` without changing constraints.
- **Expected Result:**
  - Stage-1 `compute_lexical_diff` returns `has_constraint_changes = False`.
  - Stage-2 LLM verifier is not invoked (`0` LLM calls); zero `POSSIBLE_SCOPE_CHANGE` alerts are emitted.

### Scenario 2: Polarity / SLA Change Triggers Stage-2 `POSSIBLE_SCOPE_CHANGE` Alert
- **Given:** A Jira Story AC `"Tokens must expire after 900 seconds and never skip signature checks."` is updated to `"Tokens may expire after 3600 seconds and can skip signature checks in dev."`
- **When:** Jira webhook ingestion runs Stage-1 -> Stage-2 verification.
- **Expected Result:**
  - Stage-1 persists a `RequirementChange` row (`polarity`, `modal_shift`, `numeric`).
  - Stage-2 confirms semantic scope creep and stages an outbox event for `POSSIBLE_SCOPE_CHANGE` Slack/push delivery.

### Scenario 3: `local_only` AI Policy Enforced During Stage-2 Verification
- **Given:** Tenant A is configured with `ai_processing_mode = 'local_only'`.
- **When:** Stage-2 semantic verification runs for a flagged `RequirementChange`.
- **Expected Result:**
  - Only the local AI client is permitted; any attempt to route to an external WAN endpoint raises `LocalOnlyPolicyViolationError`.

### Scenario 4: Cross-Tenant RLS Containment on `requirement_changes` & Alerts
- **Given:** Tenant A and Tenant B both have Jira Stories with AC changes.
- **When:** Tenant B queries `requirement_changes` or receives scope-creep alerts.
- **Expected Result:**
  - PostgreSQL `FORCE ROW LEVEL SECURITY` restricts Tenant B to Tenant B's own `requirement_changes` and alerts.
