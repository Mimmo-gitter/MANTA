# Mobile Defense Verification & Sign-Off Report — TASK-421-3 (SCRUM-672)

- **Date:** 2026-12-20
- **Branch:** `feature/SCRUM-672_mobile_CI_emulator_mobile` (branched from `mobile` @ `df55691`)
- **Parent Story:** `SCRUM-669` (`STORY-421 — US-83` / Defense Flow `US-66`)
- **Related Bug Report:** [`BUG_REPORT_TASK_421_3.md`](../BUG_REPORT_TASK_421_3.md)
- **Overall Status:** **CONDITIONAL / BLOCKED FOR PHYSICAL DEFENSE SIGN-OFF**
  - Clean Gradle CI checks, unit tests (**90/90**), `devDebug` APK, and signed `prodRelease` APK build + `apksigner` verification **PASSED**.
  - Physical Android hardware verification is **PENDING** (no physical device connected via USB/ADB; local `google-services.json` is the mock `manta-mobile-example` config).
  - Live defense/production sign-off is **BLOCKED** by **Bugs 1–6** (1 Critical, 5 High) documented in [`BUG_REPORT_TASK_421_3.md`](../BUG_REPORT_TASK_421_3.md).

---

## 1. Local CI & Release Build Verification Matrix

| Check / Command | Status | Observed Evidence |
|---|---|---|
| `.\gradlew.bat clean ktlintCheck --no-daemon` | **PASS** | Completed cleanly (`:app:ktlintCheck` passed). Note: `preBuild` invokes `ktlintFormat` (Bug 8). |
| `.\gradlew.bat lintDevDebug --no-daemon` | **PASS** | `0` errors, **`69` findings** (incl. `InsecureBaseConfiguration` at `network_security_config.xml:3`, 3 `IntentFilterUniqueDataAttributes` at `AndroidManifest.xml:46-48`, `ObsoleteLintCustomCheck`). |
| `.\gradlew.bat testDevDebugUnitTest --no-daemon` | **PASS** | **27 suites, 90 tests, 0 failures, 0 errors, 0 skipped.** |
| `.\gradlew.bat assembleDevDebug --no-daemon` | **PASS** | `mobile/app/build/outputs/apk/dev/debug/app-dev-debug.apk` (**27,154,604 bytes**). |
| `.\gradlew.bat assembleProdRelease --no-daemon --no-build-cache` (ephemeral PKCS12 keystore) | **PASS** | `BUILD SUCCESSFUL in 10m 44s` (`minifyProdReleaseWithR8` + `lintVitalProdRelease` passed); `mobile/app/build/outputs/apk/prod/release/app-prod-release.apk` (**6,219,890 bytes**). Ephemeral keystore deleted immediately after build. *(Initial cached run failed on `:app:ktlintAndroidTestSourceSetFormat` SARIF snapshot until `build/reports/ktlint` was cleared.)* |
| `apksigner.bat verify --verbose --print-certs` | **PASS** | `Verifies` — **1 signer** (RSA 2048-bit, `CN=MANTA Verify, OU=QA, O=MANTA, L=Kharkiv, ST=KH, C=UA`, cert SHA-256 `c0aa22cf8c0cf8990ba24471f150f87ed7654bbc56c79c594e7d32b8f17c58c3`). APK Signature Scheme **v2: `true`** (`v1: false`, `v3: false`, `v3.1: false`, `v3.2: false`, `v4: false`). |
| `Get-FileHash -Algorithm SHA256` (`app-prod-release.apk`) | **PASS** | `82C2B60D55FC6C55385B6C49C31A6B83012FC484711DD0C9C93BBF88346C7A63` |
| `connectedDevDebugAndroidTest` (Android Emulator) | **CI-CONFIGURED / NOT RUN LOCALLY** | Configured in `.github/workflows/mobile-ci.yml` on API 34 `pixel_6` via `reactivecircus/android-emulator-runner`. Local `Pixel_4` AVD is API 29 x86 and was not booted; `ExampleInstrumentedTest.kt` and `AppStartupAndNavigationTest.kt` (expanded with biometric/actions Compose tests in `ce02c9f`) were audited and compile cleanly. |

---

## 2. Artifact & Environment Details

- **Signed `prodRelease` APK (verification build, ephemeral keystore):**
  - Path: `mobile/app/build/outputs/apk/prod/release/app-prod-release.apk`
  - Size: `6,219,890` bytes (~5.93 MB)
  - SHA-256: `82C2B60D55FC6C55385B6C49C31A6B83012FC484711DD0C9C93BBF88346C7A63`
  - Ephemeral keystore status: Deleted (`Test-Path` = `False`)
  - *Note:* Production builds for defense installation must be signed with `ANDROID_RELEASE_KEYSTORE_BASE64` and provisioned with the real `GOOGLE_SERVICES_JSON` Firebase config.
- **Compiler Warnings Observed (`compileDevDebugKotlin` / `compileProdReleaseKotlin`):**
  - 4 unnecessary safe-call warnings in `MainActivity.kt` (lines 305, 307, 309, 311).
