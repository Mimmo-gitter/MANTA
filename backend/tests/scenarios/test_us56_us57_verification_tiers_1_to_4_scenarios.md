# US-56 / US-57: Verification Tiers 1–4 BDD Test Scenarios

**Task:** `SCRUM-630` (`TASK-410-0`: Build sample Python authentication service testbed fixture & Sprint 4 BDD scenarios)  
**Parent Story:** `SCRUM-629` (`STORY-410` — `US-56`: Multi-Tier Automated Verification Pipeline)  
**Fixture Under Test:** [`backend/tests/fixtures/auth_service_sample/`](../fixtures/auth_service_sample/)  
**Target Modules:** [`backend/app/verification/`](../../app/verification/)

---

## 1. Objective & Scope

Validate the 4-tier verification pipeline against the reusable `auth_service_sample` testbed (`AuthenticationService`, `token_service`, `ApiGatewayMiddleware`, `SessionRefreshWorker`, `AdminAuditCaller`):
1. **Tier 1 (Static Gates):** AST syntax validation, `ruff` lint/format, and `mypy` type checking reject syntax errors or unsafe constructs before sandbox execution.
2. **Tier 2 (Sandboxed Unit & Regression Execution):** Executes `test_unit_auth.py` and `test_regression_auth.py` inside a network-isolated (`--network=none`), seccomp-confined, non-root sandbox container with strict CPU/memory/timeout limits.
3. **Tier 3 (SCIP Caller & Interface Integration Verification):** Validates `test_integration_auth.py` and verifies that all SCIP callers (`ApiGatewayMiddleware.authorize_request`, `SessionRefreshWorker.rotate_token`, `AdminAuditCaller.unlock_user_as_admin`) remain contract-compatible after refactoring.
4. **Tier 4 (Verdict & Fail-Closed Promotion Gate):** Aggregates Tier 1–3 outcomes into a deterministic verdict (`PASSED`, `FAILED`, or `INFRA_ERROR`), blocking promotion whenever any tier fails or times out.

---

## 2. BDD Verification Scenarios

### Scenario 1: Tier 1 Static Gate Blocks Syntax & Lint Violations
- **Given:** A candidate refactoring patch on `auth_service_sample/token_service.py` introduces an invalid Python syntax token or unused/unsafe import.
- **When:** Tier 1 static gates (`ast.parse`, `ruff check`, `mypy`) execute.
- **Expected Result:**
  - Tier 1 fails fast with a structured static-gate error.
  - Tier 2 sandbox container is not launched; final verdict is `FAILED`.

### Scenario 2: Tier 2 Sandboxed Unit & Regression Execution Passes on Clean Patch
- **Given:** `auth_service_sample` passes Tier 1 and is mounted read-only into the pinned sandbox image (`--network=none`, seccomp profile enforced, non-root UID).
- **When:** Tier 2 executes `pytest tests/test_unit_auth.py tests/test_regression_auth.py`.
- **Expected Result:**
  - All unit and regression tests pass with exit code `0`.
  - Outbound network attempts inside the sandbox fail closed.

### Scenario 3: Tier 3 Caller & Interface Integration Contract Check
- **Given:** A candidate refactoring changes `verify_access_token` or `AuthenticationService.refresh_session` signature, breaking `ApiGatewayMiddleware` or `SessionRefreshWorker`.
- **When:** Tier 3 runs `pytest tests/test_integration_auth.py` and SCIP caller contract checks.
- **Expected Result:**
  - Tier 3 detects the caller contract breakage and reports `FAILED` with the failing caller test details.

### Scenario 4: Tier 4 Timeout / Infra Failure Fails Closed (`INFRA_ERROR`)
- **Given:** A candidate test suite enters an infinite loop or the sandbox runtime returns a non-test infrastructure error.
- **When:** The verification runner hits the configured timeout or container runtime failure.
- **Expected Result:**
  - The container is terminated and removed cleanly.
  - Verdict is recorded as `INFRA_ERROR` (never promoted as `PASSED`).
