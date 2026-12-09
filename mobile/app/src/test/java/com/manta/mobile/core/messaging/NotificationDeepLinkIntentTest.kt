package com.manta.mobile.core.messaging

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
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NotificationDeepLinkIntentTest {

    @Before
    fun resetRepository() {
        MessageRepository.updateDeepLink(null)
    }

    @Test
    fun `onMessageReceived parses project_id and alert_type deep-link data`() {
        val service = Robolectric.setupService(MantaFirebaseMessagingService::class.java)
        val projectId = "11111111-1111-1111-1111-000000000001"
        val dashboardUrl = "https://manta.local/projects/$projectId"
        val message = RemoteMessage.Builder("manta-sender@gcm.googleapis.com")
            .setMessageId("msg-310-1")
            .addData("event_type", "risk.detected")
            .addData("alert_type", "INCIDENT_SPIKE")
            .addData("project_id", projectId)
            .addData("dashboard_url", dashboardUrl)
            .build()

        service.onMessageReceived(message)

        val deepLink = MessageRepository.latestDeepLink.value
        assertNotNull(deepLink)
        assertEquals(projectId, deepLink?.projectId)
        assertEquals("INCIDENT_SPIKE", deepLink?.alertType)
        assertEquals(dashboardUrl, deepLink?.dashboardUrl)
        assertEquals("risk.detected", deepLink?.eventType)
    }

    @Test
    fun `MainActivity parses notification deep-link intent for alerts route`() {
        val projectId = "11111111-1111-1111-1111-000000000001"
        val uri = Uri.parse("manta://alerts?project_id=$projectId&alert_type=INCIDENT_SPIKE")
        val deepLinkIntent = Intent(Intent.ACTION_VIEW, uri).apply {
            putExtra("dashboard_url", "https://manta.local/projects/$projectId")
        }

        val activity = Robolectric.buildActivity(MainActivity::class.java, deepLinkIntent).get()
        val parsed = activity.parseNotificationDeepLinkIntent(deepLinkIntent)

        assertNotNull(parsed)
        assertEquals(projectId, parsed?.projectId)
        assertEquals("INCIDENT_SPIKE", parsed?.alertType)
        assertEquals("https://manta.local/projects/$projectId", parsed?.dashboardUrl)

        // Non-notification OIDC auth URI should not be parsed as an alert deep link
        val authIntent = Intent(Intent.ACTION_VIEW, Uri.parse("manta://auth?code=123"))
        assertNull(activity.parseNotificationDeepLinkIntent(authIntent))
    }
}
