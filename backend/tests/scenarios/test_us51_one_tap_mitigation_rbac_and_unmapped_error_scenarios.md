# US-51: One-Tap Reviewer Mitigation RBAC (`HTTP 403`), GitHub/Slack API & Unmapped User Error Scenarios

**Task:** `SCRUM-559` (`TASK-312-3`: Write scenarios, pytest HTTP 403 RBAC tests & Kotlin Compose tests for one-tap mitigation & unmapped error)  
**Parent Story:** `SCRUM-512` (`STORY-312` — `US-51`: Mobile One-Tap Stale PR Mitigation)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Modules:** [`backend/app/pull_requests/router.py`](../../app/pull_requests/router.py), [`backend/app/pull_requests/service.py`](../../app/pull_requests/service.py), [`mobile/app/src/main/java/com/manta/mobile/features/actions/ActionsScreen.kt`](../../../mobile/app/src/main/java/com/manta/mobile/features/actions/ActionsScreen.kt)  
**Authoritative Test Suites:** [`backend/tests/test_pr_mitigation_rbac_and_unmapped_error.py`](../test_pr_mitigation_rbac_and_unmapped_error.py), [`mobile/app/src/test/java/com/manta/mobile/features/actions/OneTapMitigationComposeTest.kt`](../../../mobile/app/src/test/java/com/manta/mobile/features/actions/OneTapMitigationComposeTest.kt)

---

## 1. Objective & Scope

Validate end-to-end RBAC, external API invocation, unmapped-user error handling, and mobile biometric gating for one-tap PR reviewer mitigation:
1. **`HTTP 403 Forbidden` RBAC:** `DEVELOPER` tokens are rejected with `403` on both `POST /api/v1/pull-requests/{pr_id}/reassign-reviewer` and `POST /api/v1/pull-requests/{pr_id}/nudge-slack`.
2. **Authorized GitHub & Slack API Invocation:** `SCRUM_MASTER`, `DELIVERY_DIRECTOR`, and `TENANT_ADMIN` invoke GitHub requested-reviewers (`reassign-reviewer`) and Slack `chat.postMessage` (`nudge-slack`).
3. **Graceful Unmapped-User Error (`HTTP 422`):** Nudging an unmapped GitHub login returns `422` with `detail.code == "GITHUB_HANDLE_UNMAPPED"`, `detail.github_login`, and `"No Slack message was sent."`, making **0** Slack API calls.
4. **Android `BiometricPrompt` Gate & Compose UI:** One-tap mitigation requires biometric confirmation and surfaces a clear error banner when `GITHUB_HANDLE_UNMAPPED` is returned.

---

## 2. QA Verification Scenarios

### Scenario 1: `DEVELOPER` Receives `HTTP 403` Across Both Mitigation Endpoints
- **Given:** An authenticated `DEVELOPER` RS256 JWT.
- **When:** Sending `POST /api/v1/pull-requests/{pr_id}/reassign-reviewer` and `POST /api/v1/pull-requests/{pr_id}/nudge-slack`.
- **Expected Result:** Both requests return `HTTP 403 Forbidden` before any DB/GitHub/Slack operation runs.

### Scenario 2: Authorized Reviewer Reassignment & Slack Nudge
- **Given:** An authenticated `SCRUM_MASTER` / `DELIVERY_DIRECTOR` / `TENANT_ADMIN` JWT, a linked GitHub integration, and a mapped Slack reviewer.
- **When:** Calling `reassign-reviewer` and `nudge-slack`.
- **Expected Result:**
  - `reassign-reviewer` returns `HTTP 200` and invokes GitHub's requested-reviewers API.
  - `nudge-slack` returns `HTTP 200` with `delivered: true` and invokes Slack `chat.postMessage`.

### Scenario 3: Graceful Unmapped GitHub Handle Error (`HTTP 422`)
- **Given:** A GitHub handle (`octocat`) with no `SlackUserMapping` row.
- **When:** Calling `POST /api/v1/pull-requests/{pr_id}/nudge-slack`.
- **Expected Result:**
  - Returns `HTTP 422` with `detail.code == "GITHUB_HANDLE_UNMAPPED"`, `detail.github_login == "octocat"`, and `"No Slack message was sent."`.
  - Zero outbound Slack HTTP calls occur.

### Scenario 4: Android `BiometricPrompt`-Gated One-Tap Mitigation & Unmapped Error UI
- **Given:** The mobile `ActionsScreen` and `BiometricUnlockScreen` gate states.
- **When:** A user triggers a one-tap mitigation action, completes biometric verification, and receives `GITHUB_HANDLE_UNMAPPED`.
- **Expected Result:**
  - Biometric gate transitions `Ready -> Success` before dispatching the action.
  - The unmapped-handle error message is displayed cleanly without crashing.
