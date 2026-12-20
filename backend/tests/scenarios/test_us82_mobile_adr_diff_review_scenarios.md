# US-82: Mobile ADR Diff Review, Biometric Approval & HTTP 403 RBAC Scenarios

**Task:** `SCRUM-668` (`TASK-420-2`: Write scenarios & Kotlin unit/Compose tests for mobile ADR diff review, biometric approval & HTTP 403 guard)  
**Parent Story:** `SCRUM-666` (`STORY-420` — `US-82`: Mobile ADR Diff Review & Biometric Approval)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Modules:** [`AdrApiService.kt`](../../../mobile/app/src/main/java/com/manta/mobile/core/network/api/services/AdrApiService.kt), [`AdrRepository.kt`](../../../mobile/app/src/main/java/com/manta/mobile/features/adr/AdrRepository.kt), [`AdrApprovalViewModel.kt`](../../../mobile/app/src/main/java/com/manta/mobile/features/adr/AdrApprovalViewModel.kt), [`AdrDiffSheet.kt`](../../../mobile/app/src/main/java/com/manta/mobile/ui/sheets/adrs/AdrDiffSheet.kt), [`AdrBiometricSheet.kt`](../../../mobile/app/src/main/java/com/manta/mobile/ui/sheets/adrs/AdrBiometricSheet.kt)  
**Authoritative Test Suites:** [`AdrApprovalViewModelTest.kt`](../../../mobile/app/src/test/java/com/manta/mobile/features/adr/AdrApprovalViewModelTest.kt), [`AdrDiffAndBiometricComposeTest.kt`](../../../mobile/app/src/test/java/com/manta/mobile/features/adr/AdrDiffAndBiometricComposeTest.kt)

---

## 1. Objective & Scope

Validate that the MANTA Android client's ADR diff review workflow:
1. Fetches and renders the **raw vs. Presidio-sanitized ADR diff** (`GET /api/v1/adrs/{adr_id}/diff`), including redaction counts, diff lines (`added` / `removed` / `context`), and decision summary.
2. Enforces **biometric confirmation** (`BiometricPromptManager` + `AdrBiometricSheet`) before executing `POST /api/v1/adrs/{adr_id}/approve` or `POST /api/v1/adrs/{adr_id}/reject`, refreshing the queue on success and never invoking mutation APIs when biometric confirmation is cancelled or fails.
3. Enforces **HTTP 403 RBAC rejection** for `DEVELOPER` accounts (`AdrForbiddenException` -> `AdrUiState.Forbidden` on queue load and `AdrDiffUiState.Error` with `403 Access Denied` on diff/action endpoints).

---

## 2. QA Verification Scenarios

### Scenario 1: ADR Diff Rendering (Raw vs. Sanitized)
- **Given:** An authenticated `SOLUTION_ARCHITECT` or `TENANT_ADMIN` opens an ADR in `AdrDiffSheet`.
- **When:** `GET /api/v1/adrs/{adr_id}/diff` returns `title`, `architecturePattern`, `redactionCount`, and `diffLines` (`removed`, `added`, `context`).
- **Expected Result:**
  - `AdrApprovalViewModel.diffState` transitions to `AdrDiffUiState.Success`.
  - `AdrDiffSheet` renders `"ADR GOVERNANCE DIFF VIEWER"`, the redaction badge (`🔒 N Redactions`), `- ` removed raw lines, `+ ` added sanitized lines, and `"Approve ADR"` / `"Reject ADR"` action buttons.

### Scenario 2: Biometric-Confirmed Approve Transition
- **Given:** An authorized reviewer taps **Approve ADR** in `AdrDiffSheet`, enters optional rationale in `AdrBiometricSheet`, and taps **Authorize & Approve ADR**.
- **When:** `BiometricPromptManager` succeeds and calls `AdrApprovalViewModel.executePendingActionOnBiometricSuccess()`.
- **Expected Result:**
  - `AdrRepository.approveAdr` calls `POST /api/v1/adrs/{adr_id}/approve` with `sanitizationConfirmed = true` and the rationale.
  - Queue refreshes (`loadQueue()`) and emits an approval confirmation message.
  - If biometric confirmation is not completed, `approveAdr` is never called.

### Scenario 3: Biometric-Confirmed Reject Transition
- **Given:** An authorized reviewer taps **Reject ADR**, enters a rejection rationale in `AdrBiometricSheet`, and taps **Authorize & Reject ADR**.
- **When:** `BiometricPromptManager` succeeds and calls `AdrApprovalViewModel.executePendingActionOnBiometricSuccess()`.
- **Expected Result:**
  - `AdrRepository.rejectAdr` calls `POST /api/v1/adrs/{adr_id}/reject` with the rationale.
  - Queue refreshes (`loadQueue()`) and emits a rejection/quarantine confirmation message.

### Scenario 4: HTTP 403 Rejection for Developer Accounts
- **Given:** A `DEVELOPER` account attempts to load the ADR queue, inspect an ADR diff, or approve/reject an ADR.
- **When:** The backend returns `HTTP 403 Forbidden`.
- **Expected Result:**
  - `AdrRepository` maps `HTTP 403` to `AdrForbiddenException`.
  - `AdrApprovalViewModel` transitions `uiState` to `AdrUiState.Forbidden` for queue requests and `diffState` to `AdrDiffUiState.Error` containing `"403 Access Denied"` for diff requests.
  - `AdrDiffSheet` displays the `403 Access Denied` error message cleanly.

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Kotlin Test(s) |
| --- | --- | --- |
| Diff rendering (raw vs. sanitized) | Scenario 1 | `AdrApprovalViewModelTest.loadDiff_whenSuccessful_emitsDiffSuccessState`, `AdrDiffAndBiometricComposeTest.adrDiffSheet_rendersDiffLinesRedactionsAndActions` |
| Biometric-confirmed approve/reject transitions | Scenarios 2, 3 | `AdrApprovalViewModelTest.biometricAction_whenApproved_dispatchesApproveApiAndRefreshesQueue`, `AdrApprovalViewModelTest.biometricAction_whenRejected_dispatchesRejectApiWithRationaleAndRefreshesQueue`, `AdrApprovalViewModelTest.biometricNotConfirmed_neverDispatchesApproveOrRejectApi`, `AdrDiffAndBiometricComposeTest.adrBiometricSheet_approve_passesRationaleOnAuthorizeClick`, `AdrDiffAndBiometricComposeTest.adrBiometricSheet_reject_displaysQuarantineBadgeAndPassesRationale` |
| HTTP 403 rejection for Developer accounts | Scenario 4 | `AdrApprovalViewModelTest.loadQueue_whenHttp403Forbidden_emitsForbiddenUiState`, `AdrApprovalViewModelTest.loadDiff_whenHttp403Forbidden_emitsErrorWith403Message`, `AdrApprovalViewModelTest.approveAdr_whenHttp403Forbidden_returnsAdrForbiddenException`, `AdrDiffAndBiometricComposeTest.adrDiffSheet_renders403ErrorStateForDeveloperAccount` |
