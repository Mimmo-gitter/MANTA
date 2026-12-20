package com.manta.mobile.features.adr

import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import com.manta.mobile.core.network.ADRDiffLineDto
import com.manta.mobile.core.network.ADRDiffResponseDto
import com.manta.mobile.core.theme.ui.MobileTheme
import com.manta.mobile.ui.sheets.adrs.AdrBiometricSheet
import com.manta.mobile.ui.sheets.adrs.AdrDiffSheet
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalMaterial3Api::class)
@Config(sdk = [34])
class AdrDiffAndBiometricComposeTest {

    @get:Rule
    val composeTestRule = createComposeRule()

    @Test
    fun adrDiffSheet_rendersDiffLinesRedactionsAndActions() {
        var approvedClicked = false
        var rejectedClicked = false
        val diff = ADRDiffResponseDto(
            id = "adr-101",
            title = "Transactional Outbox Pattern",
            architecturePattern = "Event-Driven",
            decisionSummary = "Use PostgreSQL outbox table for reliable event delivery.",
            redactionCount = 2,
            diffLines = listOf(
                ADRDiffLineDto(
                    lineType = "removed",
                    rawLine = "Connect to prod-db.internal:5432",
                    sanitizedLine = null
                ),
                ADRDiffLineDto(
                    lineType = "added",
                    rawLine = null,
                    sanitizedLine = "Connect to <DB_HOST>:<PORT>"
                ),
                ADRDiffLineDto(
                    lineType = "context",
                    rawLine = "Use TLS 1.3",
                    sanitizedLine = "Use TLS 1.3"
                )
            )
        )

        composeTestRule.setContent {
            MobileTheme {
                AdrDiffSheet(
                    onDismissRequest = {},
                    onApproveClick = { approvedClicked = true },
                    onRejectClick = { rejectedClicked = true },
                    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
                    diffState = AdrDiffUiState.Success(diff)
                )
            }
        }

        composeTestRule.onNodeWithText("ADR GOVERNANCE DIFF VIEWER").assertIsDisplayed()
        composeTestRule.onNodeWithText("Transactional Outbox Pattern").assertIsDisplayed()
        composeTestRule.onNodeWithText("Event-Driven").assertIsDisplayed()
        composeTestRule.onNodeWithText("\uD83D\uDD12 2 Redactions").assertIsDisplayed()
        composeTestRule.onNodeWithText("- Connect to prod-db.internal:5432").assertIsDisplayed()
        composeTestRule.onNodeWithText("+ Connect to <DB_HOST>:<PORT>").assertIsDisplayed()

        composeTestRule.onNodeWithText("Approve ADR").performScrollTo().performClick()
        assertTrue(approvedClicked)

        composeTestRule.onNodeWithText("Reject ADR").performScrollTo().performClick()
        assertTrue(rejectedClicked)
    }

    @Test
    fun adrDiffSheet_renders403ErrorStateForDeveloperAccount() {
        val forbiddenMessage =
            "403 Access Denied: Solution Architect or Manager role required to access ADR Governance."

        composeTestRule.setContent {
            MobileTheme {
                AdrDiffSheet(
                    onDismissRequest = {},
                    onApproveClick = {},
                    onRejectClick = {},
                    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
                    diffState = AdrDiffUiState.Error(forbiddenMessage)
                )
            }
        }

        composeTestRule.onNodeWithText(forbiddenMessage).assertIsDisplayed()
    }

    @Test
    fun adrBiometricSheet_approve_passesRationaleOnAuthorizeClick() {
        var capturedRationale: String? = null

        composeTestRule.setContent {
            MobileTheme {
                AdrBiometricSheet(
                    onDismissRequest = {},
                    onAuthorizeClick = { capturedRationale = it },
                    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
                    actionType = AdrActionType.Approve,
                    adrTitle = "Transactional Outbox Pattern",
                    adrId = "adr-101"
                )
            }
        }

        composeTestRule.onNodeWithText("APPROVE & VECTOR INDEX").assertIsDisplayed()
        composeTestRule.onNodeWithText("Transactional Outbox Pattern").assertIsDisplayed()
        composeTestRule.onNodeWithText(
            "Enter architectural review rationale or security compliance notes..."
        ).performTextInput("Sanitization verified")

        composeTestRule.onNodeWithText("Authorize & Approve ADR").performScrollTo().performClick()
        assertEquals("Sanitization verified", capturedRationale)
    }

    @Test
    fun adrBiometricSheet_reject_displaysQuarantineBadgeAndPassesRationale() {
        var capturedRationale: String? = null

        composeTestRule.setContent {
            MobileTheme {
                AdrBiometricSheet(
                    onDismissRequest = {},
                    onAuthorizeClick = { capturedRationale = it },
                    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
                    actionType = AdrActionType.Reject,
                    adrTitle = "Transactional Outbox Pattern",
                    adrId = "adr-101"
                )
            }
        }

        composeTestRule.onNodeWithText("REJECT & QUARANTINE").assertIsDisplayed()
        composeTestRule.onNodeWithText(
            "Enter architectural review rationale or security compliance notes..."
        ).performTextInput("Contains PII")

        composeTestRule.onNodeWithText("Authorize & Reject ADR").performScrollTo().performClick()
        assertEquals("Contains PII", capturedRationale)
    }
}
