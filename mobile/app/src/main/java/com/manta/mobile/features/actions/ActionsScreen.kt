package com.manta.mobile.features.actions

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Lock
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.manta.mobile.core.network.RetrofitClientFactory
import com.manta.mobile.core.network.api.services.AdrApiService
import com.manta.mobile.core.network.api.services.PullRequestApiService
import com.manta.mobile.core.network.api.services.SlackMappingsApiService
import com.manta.mobile.core.security.BiometricPromptManager
import com.manta.mobile.core.theme.ui.AppBackground
import com.manta.mobile.core.theme.ui.Danger
import com.manta.mobile.core.theme.ui.DangerContainer
import com.manta.mobile.core.theme.ui.DarkSurface
import com.manta.mobile.core.theme.ui.GrayText
import com.manta.mobile.core.theme.ui.TextLight
import com.manta.mobile.features.adr.AdrActionType
import com.manta.mobile.features.adr.AdrApprovalViewModel
import com.manta.mobile.features.adr.AdrDiffUiState
import com.manta.mobile.features.adr.AdrRepository
import com.manta.mobile.features.adr.AdrUiState
import com.manta.mobile.features.alerts.AlertsViewModel
import com.manta.mobile.features.auth.AuthRepository
import com.manta.mobile.ui.FilterPillItem
import com.manta.mobile.ui.FilterPillRow
import com.manta.mobile.ui.PaginationFooter
import com.manta.mobile.ui.cards.ActionCard
import com.manta.mobile.ui.cards.ActionSeverity
import com.manta.mobile.ui.cards.AdrCardItem
import com.manta.mobile.ui.sheets.NudgeBiometricSheet
import com.manta.mobile.ui.sheets.ReassignBiometricSheet
import com.manta.mobile.ui.sheets.adrs.AdrBiometricSheet
import com.manta.mobile.ui.sheets.adrs.AdrDiffSheet

data class StalePrItem(
    val id: String,
    val rawId: String = id,
    val pullRequestId: String? = null,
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
) {
    val hasActionablePullRequestId: Boolean
        get() = !pullRequestId.isNullOrBlank()
}

