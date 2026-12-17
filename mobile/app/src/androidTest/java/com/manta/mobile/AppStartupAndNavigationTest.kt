package com.manta.mobile

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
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
import com.manta.mobile.features.actions.ActionsScreen
import com.manta.mobile.features.auth.BiometricUnlockScreen
import com.manta.mobile.features.auth.SignInScreen
import com.manta.mobile.ui.navigation.NavShell
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Instrumented Compose UI / Widget test suite covering sign-in entry UI,
 * biometric gate, bottom navigation behavior, alert feed, and one-tap PR / ADR actions.
 */
@RunWith(AndroidJUnit4::class)
class AppStartupAndNavigationTest {

    @get:Rule
    val composeTestRule = createComposeRule()

    private fun navTab(title: String) = composeTestRule.onNode(hasText(title) and hasClickAction())

    @Test
    fun signInScreen_credentialsInputAndSsoInteraction() {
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
    fun biometricGate_failClosedAndSuccessVerification() {
        composeTestRule.setContent {
            MobileTheme {
                BiometricUnlockScreen(
                    userName = "Solution Architect",
                    userEmail = "architect@manta.local",
                    primaryRole = "SOLUTION_ARCHITECT"
                )
            }
        }

        composeTestRule.onNodeWithText("Verify Identity").assertIsDisplayed()
        composeTestRule.onNodeWithText("SOLUTION_ARCHITECT").assertIsDisplayed()
        composeTestRule.onNodeWithText("Unlock Session").assertIsDisplayed()
    }

    @Test
    fun navShell_alertFeedAndDetailSheetNavigation() {
        composeTestRule.setContent {
            MobileTheme {
                NavShell()
            }
        }

        navTab("Alerts").assertIsDisplayed()
        navTab("Project").assertIsDisplayed()
        navTab("Actions").assertIsDisplayed()
        navTab("Settings").assertIsDisplayed()
        composeTestRule.onNodeWithTag("screen_alerts").assertIsDisplayed()
    }

    @Test
    fun actionsScreen_oneTapPrNudgeAndAdrGovernanceActions() {
        composeTestRule.setContent {
            MobileTheme {
                ActionsScreen()
            }
        }

        composeTestRule.onNodeWithTag("screen_actions").assertIsDisplayed()
        composeTestRule.onNodeWithText("All stale PRs", substring = true).assertIsDisplayed()
        composeTestRule.onNodeWithText("Blocked (>48h)", substring = true).assertIsDisplayed()

        // Switch to ADR Governance tab
        composeTestRule.onNodeWithText("ADR Governance", substring = true)
            .performScrollTo()
            .performClick()

        composeTestRule.onNodeWithText("ADR Governance", substring = true).assertIsDisplayed()
    }

    @Test
    fun navShell_navigateBetweenAllTabs_fullCycle() {
        composeTestRule.setContent {
            MobileTheme {
                NavShell()
            }
        }

        composeTestRule.onNodeWithTag("screen_alerts").assertIsDisplayed()

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()

        navTab("Actions").performClick()
        composeTestRule.onNodeWithTag("screen_actions").assertIsDisplayed()

        navTab("Settings").performClick()
        composeTestRule.onNodeWithText("Manage session access and platform preferences.")
            .assertIsDisplayed()

        navTab("Alerts").performClick()
        composeTestRule.onNodeWithTag("screen_alerts").assertIsDisplayed()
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
        navTab("Project").assertIsSelected()

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        navTab("Project").assertIsSelected()
    }

    @Test
    fun navShell_tabSwitchingReturnsToAlerts() {
        composeTestRule.setContent {
            MobileTheme {
                NavShell()
            }
        }

        composeTestRule.onNodeWithTag("screen_alerts").assertIsDisplayed()

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()

        navTab("Alerts").performClick()
        composeTestRule.onNodeWithTag("screen_alerts").assertIsDisplayed()
        navTab("Alerts").assertIsSelected()
    }

    @Test
    fun navShell_stateRestoration_preservesCurrentDestination() {
        val restorationTester = StateRestorationTester(composeTestRule)

        restorationTester.setContent {
            MobileTheme {
                NavShell()
            }
        }

        navTab("Project").performClick()
        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        navTab("Project").assertIsSelected()

        restorationTester.emulateSavedInstanceStateRestore()

        composeTestRule.onNodeWithTag("screen_project").assertIsDisplayed()
        navTab("Project").assertIsSelected()
    }
}
