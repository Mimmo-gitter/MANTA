package com.manta.mobile.ui.sheets

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SheetState
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.manta.mobile.core.theme.ui.GrayText
import com.manta.mobile.features.actions.NudgeProvider
import com.manta.mobile.ui.FilterPillItem
import com.manta.mobile.ui.FilterPillRow

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NudgeBiometricSheet(
    onDismissRequest: () -> Unit,
    onAuthorizeClick: (targetReviewer: String) -> Unit,
    modifier: Modifier = Modifier,
    sheetState: SheetState = rememberModalBottomSheetState(),
    prId: String = "#1402",
    prTitle: String = "PR: Auth JWT refresh token rotation",
    authorHandle: String = "@alex_k",
    reviewerHandle: String = "@thijn_lead",
    reviewers: List<ReviewerOption>? = null,
    slackReviewers: List<ReviewerOption> = emptyList(),
    discordReviewers: List<ReviewerOption> = emptyList(),
    hasSlackMappings: Boolean = true,
    hasDiscordMappings: Boolean = true,
    selectedProvider: NudgeProvider = NudgeProvider.Slack,
    onProviderSelected: (NudgeProvider) -> Unit = {}
) {
    val cleanReviewer = reviewerHandle.substringBefore(" ").removePrefix("@")
    val hasKnownReviewer =
        cleanReviewer.isNotBlank() && !cleanReviewer.equals("lead", ignoreCase = true)

    val currentReviewers = remember(selectedProvider, slackReviewers, discordReviewers, reviewers) {
        if (selectedProvider == NudgeProvider.Slack) {
            if (slackReviewers.isNotEmpty()) {
                slackReviewers
            } else {
                (
                    reviewers?.filter { it.hasSlack }
                        ?: emptyList()
                    )
            }
        } else {
            if (discordReviewers.isNotEmpty()) {
                discordReviewers
            } else {
                (
                    reviewers?.filter { it.hasDiscord }
                        ?: emptyList()
                    )
            }
        }
    }

    val providerPills = listOf(
        FilterPillItem("slack", "Slack 💬", count = null, enabled = hasSlackMappings),
        FilterPillItem("discord", "Discord 🎮", count = null, enabled = hasDiscordMappings)
    )

    val currentSelectedPillId = if (selectedProvider == NudgeProvider.Slack) "slack" else "discord"

    val targetLabel = if (hasKnownReviewer) "@$cleanReviewer" else "selected reviewer"
    val impactText = if (selectedProvider == NudgeProvider.Slack) {
        "Target: Direct Slack DM ($targetLabel)."
    } else {
        "Target: Direct Discord DM / Channel Mention ($targetLabel)."
    }

    val buttonText = if (selectedProvider == NudgeProvider.Slack) {
        "Authorize & Dispatch Slack Nudge"
    } else {
        "Authorize & Dispatch Discord Nudge"
    }

    BiometricActionSheet(
        onDismissRequest = onDismissRequest,
        onAuthorizeClick = { selected -> onAuthorizeClick(selected) },
        modifier = modifier,
        sheetState = sheetState,
        prId = prId,
        badgeTitle = "NUDGE REVIEWER",
        slaBadge = "54h Stuck (>48h SLA)",
        prTitle = prTitle,
        authorHandle = authorHandle,
        reviewerHandle = reviewerHandle,
        impactText = impactText,
        reviewers = if (hasKnownReviewer) null else currentReviewers,
        reviewerSectionTitle = "SELECT REVIEWER TO NUDGE",
        buttonText = buttonText,
        headerExtra = {
            Column(modifier = Modifier.padding(bottom = 12.dp)) {
                Text(
                    text = "DISPATCH PLATFORM",
                    style = MaterialTheme.typography.labelMedium,
                    color = GrayText,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold
                )
                Spacer(modifier = Modifier.height(6.dp))
                FilterPillRow(
                    items = providerPills,
                    selectedId = currentSelectedPillId,
                    onItemSelected = { selectedId ->
                        val provider = if (selectedId == "discord") {
                            NudgeProvider.Discord
                        } else {
                            NudgeProvider.Slack
                        }
                        onProviderSelected(provider)
                    }
                )
            }
        }
    )
}