@Preview
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ActionsScreen(
    modifier: Modifier = Modifier,
    authRepository: AuthRepository? = null,
    biometricPromptManager: BiometricPromptManager? = null,
    actionsViewModel: ActionsViewModel? = null,
    alertsViewModel: AlertsViewModel? = null,
    adrApprovalViewModel: AdrApprovalViewModel? = null
) {
    val context = LocalContext.current
    var selectedFilterId by remember { mutableStateOf("all_prs") }

    var activeSheetMode by remember {
        mutableStateOf<String?>(null)
    } // "nudge", "reassign", "adr_diff", "adr_approve", "adr_reject"
    var selectedPrId by remember { mutableStateOf("") }
    var selectedAdrId by remember { mutableStateOf("") }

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

    val resolvedAdrViewModel = adrApprovalViewModel ?: authRepository?.let { repo ->
        androidx.lifecycle.viewmodel.compose.viewModel(
            factory = object : androidx.lifecycle.ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T {
                    val adrApi = RetrofitClientFactory
                        .createAuthenticatedService<AdrApiService>(repo)
                    val repository = AdrRepository(adrApi)
                    return AdrApprovalViewModel(repository) as T
                }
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
            ?: remember { mutableStateOf(emptyList()) }
        )

    val selectedProvider by (
        resolvedViewModel?.selectedProvider?.collectAsState()
            ?: remember { mutableStateOf(NudgeProvider.Slack) }
        )

    val slackReviewers by (
        resolvedViewModel?.slackReviewers?.collectAsState()
            ?: remember { mutableStateOf(emptyList()) }
        )

    val discordReviewers by (
        resolvedViewModel?.discordReviewers?.collectAsState()
            ?: remember { mutableStateOf(emptyList()) }
        )

    val hasSlackMappings by (
        resolvedViewModel?.hasSlackMappings?.collectAsState()
            ?: remember { mutableStateOf(true) }
        )

    val hasDiscordMappings by (
        resolvedViewModel?.hasDiscordMappings?.collectAsState()
            ?: remember { mutableStateOf(true) }
        )

    val adrUiState by (
        resolvedAdrViewModel?.uiState?.collectAsState()
            ?: remember { mutableStateOf(AdrUiState.Empty) }
        )

    val adrDiffState by (
        resolvedAdrViewModel?.diffState?.collectAsState()
            ?: remember { mutableStateOf(AdrDiffUiState.Idle) }
        )

    if (ownsActionsViewModel) {
        LaunchedEffect(resolvedViewModel, resolvedAdrViewModel) {
            resolvedViewModel?.userMessage?.collect { msg ->
                Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
            }
        }
        LaunchedEffect(resolvedAdrViewModel) {
            resolvedAdrViewModel?.userMessage?.collect { msg ->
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
                        resolvedAdrViewModel?.executePendingActionOnBiometricSuccess()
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
            val cleanPrId = alert.pullRequestId?.removePrefix("#")
            alert.isPullRequest &&
                !removedPrIds.contains(alert.id) &&
                !removedPrIds.contains(cleanId) &&
                (
                    cleanPrId == null ||
                        (
                            !removedPrIds.contains(alert.pullRequestId) &&
                                !removedPrIds.contains(cleanPrId)
                            )
                    )
        }
        .map { alert ->
            val rawIdClean = alert.id.removePrefix("#")
            val idStr = "#" + rawIdClean.substringBefore("-")
            StalePrItem(
                id = idStr,
                rawId = alert.id,
                pullRequestId = alert.pullRequestId,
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

    val pendingAdrCount = (adrUiState as? AdrUiState.Success)?.counts?.pendingReview ?: 0
    val blockedCount = prItems.count {
        it.severity == ActionSeverity.Danger || it.pingPongCycles >= 4
    }

    val actionPills = listOf(
        FilterPillItem("all_prs", "All stale PRs", prItems.size),
        FilterPillItem("blocked_prs", "Blocked (>48h)", blockedCount),
        FilterPillItem("adrs", "ADR Governance", pendingAdrCount)
    )

    val triggerBiometricOrExecute = {
        if (biometricPromptManager != null) {
            val status = biometricPromptManager.canAuthenticate()
            if (status is BiometricPromptManager.BiometricStatus.Ready) {
                biometricPromptManager.showBiometricPrompt(
                    title = "M.A.N.T.A. Action Authorization",
                    description = "Confirm identity to dispatch operational action."
                )
            } else {
                Toast.makeText(
                    context,
                    "Biometric authentication required to execute operational action.",
                    Toast.LENGTH_LONG
                ).show()
            }
        } else {
            Toast.makeText(
                context,
                "Biometric authentication required to execute operational action.",
                Toast.LENGTH_LONG
            ).show()
        }
        activeSheetMode = null
    }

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
                text = "Actions & Approvals",
                style = MaterialTheme.typography.headlineLarge,
                color = TextLight,
                fontWeight = FontWeight.Bold
            )
            Spacer(modifier = Modifier.weight(1f))
            IconButton(onClick = {
                resolvedViewModel?.loadReviewers()
                resolvedAdrViewModel?.loadQueue()
            }) {
                Icon(
                    imageVector = Icons.Default.Refresh,
                    contentDescription = "Refresh Actions & ADR Queue",
                    tint = TextLight
                )
            }
        }

        Spacer(modifier = Modifier.height(4.dp))

        Text(
            text = "Real-time stale pull requests & ADR Governance review queue.",
            style = MaterialTheme.typography.bodyMedium,
            color = GrayText
        )

        Spacer(modifier = Modifier.height(16.dp))

        FilterPillRow(
            items = actionPills,
            selectedId = selectedFilterId,
            onItemSelected = { selectedFilterId = it }
        )

        Spacer(modifier = Modifier.height(16.dp))

        if (selectedFilterId != "adrs") {
            val filteredPrs = when (selectedFilterId) {
                "blocked_prs" -> prItems.filter {
                    it.severity == ActionSeverity.Danger || it.pingPongCycles >= 4
                }
                else -> prItems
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

            if (executionState is ActionExecutionState.Submitting) {
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                Spacer(modifier = Modifier.height(12.dp))
            }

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
                        isActionable = pr.hasActionablePullRequestId,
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
                    val rangeText =
                        "Showing ${startIndex + 1}-$endIndex of ${filteredPrs.size} PRs"
                    PaginationFooter(
                        currentPage = currentPage,
                        totalPages = totalPages,
                        showingRangeText = rangeText,
                        onPageSelected = { currentPage = it }
                    )
                }
            }
        } else {
            // ADR Governance Section
            when (val state = adrUiState) {
                is AdrUiState.Loading -> {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
                is AdrUiState.Forbidden -> {
                    Card(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                        shape = RoundedCornerShape(16.dp),
                        colors = CardDefaults.cardColors(containerColor = DarkSurface)
                    ) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(32.dp),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(72.dp)
                                    .clip(CircleShape)
                                    .background(DangerContainer),
                                contentAlignment = Alignment.Center
                            ) {
                                Icon(
                                    imageVector = Icons.Default.Lock,
                                    contentDescription = "403 Forbidden",
                                    tint = Danger,
                                    modifier = Modifier.size(36.dp)
                                )
                            }

                            Spacer(modifier = Modifier.height(16.dp))

                            Text(
                                text = "403 Access Denied",
                                style = MaterialTheme.typography.headlineMedium,
                                color = TextLight,
                                fontWeight = FontWeight.Bold,
                                textAlign = TextAlign.Center
                            )

                            Spacer(modifier = Modifier.height(8.dp))

                            Text(
                                text = state.message,
                                style = MaterialTheme.typography.bodyMedium,
                                color = GrayText,
                                textAlign = TextAlign.Center
                            )
                        }
                    }
                }
                is AdrUiState.Empty -> {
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
                                text = "No Pending ADRs",
                                style = MaterialTheme.typography.headlineMedium,
                                color = TextLight,
                                fontWeight = FontWeight.Bold
                            )
                            Spacer(modifier = Modifier.height(8.dp))
                            Text(
                                text = "There are no architectural decision records " +
                                    "requiring governance review.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = GrayText,
                                textAlign = TextAlign.Center
                            )
                        }
                    }
                }
                is AdrUiState.Error -> {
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
                                text = "Error Loading ADR Queue",
                                style = MaterialTheme.typography.titleLarge,
                                color = Danger,
                                fontWeight = FontWeight.Bold
                            )
                            Spacer(modifier = Modifier.height(8.dp))
                            Text(
                                text = state.message,
                                style = MaterialTheme.typography.bodyMedium,
                                color = GrayText,
                                textAlign = TextAlign.Center
                            )
                        }
                    }
                }
                is AdrUiState.Success -> {
                    val adrItems = state.items.sortedByDescending { it.createdAt }
                    var currentAdrPage by remember(selectedFilterId) { mutableIntStateOf(1) }
                    val adrPageSize = 6
                    val totalAdrPages =
                        (adrItems.size + adrPageSize - 1).coerceAtLeast(1) / adrPageSize
                    val startAdrIndex = (currentAdrPage - 1) * adrPageSize
                    val endAdrIndex = (startAdrIndex + adrPageSize).coerceAtMost(adrItems.size)
                    val pagedAdrs = if (adrItems.isNotEmpty() && startAdrIndex < adrItems.size) {
                        adrItems.subList(startAdrIndex, endAdrIndex)
                    } else {
                        emptyList()
                    }

                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        pagedAdrs.forEach { adr ->
                            AdrCardItem(
                                adr = adr,
                                onInspectDiffClick = {
                                    selectedAdrId = adr.id
                                    resolvedAdrViewModel?.loadDiff(adr.id)
                                    activeSheetMode = "adr_diff"
                                }
                            )
                        }

                        if (totalAdrPages > 1) {
                            Spacer(modifier = Modifier.height(8.dp))
                            val rangeText =
                                "Showing ${startAdrIndex + 1}-$endAdrIndex of ${adrItems.size} ADRs"
                            PaginationFooter(
                                currentPage = currentAdrPage,
                                totalPages = totalAdrPages,
                                showingRangeText = rangeText,
                                onPageSelected = { currentAdrPage = it }
                            )
                        }
                    }
                }
            }
        }
    }

    val selectedPr = prItems.find { it.rawId == selectedPrId }
    val selectedAdrItem = (adrUiState as? AdrUiState.Success)?.items?.find {
        it.id == selectedAdrId
    }

    when (activeSheetMode) {
        "nudge" -> {
            NudgeBiometricSheet(
                prId = selectedPr?.id ?: selectedPrId,
                prTitle = selectedPr?.title ?: "PR: Auth JWT refresh token rotation",
                authorHandle = selectedPr?.authorHandle ?: "@alex_k",
                reviewerHandle = selectedPr?.reviewerHandle ?: "@thijn_lead",
                reviewers = reviewersList,
                slackReviewers = slackReviewers,
                discordReviewers = discordReviewers,
                hasSlackMappings = hasSlackMappings,
                hasDiscordMappings = hasDiscordMappings,
                selectedProvider = selectedProvider,
                onProviderSelected = { provider ->
                    resolvedViewModel?.setSelectedProvider(provider)
                },
                onDismissRequest = { activeSheetMode = null },
                onAuthorizeClick = { targetReviewer ->
                    resolvedViewModel?.setPendingAction(
                        type = ActionType.Nudge,
                        prId = selectedPr?.pullRequestId ?: selectedPrId,
                        targetReviewer = targetReviewer,
                        provider = selectedProvider
                    )
                    triggerBiometricOrExecute()
                }
            )
        }
        "reassign" -> {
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
                        prId = selectedPr?.pullRequestId ?: selectedPrId,
                        targetReviewer = targetReviewer,
                        previousReviewer = selectedPr?.reviewerHandle
                    )
                    triggerBiometricOrExecute()
                }
            )
        }
        "adr_diff" -> {
            AdrDiffSheet(
                onDismissRequest = {
                    activeSheetMode = null
                    resolvedAdrViewModel?.clearDiffState()
                },
                diffState = adrDiffState,
                onApproveClick = { diff ->
                    selectedAdrId = diff.id
                    activeSheetMode = "adr_approve"
                },
                onRejectClick = { diff ->
                    selectedAdrId = diff.id
                    activeSheetMode = "adr_reject"
                }
            )
        }
        "adr_approve" -> {
            AdrBiometricSheet(
                actionType = AdrActionType.Approve,
                adrTitle = selectedAdrItem?.title ?: "Architectural Decision Record",
                adrId = selectedAdrId,
                onDismissRequest = { activeSheetMode = null },
                onAuthorizeClick = { rationale ->
                    resolvedAdrViewModel?.setPendingAction(
                        type = AdrActionType.Approve,
                        adrId = selectedAdrId,
                        rationale = rationale
                    )
                    triggerBiometricOrExecute()
                }
            )
        }
        "adr_reject" -> {
            AdrBiometricSheet(
                actionType = AdrActionType.Reject,
                adrTitle = selectedAdrItem?.title ?: "Architectural Decision Record",
                adrId = selectedAdrId,
                onDismissRequest = { activeSheetMode = null },
                onAuthorizeClick = { rationale ->
                    resolvedAdrViewModel?.setPendingAction(
                        type = AdrActionType.Reject,
                        adrId = selectedAdrId,
                        rationale = rationale
                    )
                    triggerBiometricOrExecute()
                }
            )
        }
    }
}