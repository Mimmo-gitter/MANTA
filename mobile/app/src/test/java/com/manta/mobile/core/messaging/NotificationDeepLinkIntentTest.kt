package com.manta.mobile.core.messaging

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import com.google.firebase.messaging.RemoteMessage
import com.manta.mobile.MainActivity
import com.manta.mobile.features.alerts.MessageRepository
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NotificationDeepLinkIntentTest {

    @Before
    fun resetRepository() {
        MessageRepository.updateDeepLink(null)
    }

    @Test
    fun `onMessageReceived parses unified FCM schema and builds alert deep-link notification`() {
        val service = Robolectric.setupService(MantaFirebaseMessagingService::class.java)
        val alertId = "alert-402-1"
        val projectId = "11111111-1111-1111-1111-000000000001"
        val tenantId = "22222222-2222-2222-2222-000000000002"
        val dashboardUrl = "https://manta.local/projects/$projectId"
        val deepLinkUri = "manta://alert?alert_id=$alertId&project_id=$projectId"

        val message = RemoteMessage.Builder("manta-sender@gcm.googleapis.com")
            .setMessageId("msg-402-1")
            .addData("alert_id", alertId)
            .addData("event_id", "evt-402-1")
            .addData("pull_request_id", "pr-402")
            .addData("event_type", "risk.detected")
            .addData("risk_type", "STALE_PR")
            .addData("alert_type", "STALE_PR")
            .addData("severity", "CRITICAL")
            .addData("service_tag", "auth-service")
            .addData("author_handle", "@alice")
            .addData("reviewer_handle", "@octocat")
            .addData("ping_pong_cycles", "3")
            .addData("project_id", projectId)
            .addData("tenant_id", tenantId)
            .addData("dashboard_url", dashboardUrl)
            .addData("deep_link", deepLinkUri)
            .build()

        service.onMessageReceived(message)

        val deepLink = MessageRepository.latestDeepLink.value
        assertNotNull(deepLink)
        assertEquals(projectId, deepLink?.projectId)
        assertEquals("STALE_PR", deepLink?.alertType)
        assertEquals(dashboardUrl, deepLink?.dashboardUrl)
        assertEquals("risk.detected", deepLink?.eventType)

        val ingested = MessageRepository.alertsFlow.value.firstOrNull { it.id == alertId }
        assertNotNull(ingested)
        assertEquals(projectId, ingested?.projectId)
        assertEquals("STALE_PR", ingested?.riskType)
        assertEquals("@octocat", ingested?.reviewerHandle)
        assertEquals("GitHub", ingested?.sourcePlatform)

        val notificationManager =
            service.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val posted = shadowOf(notificationManager).allNotifications
            .firstOrNull { it.contentIntent != null }
        assertNotNull(posted)
        val pendingIntent = shadowOf(posted!!.contentIntent)
        val savedIntent = pendingIntent.savedIntent
        assertEquals(Intent.ACTION_VIEW, savedIntent.action)
        assertEquals(deepLinkUri, savedIntent.dataString)
        assertEquals(alertId, savedIntent.getStringExtra("alert_id"))
    }

    @Test
    fun `MainActivity parses unified alert deep-link intent and rejects auth URI`() {
        val projectId = "11111111-1111-1111-1111-000000000001"
        val alertUri = Uri.parse(
            "manta://alert?alert_id=alert-402-1&project_id=$projectId" +
                "&alert_type=STALE_PR&event_type=risk.detected"
        )
        val alertIntent = Intent(Intent.ACTION_VIEW, alertUri).apply {
            putExtra("dashboard_url", "https://manta.local/projects/$projectId")
        }

        val activity = Robolectric.buildActivity(MainActivity::class.java, alertIntent).get()
        val parsed = activity.parseNotificationDeepLinkIntent(alertIntent)

        assertNotNull(parsed)
        assertEquals(projectId, parsed?.projectId)
        assertEquals("STALE_PR", parsed?.alertType)
        assertEquals("risk.detected", parsed?.eventType)
        assertEquals("https://manta.local/projects/$projectId", parsed?.dashboardUrl)

        val legacyAlertsUri =
            Uri.parse("manta://alerts?project_id=$projectId&alert_type=INCIDENT_SPIKE")
        val legacyParsed = activity.parseNotificationDeepLinkIntent(
            Intent(Intent.ACTION_VIEW, legacyAlertsUri)
        )
        assertNotNull(legacyParsed)
        assertEquals(projectId, legacyParsed?.projectId)
        assertEquals("INCIDENT_SPIKE", legacyParsed?.alertType)

        // Non-notification OIDC auth URI must not be parsed as an alert deep link
        val authIntent = Intent(Intent.ACTION_VIEW, Uri.parse("manta://auth?code=123"))
        assertNull(activity.parseNotificationDeepLinkIntent(authIntent))
    }
}
