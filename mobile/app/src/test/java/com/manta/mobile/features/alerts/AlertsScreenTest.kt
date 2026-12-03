package com.manta.mobile.features.alerts

import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import com.manta.mobile.core.theme.ui.MobileTheme
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AlertsScreenTest {
    @get:Rule
    val composeTestRule = createComposeRule()

    @Test
    fun alertsScreen_rendersLiveStreamEvents_andConnectionStatus() {
        val stateFlow = MutableStateFlow(
            AlertFeedUiState(
                connectionStatus = StreamConnectionStatus.Connected,
                lastSeq = "1764700002000-0",
                alerts = listOf(
                    AlertItem(
                        id = "evt-1",
                        seq = "1764700002000-0",
                        eventType = "deployment.failed",
                        title = "Deployment Failed",
                        summary = "Environment: production",
                        severity = "CRITICAL",
                        projectId = "proj-1",
                        tenantId = "tenant-a",
                        occurredAt = "2026-12-03T12:00:00Z"
                    )
                )
            )
        )

        composeTestRule.setContent {
            MobileTheme {
                val state by stateFlow.collectAsState()
                AlertsScreen(feedState = state)
            }
        }

        composeTestRule.onNodeWithText("Alerts Screen").assertIsDisplayed()
        composeTestRule.onNodeWithText("LIVE").assertIsDisplayed()
        composeTestRule.onNodeWithText("Cursor: 1764700002000-0").assertIsDisplayed()
        composeTestRule.onNodeWithText("Deployment Failed").assertIsDisplayed()
        composeTestRule.onNodeWithText("CRITICAL").assertIsDisplayed()
    }

    @Test
    fun alertsScreen_updatesAfterReplayGapRecovery_withZeroStaleAlerts() {
        val stateFlow = MutableStateFlow(
            AlertFeedUiState(
                connectionStatus = StreamConnectionStatus.Connected,
                lastSeq = "1764700000100-0",
                alerts = listOf(
                    AlertItem(
                        id = "stale-1",
                        seq = "1764700000100-0",
                        eventType = "risk.detected",
                        title = "Old Stale Alert",
                        summary = "Should disappear after REPLAY_GAP",
                        severity = "HIGH",
                        projectId = "proj-1",
                        tenantId = "tenant-a",
                        occurredAt = "2026-12-03T11:00:00Z"
                    )
                )
            )
        )

        composeTestRule.setContent {
            MobileTheme {
                val state by stateFlow.collectAsState()
                AlertsScreen(feedState = state)
            }
        }

        composeTestRule.onNodeWithText("Old Stale Alert").assertIsDisplayed()

        // Simulate REPLAY_GAP /dashboard-state snapshot recovery
        stateFlow.value = AlertFeedUiState(
            connectionStatus = StreamConnectionStatus.Connected,
            lastSeq = "1764700005000-0",
            resyncCount = 1,
            alerts = listOf(
                AlertItem(
                    id = "risk-authoritative-1",
                    seq = "1764700005000-0",
                    eventType = "risk.detected",
                    title = "INCIDENT SPIKE",
                    summary = "deployment: dep-99 (OPEN)",
                    severity = "CRITICAL",
                    projectId = "proj-1",
                    tenantId = "tenant-a",
                    occurredAt = "2026-12-03T12:05:00Z"
                )
            )
        )

        composeTestRule.onNodeWithText("Old Stale Alert").assertDoesNotExist()
        composeTestRule.onNodeWithText("INCIDENT SPIKE").assertIsDisplayed()
        composeTestRule.onNodeWithText("Cursor: 1764700005000-0").assertIsDisplayed()
    }
}
