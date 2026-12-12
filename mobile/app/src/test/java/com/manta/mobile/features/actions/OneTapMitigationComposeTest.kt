package com.manta.mobile.features.actions

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.manta.mobile.core.theme.ui.MobileTheme
import com.manta.mobile.data.auth.BiometricUnlockSubState
import com.manta.mobile.features.auth.BiometricUnlockScreen
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class OneTapMitigationComposeTest {

    @get:Rule
    val composeTestRule = createComposeRule()

    @Test
    fun actionsScreen_rendersContainerAndTitle() {
        composeTestRule.setContent {
            MobileTheme {
                ActionsScreen()
            }
        }

        composeTestRule.onNodeWithTag("screen_actions").assertIsDisplayed()
        composeTestRule.onNodeWithText("All stale PRs", substring = true).assertIsDisplayed()
    }

    @Test
    fun biometricGate_transitionsReadyToSuccess_beforeMitigationDispatch() {
        var retried = false
        var subState by mutableStateOf<BiometricUnlockSubState>(BiometricUnlockSubState.Ready)
        composeTestRule.setContent {
            MobileTheme {
                BiometricUnlockScreen(
                    userName = "Scrum Lead",
                    userEmail = "lead@manta.local",
                    primaryRole = "SCRUM_MASTER",
                    subState = subState,
                    onRetryClick = { retried = true }
                )
            }
        }

        composeTestRule.onNodeWithText("Verify Identity").assertIsDisplayed()
        composeTestRule.onNodeWithText("SCRUM_MASTER").assertIsDisplayed()

        subState = BiometricUnlockSubState.Success
        composeTestRule.onNodeWithText("Identity Verified").assertIsDisplayed()
        assertTrue(!retried)
    }

    @Test
    fun oneTapMitigationHarness_gatesOnBiometricAndShowsUnmappedHandleError() {
        var biometricInvoked = false
        var apiInvoked = false

        composeTestRule.setContent {
            MobileTheme {
                MitigationActionHarness(
                    onRequestBiometric = { onVerified ->
                        biometricInvoked = true
                        onVerified()
                    },
                    onDispatchNudge = {
                        apiInvoked = true
                        "GitHub handle 'octocat' has no Slack mapping. No Slack message was sent."
                    }
                )
            }
        }

        composeTestRule.onNodeWithText("Nudge Reviewer").performClick()

        assertTrue(biometricInvoked)
        assertTrue(apiInvoked)
        composeTestRule.onNodeWithText(
            "GitHub handle 'octocat' has no Slack mapping. No Slack message was sent."
        ).assertIsDisplayed()
    }
}

@Composable
private fun MitigationActionHarness(
    onRequestBiometric: (onVerified: () -> Unit) -> Unit,
    onDispatchNudge: () -> String
) {
    var errorMessage by remember { mutableStateOf<String?>(null) }

    Column {
        Button(
            onClick = {
                onRequestBiometric {
                    errorMessage = onDispatchNudge()
                }
            }
        ) {
            Text("Nudge Reviewer")
        }
        errorMessage?.let { msg ->
            Text(text = msg)
        }
    }
}
