package com.manta.mobile.core.messaging

import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.manta.mobile.core.network.DeviceApiService
import com.manta.mobile.core.network.RetrofitClientFactory
import com.manta.mobile.core.security.EncryptedStorage
import com.manta.mobile.data.push.PushRegistrationManager
import com.manta.mobile.features.alerts.MessageRepository
import com.manta.mobile.features.alerts.NotificationDeepLink
import com.manta.mobile.features.auth.AuthRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class MantaFirebaseMessagingService : FirebaseMessagingService() {
    private val serviceJob = SupervisorJob()
    private val serviceScope = CoroutineScope(Dispatchers.IO + serviceJob)

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        Log.d(TAG, "New FCM Token received: $token")

        serviceScope.launch {
            try {
                val encryptedStorage = EncryptedStorage(applicationContext)
                val authRepository = AuthRepository(encryptedStorage)
                val deviceApiService: DeviceApiService =
                    RetrofitClientFactory.createAuthenticatedService(authRepository)
                val pushRegistrationManager =
                    PushRegistrationManager(deviceApiService, authRepository)

                pushRegistrationManager.registerDeviceToken(token)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to register new FCM token: ${e.message}", e)
            }
        }
    }

    override fun onMessageReceived(remoteMessage: RemoteMessage) {
        super.onMessageReceived(remoteMessage)
        Log.d(TAG, "From: ${remoteMessage.from}")
        parseNotificationDeepLink(remoteMessage.data)?.let { deepLink ->
            MessageRepository.updateDeepLink(deepLink)
        }
        remoteMessage.notification?.let { notification ->
            if (notification.title.isNullOrEmpty() || notification.body.isNullOrEmpty()) {
                return
            }
            MessageRepository.updateMessage(notification.title!!, notification.body!!)
            Log.d(TAG, "Notification Title: ${notification.title}, Body: ${notification.body}")
        }
    }

    internal fun parseNotificationDeepLink(data: Map<String, String>): NotificationDeepLink? {
        val projectId = data["project_id"]?.takeIf { it.isNotBlank() }
        val alertType = data["alert_type"]?.takeIf { it.isNotBlank() }
        val dashboardUrl = data["dashboard_url"]?.takeIf { it.isNotBlank() }
        val eventType = data["event_type"]?.takeIf { it.isNotBlank() }
        if (projectId == null && alertType == null && dashboardUrl == null && eventType == null) {
            return null
        }
        return NotificationDeepLink(
            projectId = projectId,
            alertType = alertType,
            dashboardUrl = dashboardUrl,
            eventType = eventType
        )
    }

    override fun onDestroy() {
        super.onDestroy()
        serviceJob.cancel()
    }

    companion object {
        private const val TAG = "MantaFCMService"
    }
}
