# Bug Report — TASK-425-3 (SCRUM-688 / STORY-425 — DISC-002)

**Date:** 2026-12-20  
**Branch:** `feature/SCRUM-688_e_pytest_(5s_Discord_Embed_Slack+Discord_fan-out,_dedup,_50007_fallback,_403)` (branched from `mobile` @ `c66d4b3`)  
**Parent Story:** `SCRUM-685` (`STORY-425 — DISC-002`)  
**Context:** Verified backend `pytest tests/test_discord_alerts_and_nudge.py` (16/16 passed) and audited `mobile/` Kotlin unit and Compose tests for mobile Discord nudge coverage on the `mobile` branch.

---

## Verification Summary

| Component | Status | Evidence |
|---|---|---|
| Backend `pytest tests/test_discord_alerts_and_nudge.py -v` | **PASS (16/16)** | Passed in 10.29s; covers 5-event parity (`VERIFICATION_FAILED`, `POSSIBLE_SCOPE_CHANGE`, etc.), `<5s` 429/503 retry, permanent 403, parallel Slack+FCM+Discord fan-out, dedup, `/nudge-discord` DM & `50007` fallback, `422` unmapped, `403` Developer RBAC. |
| Android Discord Nudge implementation (`mobile` @ `c66d4b3`) | **PRESENT** | `DiscordMappingsApiService.kt`, `NudgeDiscordModels.kt`, `PullRequestApiService.nudgeDiscord`, `PullRequestRepository.nudgeDiscord`/`fetchDiscordMappings`, `ActionsViewModel` (`NudgeProvider.Discord`), `NudgeBiometricSheet.kt`, `ActionsScreen.kt`. |
| Android Kotlin unit & Compose tests for Discord nudge | **MISSING (Blocks AC)** | Fake `PullRequestApiService` stubs implement `nudgeDiscord`, but **0 test functions** actually exercise `nudgeDiscord`, `NudgeProvider.Discord`, `fetchDiscordMappings`, or Discord UI selection in `NudgeBiometricSheet` / `ActionsScreen`. |

---

## Bug 1: Zero Kotlin unit or Compose tests actually exercise mobile Discord nudge

- **Severity:** High (Blocks `TASK-425-3` Acceptance Criteria)
- **Location:**
  - `mobile/app/src/test/java/com/manta/mobile/features/actions/PullRequestRepositoryTest.kt`
  - `mobile/app/src/test/java/com/manta/mobile/features/actions/ActionsViewModelTest.kt`
  - `mobile/app/src/test/java/com/manta/mobile/features/actions/OneTapMitigationComposeTest.kt`
- **Observed Behavior:**
  - While production Discord nudge (`NudgeProvider.Discord`, `nudgeDiscord`, `fetchDiscordMappings`) is implemented on `mobile`, the test files only define `override suspend fun nudgeDiscord(...)` inside fake `PullRequestApiService` classes so the tests compile.
  - None of the test functions in `PullRequestRepositoryTest.kt`, `ActionsViewModelTest.kt`, or `OneTapMitigationComposeTest.kt` call `nudgeDiscord`, pass `NudgeProvider.Discord`, test `fetchDiscordMappings`, verify `channel_mention` (`50007` fallback) messaging, or test selecting **Discord** in `NudgeBiometricSheet` / `ActionsScreen` Compose UI.
- **Expected Behavior:**
  - Add Kotlin unit and Compose UI tests verifying `PullRequestRepository.nudgeDiscord` (DM + `channel_mention` + `422` unmapped), `fetchDiscordMappings`, `ActionsViewModel` dispatch with `NudgeProvider.Discord`, and Compose UI provider switching / dispatch for Discord nudge.

---

## Bug 2: `test_discord_alerts_and_nudge.py` never tests `discord_alerts.handle_discord_alert()` directly

- **Severity:** Low (Backend Test Coverage Gap)
- **Location:** `backend/tests/test_discord_alerts_and_nudge.py` (lines 304–384) and `backend/app/notifications/discord_alerts.py` (lines 252–313)
- **Observed Behavior:**
  - `test_parallel_fanout_executes_concurrently_and_serializes_session` and `test_partial_failure_retry_and_outbox_redelivery_dedup` monkeypatch `dispatcher.handle_discord_alert` with fakes, and `test_discord_embed_retries_429_and_503_within_5s` / `test_discord_permanent_error_is_not_retried` call `post_discord_embed` directly.
  - `discord_alerts.handle_discord_alert()` itself (project lookup, `discord_channel_id` check -> `"no_channel"`, bot token lookup -> `"no_token"`, and catching `DiscordPermanentError` -> `"permanent_failure"`) has no direct unit test in `test_discord_alerts_and_nudge.py`.
- **Expected Behavior:**
  - Add unit tests calling `discord_alerts.handle_discord_alert()` for `"sent"`, `"no_channel"`, `"no_token"`, and `"permanent_failure"` outcomes.