- **Physical Hardware Status:**
  - `adb.exe devices -l`: **0 devices connected**.
  - Local `mobile/app/google-services.json`: placeholder `project_id: "manta-mobile-example"` (same as `google-services.json.example`).

---

## 3. US-66 Mobile Defense Checklist

| # | Defense Item | Status | Notes / Cross-References |
|---:|---|---|---|
| 1 | **CI lint, unit tests & debug APK build** | **PASS (Build/Unit)** | `ktlintCheck`, `lintDevDebug` (0 errors), `testDevDebugUnitTest` (90/90), `assembleDevDebug` all pass. |
| 2 | **Signed `prodRelease` APK build & `apksigner` verify** | **PASS (Local Ephemeral Key)** | R8 build passes (`proguard-rules.pro` present), v2 signature verifies, SHA-256 recorded. Real `GOOGLE_SERVICES_JSON` + release keystore still required on `main`/`production` (**Bug 7**). |
| 3 | **Emulator instrumentation tests (`connectedDevDebugAndroidTest`)** | **CI-CONFIGURED / NOT RUN** | Configured on API 34 `pixel_6` in `mobile-ci.yml`; tests cover cold launch, sign-in, biometric screen, `NavShell`, and `ActionsScreen`. |
| 4 | **Physical Android hardware install** | **PENDING PHYSICAL HARDWARE** | No physical Android device attached (`adb devices -l` empty). |
| 5 | **TLS / Network transport security on `prodRelease`** | **BLOCKED BY BUGS** | **Bug 1 (Critical):** `RetrofitClientFactory` disables all TLS cert & hostname verification in `prodRelease`. **Bug 2 (High):** `network_security_config.xml` still sets `cleartextTrafficPermitted="true"`. **Bug 7 (Medium):** JWT/FCM/WS payloads logged unconditionally. |
| 6 | **Live FCM push, registration & clean sign-out** | **BLOCKED BY BUGS / PENDING HARDWARE** | Requires real `google-services.json` (**Bug 7**) + physical device. **Bug 5 (High):** non-reactive `currentFcmToken` causes Sign-Out to skip `DELETE /api/v1/mobile/devices/{token}`. **Bug 6 (High):** `AlertItem`/`ActionSeverity` missing `@Serializable` breaks disk persistence. |
| 7 | **Live WebSocket `last_seq` replay & `REPLAY_GAP` resync** | **BLOCKED BY BUGS / PENDING HARDWARE** | **Bug 4 (High):** `REPLAY_GAP` unhandled on default Alerts tab, stale-seq loop, duplicate WebSocket leak. **Bug 8 (Medium):** trailing-slash `307` redirects + `TokenAuthenticator` `priorResponse` hazard. |
| 8 | **Hardware biometric unlock & action gating** | **PARTIALLY FIXED / PENDING HARDWARE** | `ActionsScreen` fail-closed biometric gating fixed on `mobile`. **Bug 3 (High):** `BIOMETRIC_STATUS_UNKNOWN (-1)` still treated as `Ready`. |
| 9 | **One-tap actions (Slack Nudge, Discord Nudge, Reassign)** | **IMPLEMENTED / PENDING HARDWARE** | `pullRequestId` extraction, `cleanGithubLogin`, `AlertDetailSheet` enablement, and Slack + Discord nudge are implemented on `mobile` (`4b25d1c`, `604807b`); live hardware test pending device + real Firebase config. |

---

## 4. Physical Android Device Verification Commands (Once Hardware, Firebase Config & Bug Fixes Are Ready)

1. Confirm device attached:
   ```powershell
   adb devices -l
   ```
2. Install the production-signed `prodRelease` APK (downloaded from the `mobile-prod-release-apk` CI artifact built with real `GOOGLE_SERVICES_JSON` and `ANDROID_RELEASE_KEYSTORE_BASE64`):
   ```powershell
   adb install -r app-prod-release.apk
   ```
3. Verify checksum before installing:
   ```powershell
   Get-FileHash -Path app-prod-release.apk -Algorithm SHA256
   ```
4. Launch app and monitor runtime logs for push, WS replay, biometric, and action calls:
   ```powershell
   adb shell monkey -p com.manta.mobile -c android.intent.category.LAUNCHER 1
   adb logcat -s MainActivity MantaFcmService PushRegistration AlertsWebSocketClient ActionsViewModel
   ```
5. Execute live US-66 walkthrough:
   - Sign in via Keycloak PKCE / SSO -> confirm `POST /api/v1/mobile/devices` registers token.
   - Trigger live `STALE_PR` / `deployment.failed` / `verification.failed` alert -> confirm FCM push arrives and opens alert detail.
   - Toggle Airplane Mode, emit events, reconnect -> confirm ordered `last_seq` replay and `REPLAY_GAP` `/dashboard-state` resync.
   - Cold-restart app -> confirm hardware `BiometricPrompt` gates session unlock.
   - Tap **Nudge on Slack** / **Nudge on Discord** / **Reassign** -> confirm `BiometricPrompt` gates dispatch and returns HTTP `200`.
   - Tap **Sign Out** -> confirm `DELETE /api/v1/mobile/devices/{token}` executes before local session purge and no further pushes arrive.
