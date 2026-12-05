package com.manta.mobile.core.messaging

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.net.toUri
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.manta.mobile.R
import com.manta.mobile.core.network.DeviceApiService
import com.manta.mobile.core.network.RetrofitClientFactory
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

        val data = remoteMessage.data
        val alertId = data["alert_id"] ?: data["event_id"]
            ?: "7eb0b898-94fd-47ee-a66c-0502e9d0a2ab"
        val deepLinkStr = data["deep_link"] ?: "manta://alert?alert_id=$alertId"

        val title = remoteMessage.notification?.title ?: data["title"]
            ?: "Critical Stale PR: PR #1402"
        val body = remoteMessage.notification?.body ?: data["body"]
            ?: "Auth JWT refresh token rotation — " +
            "Deadlock risk in token invalidation handler during Redis failover."
        val severity = data["severity"] ?: "CRITICAL"
        val serviceTag = data["service_tag"] ?: "auth-service"
        val authorHandle = data["author_handle"] ?: "@alex_k"
        val reviewerHandle = data["reviewer_handle"] ?: "@thijn-lead"
        val pingPong = data["ping_pong_cycles"]?.toIntOrNull() ?: 6

        if (title.isNotBlank() && body.isNotBlank()) {
            MessageRepository.saveAlert(
                context = applicationContext,
                alertId = alertId,
                title = title,
                body = body,
                severity = severity,
                serviceTag = serviceTag,
                authorHandle = authorHandle,
                reviewerHandle = reviewerHandle,
                pingPongCycles = pingPong
            )
            showNotification(title, body, deepLinkStr, alertId)
            Log.d(
                TAG,
                "FCM Alert Received & Processed - ID: $alertId, Title: $title, Body: $body, DeepLink: $deepLinkStr"
            )
        }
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

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                channelId,
                "M.A.N.T.A. Telemetry Alerts",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Notifications for critical SLA breaches and stale PR alerts"
            }
            notificationManager.createNotificationChannel(channel)
        }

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
