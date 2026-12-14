# Bug Report — TASK-420-2 (SCRUM-668 / SCRUM-666)

**Date:** 2026-12-14  
**Branch:** `feature/SCRUM-668_scenarios_&_Kotlin_unit/Compose_tests_for_mobile_ADR_diff_review` (merged with `origin/mobile`)  
**Context:** Discovered while running `.\gradlew.bat testDevDebugUnitTest` after merging `origin/mobile` for `TASK-420-2`.

---

## Bug 1: `OneTapMitigationComposeTest` had stale `api.services` imports on `origin/mobile` (Fixed locally)

- **Severity:** Medium (Build / Test Compilation Breakage)
- **Location:** `mobile/app/src/test/java/com/manta/mobile/features/actions/OneTapMitigationComposeTest.kt` (lines 23, 26)
- **Observed Behavior:**
  - Commit `3234fb7` on `origin/mobile` relocated `PullRequestApiService` and `SlackMappingsApiService` to `com.manta.mobile.core.network.api.services.*`, but `OneTapMitigationComposeTest.kt` still imported them from `com.manta.mobile.core.network.*`, causing `compileDevDebugUnitTestKotlin` to fail with `Unresolved reference`.
- **Resolution:** Updated the two imports in `OneTapMitigationComposeTest.kt` to `com.manta.mobile.core.network.api.services.*`.

---

## Bug 2: Two pre-existing `OneTapMitigationComposeTest` tests fail after `ActionsScreen` refactor on `origin/mobile`

- **Severity:** Medium (Pre-existing Unit/Compose Test Regression on `origin/mobile`)
- **Location:** `mobile/app/src/test/java/com/manta/mobile/features/actions/OneTapMitigationComposeTest.kt` (lines 200, 281)
- **Failing Tests:**
  - `OneTapMitigationComposeTest.realActionsScreen_nudgeDispatch_surfacesUnmappedHandleErrorFromViewModel` (`AssertionError` at line 200)
  - `OneTapMitigationComposeTest.realActionsScreen_nudgeDispatch_succeedsAndRemovesResolvedPr` (`AssertionError: expected:<pr-success-402> but was:<null>` at line 281)
- **Observed Behavior:**
  - Running `.\gradlew.bat testDevDebugUnitTest` completes 89 tests with 87 passing (including all 12 ADR tests in `AdrApprovalViewModelTest` and `AdrDiffAndBiometricComposeTest`) and these 2 pre-existing `OneTapMitigationComposeTest` assertions failing.
- **Expected Behavior:**
  - Update `OneTapMitigationComposeTest` or `ActionsScreen` nudge dispatch wiring so `nudgeSlack` is invoked as expected.
