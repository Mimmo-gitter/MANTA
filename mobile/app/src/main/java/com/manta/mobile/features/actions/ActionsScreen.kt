package com.manta.mobile.features.actions

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.manta.mobile.core.network.PullRequestApiService
import com.manta.mobile.core.network.RetrofitClientFactory
import com.manta.mobile.core.network.SlackMappingsApiService
import com.manta.mobile.core.security.BiometricPromptManager
import com.manta.mobile.core.theme.ui.AppBackground
import com.manta.mobile.core.theme.ui.Danger
import com.manta.mobile.core.theme.ui.DangerContainer
import com.manta.mobile.core.theme.ui.DarkSurface
import com.manta.mobile.core.theme.ui.GrayText
import com.manta.mobile.core.theme.ui.TextLight
import com.manta.mobile.features.alerts.AlertsViewModel
import com.manta.mobile.features.auth.AuthRepository
import com.manta.mobile.ui.FilterPillItem
import com.manta.mobile.ui.FilterPillRow
import com.manta.mobile.ui.PaginationFooter
import com.manta.mobile.ui.cards.ActionCard
import com.manta.mobile.ui.cards.ActionSeverity
import com.manta.mobile.ui.sheets.NudgeBiometricSheet
import com.manta.mobile.ui.sheets.ReassignBiometricSheet
import com.manta.mobile.ui.sheets.ReviewerOption

data class StalePrItem(
    val id: String,
    val rawId: String = id,
    val title: String,
    val severity: ActionSeverity,
    val badgeText: String,
    val serviceTag: String,
    val sourcePlatform: String,
    val timeAgo: String,
    val authorHandle: String,
    val pingPongCycles: Int,
    val reviewerHandle: String,
    val descriptionTitle: String,
    val descriptionBody: String
)

