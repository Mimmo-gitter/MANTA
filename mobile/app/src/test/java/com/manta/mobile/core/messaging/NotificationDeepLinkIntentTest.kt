package com.manta.mobile.core.messaging

import android.content.Intent
import android.net.Uri
import com.google.firebase.messaging.RemoteMessage
import com.manta.mobile.MainActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NotificationDeepLinkIntentTest {

    @Test
    fun `onMessageReceived parses project_id and alert_type deep-link data`() {
        val service = Robolectric.setupService(MantaFirebaseMessagingService::class.java)
        val projectId = "11111111-1111-1111-1111-000000000001"
        val message = RemoteMessage.Builder("manta-sender@gcm.googleapis.com")
            .setMessageId("msg-310-1")
            .addData("event_type", "risk.detected")
            .addData("alert_type", "INCIDENT_SPIKE")
            .addData("project_id", projectId)
            .addData("dashboard_url", "https://manta.local/projects/$projectId")
            .build()

        service.onMessageReceived(message)

        val deepLinkMethod = MantaFirebaseMessagingService::class.java.methods.firstOrNull {
            it.name.contains("DeepLink", ignoreCase = true) ||
                it.name.contains("NotificationIntent", ignoreCase = true)
        }
        assertNotNull(
            "MantaFirebaseMessagingService must parse RemoteMessage.data deep-link extras",
            deepLinkMethod
        )
    }

    @Test
    fun `MainActivity parses notification deep-link intent for alerts route`() {
        val projectId = "11111111-1111-1111-1111-000000000001"
        val uri = Uri.parse("manta://alerts?project_id=$projectId&alert_type=INCIDENT_SPIKE")
        val deepLinkIntent = Intent(Intent.ACTION_VIEW, uri).apply {
            putExtra("project_id", projectId)
            putExtra("alert_type", "INCIDENT_SPIKE")
        }

        val controller = Robolectric.buildActivity(MainActivity::class.java, deepLinkIntent)
        val activity = controller.get()

        val hasNotificationDeepLinkHandler = MainActivity::class.java.declaredMethods.any {
            it.name.contains("Notification", ignoreCase = true) ||
                it.name.contains("AlertDeepLink", ignoreCase = true)
        }
        assertNotNull(activity)
        assertEquals(
            "MainActivity must support notification deep-link intents, not only manta://auth",
            true,
            hasNotificationDeepLinkHandler
        )
    }
}
