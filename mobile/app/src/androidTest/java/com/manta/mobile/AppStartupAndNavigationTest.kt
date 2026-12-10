package com.manta.mobile

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.manta.mobile.core.theme.ui.MobileTheme
import com.manta.mobile.features.auth.SignInScreen
import com.manta.mobile.ui.navigation.NavShell
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Instrumented Compose UI / Widget test suite covering sign-in entry UI,
 * bottom navigation bar behavior, state retention across tab switches,
 * and process restart / saved state restoration.
 */
@RunWith(AndroidJUnit4::class)
class AppStartupAndNavigationTest {

    @get:Rule
    val composeTestRule = createComposeRule()

    private fun navTab(title: String) =
        composeTestRule.onNode(hasText(title) and hasClickAction())

    @Test
    fun signInScreen_displaysBrandingAndAuthActions() {
        composeTestRule.setContent {
            MobileTheme {
                SignInScreen()
            }
        }

        composeTestRule.onNodeWithText("M.A.N.T.A.").performScrollTo().assertIsDisplayed()
        composeTestRule.onNodeWithText("Sign In with Credentials")
            .performScrollTo()
            .assertIsDisplayed()
        composeTestRule.onNodeWithText("Sign In with Organization SSO")
            .performScrollTo()
            .assertIsDisplayed()
        composeTestRule.onNodeWithText("Quick Biometric Sign-In")
            .performScrollTo()
            .assertIsDisplayed()
    }

    @Test
    fun navShell_coldStart_defaultDestinationIsAlerts() {
        composeTestRule.setContent {
            MobileTheme {
                NavShell()
            }
        }

        navTab("Alerts").assertIsDisplayed()
        navTab("Project").assertIsDisplayed()
        navTab("Actions").assertIsDisplayed()
        navTab("Settings").assertIsDisplayed()
        composeTestRule.onNodeWithText("Alerts Screen").assertIsDisplayed()
    }

    @Test
    fun navShell_navigateBetweenAllTabs_fullCycle() {
        composeTestRule.setContent {
            MobileTheme {
                NavShell()
            }
        }

        composeTestRule.onNodeWithText("Alerts Screen").assertIsDisplayed()

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        composeTestRule.onNodeWithText("Project Screen").assertIsDisplayed()

        navTab("Actions").performClick()
        composeTestRule.onNodeWithTag("screen_actions").assertIsDisplayed()
        composeTestRule.onNodeWithText("Actions Screen").assertIsDisplayed()

        navTab("Settings").performClick()
        composeTestRule.onNodeWithText("Manage session access and platform preferences.")
            .assertIsDisplayed()

        navTab("Alerts").performClick()
        composeTestRule.onNodeWithText("Alerts Screen").assertIsDisplayed()
    }

    @Test
    fun navShell_reselectingActiveTab_preservesSingleTop() {
        composeTestRule.setContent {
            MobileTheme {
                NavShell()
            }
        }

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        composeTestRule.onNodeWithTag("project_counter_button").performClick()
        composeTestRule.onNodeWithText("Counter: 1").assertIsDisplayed()

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        composeTestRule.onNodeWithText("Counter: 1").assertIsDisplayed()
    }

    @Test
    fun navShell_statePreserved_onTabSwitch() {
        composeTestRule.setContent {
            MobileTheme {
                NavShell()
            }
        }

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        composeTestRule.onNodeWithText("Counter: 0").assertIsDisplayed()

        composeTestRule.onNodeWithTag("project_counter_button").performClick()
        composeTestRule.onNodeWithText("Counter: 1").assertIsDisplayed()

        navTab("Alerts").performClick()
        composeTestRule.onNodeWithText("Alerts Screen").assertIsDisplayed()

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        composeTestRule.onNodeWithText("Counter: 1").assertIsDisplayed()
    }

    @Test
    fun navShell_stateRestoration_preservesNavigationAndState() {
        val restorationTester = StateRestorationTester(composeTestRule)

        restorationTester.setContent {
            MobileTheme {
                NavShell()
            }
        }

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        composeTestRule.onNodeWithTag("project_counter_button").performClick()
        composeTestRule.onNodeWithText("Counter: 1").assertIsDisplayed()

        restorationTester.emulateSavedInstanceStateRestore()

        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        composeTestRule.onNodeWithText("Counter: 1").assertIsDisplayed()
    }
}
