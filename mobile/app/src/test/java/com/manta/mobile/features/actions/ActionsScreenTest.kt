package com.manta.mobile.features.actions

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import com.manta.mobile.core.theme.ui.MobileTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ActionsScreenTest {

    @get:Rule
    val composeTestRule = createComposeRule()

    @Test
    fun actionsScreen_displaysHeaderAndEmptyStateWhenNoAlerts() {
        composeTestRule.setContent {
            MobileTheme {
                ActionsScreen()
            }
        }

        composeTestRule.onNodeWithText("All stale PRs", substring = true).assertIsDisplayed()
        composeTestRule.onNodeWithText("All Clear!").assertIsDisplayed()
        composeTestRule.onNodeWithText(
            "No active stale PRs detected for this filter."
        ).assertIsDisplayed()
    }
}
