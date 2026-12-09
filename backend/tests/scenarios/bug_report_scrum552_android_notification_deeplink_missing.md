# Bug Report: Android Notification Deep-Link Intent Parsing & `RemoteMessage.data` Handling Missing (`TASK-310-3` / `SCRUM-552`)

**Task:** `SCRUM-552` (`TASK-310-3`: Write pytest & Kotlin tests verifying `<5s` FCM dispatch, 2-vs-3 incident rule & failed-token removal)  
**Parent Story:** `SCRUM-510` (`STORY-310` — `US-39`: Mobile Push Notifications for Critical Alerts)  
**Severity:** Medium / High (Backend FCM dispatch passes; Android deep-link navigation from push notifications is unimplemented)  
**Reported By:** QA Automation (Matvii Yeromenko)  
**Date:** 2026-12-06  

---

## 1. Summary

While backend pytest verification for `<5s` FCM dispatch, the 2-vs-3 incident spike push threshold, and `UnregisteredError` token deactivation **passed (3/3)**, the Android Kotlin unit tests for notification deep-link intent parsing **failed (2/2)** because neither `MantaFirebaseMessagingService` nor `MainActivity` parses FCM notification deep-link payloads (`project_id`, `alert_type`, `dashboard_url`, or `manta://alerts` URIs).

---

## 2. Test Execution Results

### Backend (`backend/tests/test_fcm_push_dispatch_and_token_cleanup.py`) — PASSED (`3 passed`)
- `test_fcm_dispatch_under_5s_for_deployment_incident_and_stale_pr`: **PASSED**
- `test_fcm_2_vs_3_incident_spike_rule_zero_push_for_two_and_push_for_three`: **PASSED**
- `test_fcm_unregistered_error_automatically_deactivates_dead_token`: **PASSED**

### Android (`mobile/app/src/test/java/com/manta/mobile/core/messaging/NotificationDeepLinkIntentTest.kt`) — FAILED (`2 failed`)
Command:
```powershell
cd mobile; ./gradlew.bat -I "<scratch>/tmp_build.gradle" testDevDebugUnitTest --tests "com.manta.mobile.core.messaging.NotificationDeepLinkIntentTest" ktlintCheck --no-daemon --no-configuration-cache
```
1. `NotificationDeepLinkIntentTest > onMessageReceived parses project_id and alert_type deep-link data` — **FAILED** (`AssertionError at NotificationDeepLinkIntentTest.kt:37`)
2. `NotificationDeepLinkIntentTest > MainActivity parses notification deep-link intent for alerts route` — **FAILED** (`AssertionError at NotificationDeepLinkIntentTest.kt:60`)

---

## 3. Root Cause Analysis

1. [`MantaFirebaseMessagingService.kt`](../../../mobile/app/src/main/java/com/manta/mobile/core/messaging/MantaFirebaseMessagingService.kt#L41-L51):
   - `onMessageReceived(remoteMessage)` only inspects `remoteMessage.notification?.title` and `remoteMessage.notification?.body`, calling `MessageRepository.updateMessage(...)`.
   - It ignores `remoteMessage.data` (`event_type`, `alert_type`, `project_id`, `dashboard_url`, `pull_request_id` sent by `backend/app/notifications/fcm_push.py`) and does not construct an Android `Notification` / `PendingIntent` with deep-link extras.
2. [`MainActivity.kt`](../../../mobile/app/src/main/java/com/manta/mobile/MainActivity.kt#L175-L192):
   - `handleDeepLinkIntent(intent)` only handles `uri.scheme == "manta" && uri.host == "auth"` (PKCE OIDC login callback).
   - Notification tap intents (e.g., `manta://alerts?project_id=...&alert_type=...` or FCM `Intent` extras `project_id`, `alert_type`, `dashboard_url`) are ignored and do not route the user to `NavItem.Alerts` or the target project.

---

## 4. Recommended Next Steps

1. Update `MantaFirebaseMessagingService.onMessageReceived` to extract `remoteMessage.data` (`project_id`, `alert_type`, `dashboard_url`, `event_type`) and attach a `PendingIntent` targeting `MainActivity` with the deep-link URI/extras.
2. Update `MainActivity.handleDeepLinkIntent` (and `NavShell`) to parse notification deep-link URIs (`manta://alerts`, `manta://projects/...`) and `Intent` extras so tapping a push notification opens the Alerts/Project view directly.
3. Re-run `NotificationDeepLinkIntentTest` to verify.