@Preview
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ActionsScreen(
    modifier: Modifier = Modifier,
    authRepository: AuthRepository? = null,
    biometricPromptManager: BiometricPromptManager? = null,
    actionsViewModel: ActionsViewModel? = null,
    alertsViewModel: AlertsViewModel? = null
) {
    val context = LocalContext.current
    var selectedFilterId by remember { mutableStateOf("all") }

    var activeSheetMode by remember { mutableStateOf<String?>(null) }
    var selectedPrId by remember { mutableStateOf("") }

    val ownsActionsViewModel = actionsViewModel == null
    val resolvedViewModel = actionsViewModel ?: authRepository?.let { repo ->
        androidx.lifecycle.viewmodel.compose.viewModel(
            factory = object : androidx.lifecycle.ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T {
                    val prApi = RetrofitClientFactory
                        .createAuthenticatedService<PullRequestApiService>(repo)
                    val slackApi = RetrofitClientFactory
                        .createAuthenticatedService<SlackMappingsApiService>(repo)
                    val repository = PullRequestRepository(prApi, slackApi)
                    return ActionsViewModel(repository) as T
                }
            }
        )
    }

    val resolvedAlertsViewModel = alertsViewModel ?: authRepository?.let { repo ->
        androidx.lifecycle.viewmodel.compose.viewModel(
            factory = object : androidx.lifecycle.ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T =
                    AlertsViewModel(repo) as T
            }
        )
    }

    val liveAlerts by (
        resolvedAlertsViewModel?.alerts?.collectAsState()
            ?: remember { mutableStateOf(emptyList()) }
        )

    val executionState by (
        resolvedViewModel?.executionState?.collectAsState()
            ?: remember { mutableStateOf(ActionExecutionState.Idle) }
        )

    val removedPrIds by (
        resolvedViewModel?.removedPrIds?.collectAsState()
            ?: remember { mutableStateOf(emptySet()) }
        )

    val reviewersList by (
        resolvedViewModel?.reviewers?.collectAsState()
            ?: remember {
                mutableStateOf(
                    listOf(
                        ReviewerOption("@marcus-lead", "Active • 2 PRs in flight"),
                        ReviewerOption("@olena-dev", "Idle • 0 PRs in flight"),
                        ReviewerOption("@dev-kenji", "1 PR in flight • 98% Review SLA"),
                        ReviewerOption("@sarah-infra", "3 PRs in flight")
                    )
                )
            }
        )

    if (ownsActionsViewModel) {
        LaunchedEffect(resolvedViewModel) {
            resolvedViewModel?.userMessage?.collect { msg ->
                Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
            }
        }

        LaunchedEffect(removedPrIds) {
            removedPrIds.forEach { id ->
                resolvedAlertsViewModel?.removeAlert(id)
            }
        }

        LaunchedEffect(biometricPromptManager) {
            biometricPromptManager?.promptResults?.collect { result ->
                when (result) {
                    is BiometricPromptManager.BiometricResult.AuthenticationSuccess -> {
                        resolvedViewModel?.executePendingActionOnBiometricSuccess()
                    }
                    is BiometricPromptManager.BiometricResult.AuthenticationFailed -> {
                        Toast.makeText(
                            context,
                            "Biometric authentication failed",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                    is BiometricPromptManager.BiometricResult.AuthenticationError -> {
                        Toast.makeText(
                            context,
                            "Biometric error: ${result.error}",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                }
            }
        }
    }

    val prItems = liveAlerts
        .filter { alert ->
            val cleanId = alert.id.removePrefix("#")
            alert.isPullRequest &&
                !removedPrIds.contains(alert.id) &&
                !removedPrIds.contains(cleanId)
        }
        .map { alert ->
            val idStr = if (alert.id.length <= 6 && !alert.id.contains("-")) {
                if (alert.id.startsWith("#")) alert.id else "#${alert.id}"
            } else {
                "#${alert.id.takeLast(4)}"
            }
            StalePrItem(
                id = idStr,
                rawId = alert.id,
                title = alert.title,
                severity = alert.severity,
                badgeText = alert.badgeText.ifBlank { "⚠ ${alert.eventType}" },
                serviceTag = alert.serviceTag.ifBlank { "production" },
                sourcePlatform = alert.sourcePlatform.ifBlank { "GitHub" },
                timeAgo = alert.timeAgo.ifBlank { "Just now" },
                authorHandle = alert.authorHandle.ifBlank { "@system" },
                pingPongCycles = alert.pingPongCycles,
                reviewerHandle = alert.reviewerHandle.ifBlank { "@lead" },
                descriptionTitle = alert.eventType.uppercase().replace(".", " "),
                descriptionBody = alert.summary.ifBlank { alert.description }
            )
        }

    val filteredPrs = when (selectedFilterId) {
        "blocked" -> prItems.filter {
            it.severity == ActionSeverity.Danger || it.pingPongCycles >= 4
        }
        else -> prItems
    }

    val blockedCount = prItems.count {
        it.severity == ActionSeverity.Danger || it.pingPongCycles >= 4
    }

    var currentPage by remember(selectedFilterId) { mutableIntStateOf(1) }
    val pageSize = 4
    val totalPages = (filteredPrs.size + pageSize - 1).coerceAtLeast(1) / pageSize
    val startIndex = (currentPage - 1) * pageSize
    val endIndex = (startIndex + pageSize).coerceAtMost(filteredPrs.size)
    val pagedPrs = if (filteredPrs.isNotEmpty() && startIndex < filteredPrs.size) {
        filteredPrs.subList(startIndex, endIndex)
    } else {
        emptyList()
    }

    val filterPills = listOf(
        FilterPillItem("all", "All stale PRs", prItems.size),
        FilterPillItem("blocked", "Blocked (>48h)", blockedCount)
    )

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(AppBackground)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 12.dp)
            .testTag("screen_actions")
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "Stale PRs",
                style = MaterialTheme.typography.headlineLarge,
                color = TextLight,
                fontWeight = FontWeight.Bold
            )
            Spacer(modifier = Modifier.width(8.dp))
            Box(
                modifier = Modifier
                    .background(DangerContainer, shape = RoundedCornerShape(12.dp))
                    .padding(horizontal = 10.dp, vertical = 4.dp)
            ) {
                Text(
                    text = "● ${prItems.size} Actionable • $blockedCount Blocked",
                    style = MaterialTheme.typography.labelMedium,
                    color = Danger,
                    fontWeight = FontWeight.Bold,
                    fontSize = 11.sp
                )
            }
            Spacer(modifier = Modifier.weight(1f))
            IconButton(onClick = { resolvedViewModel?.loadReviewers() }) {
                Icon(
                    imageVector = Icons.Default.Refresh,
                    contentDescription = "Refresh PRs",
                    tint = TextLight
                )
            }
        }

        Spacer(modifier = Modifier.height(4.dp))

        Text(
            text = "Real-time stale pull requests radar. " +
                "Resolve critical issues to recover delivery lead times.",
            style = MaterialTheme.typography.bodyMedium,
            color = GrayText
        )

        Spacer(modifier = Modifier.height(16.dp))

        if (executionState is ActionExecutionState.Submitting) {
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            Spacer(modifier = Modifier.height(12.dp))
        }

        FilterPillRow(
            items = filterPills,
            selectedId = selectedFilterId,
            onItemSelected = { selectedFilterId = it }
        )

        Spacer(modifier = Modifier.height(16.dp))

        if (pagedPrs.isEmpty()) {
            Card(
                modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(containerColor = DarkSurface)
            ) {
                Column(
                    modifier = Modifier.fillMaxWidth().padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Text(
                        text = "All Clear!",
                        style = MaterialTheme.typography.headlineMedium,
                        color = TextLight,
                        fontWeight = FontWeight.Bold
                    )
                    Spacer(modifier = Modifier.height(8.dp))
                    Text(
                        text = "No active stale PRs detected for this filter.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = GrayText
                    )
                }
            }
        } else {
            pagedPrs.forEach { pr ->
                ActionCard(
                    idNumber = pr.id,
                    title = pr.title,
                    severity = pr.severity,
                    badgeText = pr.badgeText,
                    serviceTag = pr.serviceTag,
                    sourcePlatform = pr.sourcePlatform,
                    timeAgo = pr.timeAgo,
                    authorHandle = pr.authorHandle,
                    pingPongCycles = pr.pingPongCycles,
                    reviewerHandle = pr.reviewerHandle,
                    descriptionTitle = pr.descriptionTitle,
                    descriptionBody = pr.descriptionBody,
                    onNudgeClick = {
                        selectedPrId = pr.rawId
                        activeSheetMode = "nudge"
                    },
                    onReassignClick = {
                        selectedPrId = pr.rawId
                        activeSheetMode = "reassign"
                    }
                )

                Spacer(modifier = Modifier.height(12.dp))
            }

            if (totalPages > 1) {
                Spacer(modifier = Modifier.height(8.dp))
                val rangeText = "Showing ${startIndex + 1}-$endIndex of ${filteredPrs.size} PRs"
                PaginationFooter(
                    currentPage = currentPage,
                    totalPages = totalPages,
                    showingRangeText = rangeText,
                    onPageSelected = { currentPage = it }
                )
            }
        }
    }

    val triggerBiometricOrExecute = {
        if (biometricPromptManager != null) {
            val status = biometricPromptManager.canAuthenticate()
            if (status is BiometricPromptManager.BiometricStatus.Ready) {
                biometricPromptManager.showBiometricPrompt(
                    title = "M.A.N.T.A. Action Authorization",
                    description = "Confirm identity to dispatch operational action."
                )
            } else {
                resolvedViewModel?.executePendingActionOnBiometricSuccess()
            }
        } else {
            resolvedViewModel?.executePendingActionOnBiometricSuccess()
        }
        activeSheetMode = null
    }

    val selectedPr = prItems.find { it.rawId == selectedPrId }

    if (activeSheetMode == "nudge") {
        NudgeBiometricSheet(
            prId = selectedPr?.id ?: selectedPrId,
            prTitle = selectedPr?.title ?: "PR: Auth JWT refresh token rotation",
            authorHandle = selectedPr?.authorHandle ?: "@alex_k",
            reviewerHandle = selectedPr?.reviewerHandle ?: "@thijn_lead (Idle)",
            onDismissRequest = { activeSheetMode = null },
            onAuthorizeClick = { targetReviewer ->
                resolvedViewModel?.setPendingAction(
                    type = ActionType.Nudge,
                    prId = selectedPrId,
                    targetReviewer = targetReviewer
                )
                triggerBiometricOrExecute()
            }
        )
    } else if (activeSheetMode == "reassign") {
        ReassignBiometricSheet(
            prId = selectedPr?.id ?: selectedPrId,
            prTitle = selectedPr?.title ?: "PR: Auth JWT refresh token rotation",
            authorHandle = selectedPr?.authorHandle ?: "@alex_k",
            reviewerHandle = selectedPr?.reviewerHandle ?: "@thijn_lead",
            reviewers = reviewersList,
            onDismissRequest = { activeSheetMode = null },
            onAuthorizeClick = { targetReviewer ->
                resolvedViewModel?.setPendingAction(
                    type = ActionType.Reassign,
                    prId = selectedPrId,
                    targetReviewer = targetReviewer,
                    previousReviewer = selectedPr?.reviewerHandle
                )
                triggerBiometricOrExecute()
            }
        )
    }
}