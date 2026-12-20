package com.manta.mobile.core.messaging

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.net.toUri
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.manta.mobile.R
import com.manta.mobile.core.network.RetrofitClientFactory
import com.manta.mobile.core.network.api.services.DeviceApiService
import com.manta.mobile.core.security.EncryptedStorage
import com.manta.mobile.data.push.PushRegistrationManager
import com.manta.mobile.features.alerts.MessageRepository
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
                authRepository.checkInitialAuthState()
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

        val mergedData = remoteMessage.data.toMutableMap()
        val alertId = mergedData["alert_id"]
            ?: mergedData["event_id"]
            ?: mergedData["pull_request_id"]
            ?: remoteMessage.messageId
            ?: return

        val alertType = mergedData["alert_type"]
            ?: mergedData["risk_type"]
            ?: mergedData["event_type"]

        var title = (remoteMessage.notification?.title ?: mergedData["title"])?.trim().orEmpty()
        if (title.isBlank()) {
            title = when (alertType?.uppercase()) {
                "STALE_PR" -> {
                    val prId = mergedData["pull_request_id"] ?: alertId
                    "PR #${prId.takeLast(4)}: Stale Pull Request"
                }
                "INCIDENT_SPIKE" -> "Incident Spike"
                "DEPLOYMENT_FAILED" -> "Deployment Failed"
                else -> "M.A.N.T.A. Telemetry Alert"
            }
        }

        var body = (remoteMessage.notification?.body ?: mergedData["body"] ?: mergedData["summary"])
            ?.trim()
            .orEmpty()
        if (body.isBlank()) {
            body = when (alertType?.uppercase()) {
                "STALE_PR" -> "Pull request requires review (SLA breach)."
                "INCIDENT_SPIKE" -> "Multiple incident threshold exceeded."
                "DEPLOYMENT_FAILED" -> "Pipeline deployment execution failed."
                else -> "Incoming operational alert notification."
            }
        }

        mergedData["alert_id"] = alertId
        mergedData["title"] = title
        mergedData["body"] = body

        val deepLinkStr = mergedData["deep_link"] ?: "manta://alert?alert_id=$alertId"

        MessageRepository.ingestFcmData(applicationContext, mergedData)
        showNotification(title, body, deepLinkStr, alertId)
        Log.d(
            TAG,
            "FCM Alert Received & Processed - ID: $alertId, Title: $title, Body: $body, DeepLink: $deepLinkStr"
        )
    }

    private fun showNotification(
        title: String,
        body: String,
        deepLinkStr: String,
        alertId: String
    ) {
        val intent = Intent(Intent.ACTION_VIEW, deepLinkStr.toUri()).apply {
            setPackage(packageName)
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("alert_id", alertId)
        }

        val pendingIntent = PendingIntent.getActivity(
            this,
            alertId.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val channelId = "manta_alerts_channel"
        val notificationManager =
            getSystemService(NOTIFICATION_SERVICE) as NotificationManager

        val channel = NotificationChannel(
            channelId,
            "M.A.N.T.A. Telemetry Alerts",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Notifications for critical SLA breaches and stale PR alerts"
        }
        notificationManager.createNotificationChannel(channel)

        val notificationBuilder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(pendingIntent)

        notificationManager.notify(alertId.hashCode(), notificationBuilder.build())
    }

    override fun onDestroy() {
        super.onDestroy()
        serviceJob.cancel()
    }

    companion object {
        private const val TAG = "MantaFCMService"
    }
}