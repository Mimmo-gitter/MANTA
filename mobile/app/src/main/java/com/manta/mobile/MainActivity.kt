package com.manta.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.widget.Toast
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricPrompt
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.lifecycleScope
import com.google.firebase.messaging.FirebaseMessaging
import com.manta.mobile.core.security.BiometricPromptManager
import com.manta.mobile.core.security.EncryptedStorage
import com.manta.mobile.core.theme.ui.MobileTheme
import com.manta.mobile.data.auth.AuthState
import com.manta.mobile.data.auth.BiometricUnlockSubState
import com.manta.mobile.data.auth.PkceAuthManager
import com.manta.mobile.features.alerts.MessageRepository
import com.manta.mobile.features.auth.AuthRepository
import com.manta.mobile.features.auth.BiometricUnlockScreen
import com.manta.mobile.features.auth.SignInScreen
import com.manta.mobile.ui.navigation.NavShell
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

class MainActivity : FragmentActivity() {
    companion object {
        private const val TAG = "MainActivity"
    }

    private lateinit var encryptedStorage: EncryptedStorage
    private lateinit var authRepository: AuthRepository
    private lateinit var biometricPromptManager: BiometricPromptManager

    private val pendingAlertId = MutableStateFlow<String?>(null)

    private var failedAttemptCount = 0
    private var currentFcmTokenState = mutableStateOf<String?>(null)

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { isGranted ->
        if (isGranted) {
            Log.d(TAG, "POST_NOTIFICATIONS permission granted")
        } else {
            Log.w(TAG, "POST_NOTIFICATIONS permission denied")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        encryptedStorage = EncryptedStorage(applicationContext)
        authRepository = AuthRepository(encryptedStorage)
        biometricPromptManager = BiometricPromptManager(this)
        MessageRepository.init(applicationContext)

        checkNotificationPermission()
        handleFcmLaunchIntent(intent)

        val isDeepLink = (intent?.data?.scheme == "manta") && (intent?.data?.host == "auth")
        if (!isDeepLink && savedInstanceState == null) {
            lifecycleScope.launch {
                authRepository.checkInitialAuthState()
            }
        }

        handleDeepLinkIntent(intent)

        FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
            if (task.isSuccessful) {
                currentFcmTokenState.value = task.result
                Log.d(TAG, "FCM Registration Token: ${task.result}")
            } else {
                Log.w(TAG, "Fetching FCM registration token failed", task.exception)
            }
        }

        lifecycleScope.launch {
            biometricPromptManager.promptResults.collect { result ->
                if (authRepository.authState.value is AuthState.Authenticated) {
                    return@collect
                }

                when (result) {
                    is BiometricPromptManager.BiometricResult.AuthenticationSuccess -> {
                        failedAttemptCount = 0
                        authRepository.updateBiometricSubState(BiometricUnlockSubState.Success)
                        delay(1000.milliseconds)
                        authRepository.unlockSession()
                    }
                    is BiometricPromptManager.BiometricResult.AuthenticationError -> {
                        when (result.errorCode) {
                            BiometricPrompt.ERROR_USER_CANCELED,
                            BiometricPrompt.ERROR_CANCELED,
                            BiometricPrompt.ERROR_NEGATIVE_BUTTON -> {
                                failedAttemptCount++
                                val attemptsLeft = (3 - failedAttemptCount).coerceAtLeast(0)
                                if (attemptsLeft == 0) {
                                    authRepository.updateBiometricSubState(
                                        BiometricUnlockSubState.Unavailable
                                    )
                                } else {
                                    authRepository.updateBiometricSubState(
                                        BiometricUnlockSubState.Failed(attemptsLeft)
                                    )
                                }
                            }
                            else -> {
                                authRepository.updateBiometricSubState(
                                    BiometricUnlockSubState.Unavailable
                                )
                            }
                        }
                    }
                    BiometricPromptManager.BiometricResult.AuthenticationFailed -> {
                        failedAttemptCount++
                        val attemptsLeft = (3 - failedAttemptCount).coerceAtLeast(0)
                        if (attemptsLeft == 0) {
                            authRepository.updateBiometricSubState(
                                BiometricUnlockSubState.Unavailable
                            )
                        } else {
                            authRepository.updateBiometricSubState(
                                BiometricUnlockSubState.Failed(attemptsLeft)
                            )
                        }
                    }
                }
            }
        }

        setContent {
            val authState by authRepository.authState.collectAsState()
            val alertId by pendingAlertId.collectAsState()
            val currentFcmToken by currentFcmTokenState

            MobileTheme {
                when (val state = authState) {
                    is AuthState.Unauthenticated, is AuthState.ReauthRequired -> {
                        (state as? AuthState.ReauthRequired)?.reason?.let { reason ->
                            LaunchedEffect(reason) {
                                Toast.makeText(
                                    this@MainActivity,
                                    reason,
                                    Toast.LENGTH_LONG
                                ).show()
                            }
                        }
                        SignInScreen(authRepository = authRepository) {
                            triggerBiometricUnlock()
                        }
                    }
                    is AuthState.LockedRequiresBiometric -> {
                        LaunchedEffect(Unit) {
                            if (state.subState == BiometricUnlockSubState.Ready) {
                                triggerBiometricUnlock()
                            }
                        }
                        BiometricUnlockScreen(
                            userName = state.userName,
                            userEmail = state.userEmail,
                            primaryRole = state.primaryRole,
                            subState = state.subState,
                            onRetryClick = {
                                authRepository.updateBiometricSubState(
                                    BiometricUnlockSubState.Ready
                                )
                                triggerBiometricUnlock()
                            },
                            onSwitchClick = {
                                failedAttemptCount = 0
                                lifecycleScope.launch {
                                    authRepository.signOut(fcmToken = currentFcmToken)
                                }
                            },
                            onSsoClick = {
                                failedAttemptCount = 0
                                lifecycleScope.launch {
                                    authRepository.signOut(fcmToken = currentFcmToken)
                                    PkceAuthManager.launchOidcFlow(this@MainActivity)
                                }
                            }
                        )
                    }
                    is AuthState.Authenticated -> {
                        NavShell(
                            authRepository = authRepository,
                            fcmToken = currentFcmToken,
                            biometricPromptManager = biometricPromptManager,
                            initialAlertId = alertId
                        )
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleFcmLaunchIntent(intent)
        handleDeepLinkIntent(intent)
    }

    private fun checkNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(
                    this,
                    Manifest.permission.POST_NOTIFICATIONS
                ) != PackageManager.PERMISSION_GRANTED
            ) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    private fun handleFcmLaunchIntent(intent: Intent?) {
        val extras = intent?.extras ?: return
        val dataMap = mutableMapOf<String, String>()
        for (key in extras.keySet()) {
            if (key.startsWith("google.") ||
                key.startsWith("gcm.") ||
                key == "from" ||
                key == "collapse_key"
            ) {
                continue
            }
            @Suppress("DEPRECATION")
            extras.get(key)?.toString()?.let { value ->
                dataMap[key] = value
            }
        }

        if (dataMap.containsKey("alert_id") ||
            dataMap.containsKey("event_id") ||
            dataMap.containsKey("pull_request_id") ||
            dataMap.containsKey("alert_type") ||
            dataMap.containsKey("body")
        ) {
            Log.d(TAG, "Background FCM Extras Extracted: $dataMap")
            val ingestedId = MessageRepository.ingestFcmData(applicationContext, dataMap)
            if (!ingestedId.isNullOrBlank()) {
                pendingAlertId.value = ingestedId
            }
            dataMap.keys.forEach { intent.removeExtra(it) }
        }
    }

    private fun handleDeepLinkIntent(intent: Intent?) {
        val uri: Uri? = intent?.data
        val action = intent?.action
        val extras = intent?.extras
        Log.d(TAG, "handleDeepLinkIntent: action=$action, uri=$uri, extras=$extras")

        val extraAlertId = intent?.getStringExtra("alert_id")
            ?: intent?.getStringExtra("event_id")
            ?: intent?.getStringExtra("pull_request_id")
            ?: uri?.getQueryParameter("alert_id")
            ?: uri?.getQueryParameter("event_id")
            ?: uri?.lastPathSegment?.takeIf { uri.host == "alert" }

        if (!extraAlertId.isNullOrBlank()) {
            pendingAlertId.value = extraAlertId
            Log.d(TAG, "Resolved explicit alert_id from intent: $extraAlertId")
        }

        if (uri != null && uri.scheme == "manta" && uri.host == "auth") {
            lifecycleScope.launch {
                val success = PkceAuthManager.handleAuthorizationResponse(
                    uri,
                    authRepository
                )
                if (!success) {
                    Toast.makeText(
                        this@MainActivity,
                        "Sign-In failed. Please try again.",
                        Toast.LENGTH_LONG
                    ).show()
                }
            }
        }
    }

    fun parseNotificationDeepLinkIntent(
        intent: Intent?
    ): com.manta.mobile.features.alerts.NotificationDeepLink? {
        val uri = intent?.data
        val extras = intent?.extras
        if (uri == null && extras == null) return null
        if (uri != null && uri.scheme == "manta" && uri.host == "auth") return null

        val projectId = intent?.getStringExtra("project_id")
            ?: uri?.getQueryParameter("project_id")
        val alertType = intent?.getStringExtra("alert_type")
            ?: uri?.getQueryParameter("alert_type")
        val dashboardUrl = intent?.getStringExtra("dashboard_url")
            ?: uri?.getQueryParameter("dashboard_url")
        val eventType = intent?.getStringExtra("event_type")
            ?: uri?.getQueryParameter("event_type")

        if (projectId.isNullOrBlank() &&
            alertType.isNullOrBlank() &&
            dashboardUrl.isNullOrBlank() &&
            eventType.isNullOrBlank()
        ) {
            return null
        }

        return com.manta.mobile.features.alerts.NotificationDeepLink(
            projectId = projectId,
            alertType = alertType,
            dashboardUrl = dashboardUrl,
            eventType = eventType
        )
    }

    private fun triggerBiometricUnlock() {
        val status = biometricPromptManager.canAuthenticate()
        if (status is BiometricPromptManager.BiometricStatus.Ready) {
            biometricPromptManager.showBiometricPrompt(
                title = "M.A.N.T.A. Security Gate",
                description = "Scan biometrics to unlock workspace."
            )
        } else {
            authRepository.updateBiometricSubState(
                BiometricUnlockSubState.Unavailable
            )
        }
    }
}
