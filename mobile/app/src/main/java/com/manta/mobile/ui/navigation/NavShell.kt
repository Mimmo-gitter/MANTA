package com.manta.mobile.ui.navigation

import android.widget.Toast
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.navigation.NavDestination.Companion.hierarchy
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import com.manta.mobile.core.network.AlertsWebSocketClient
import com.manta.mobile.core.network.RetrofitClientFactory
import com.manta.mobile.core.network.api.services.AdrApiService
import com.manta.mobile.core.network.api.services.DiscordMappingsApiService
import com.manta.mobile.core.network.api.services.ProjectApiService
import com.manta.mobile.core.network.api.services.ProjectItemResponse
import com.manta.mobile.core.network.api.services.PullRequestApiService
import com.manta.mobile.core.network.api.services.SlackMappingsApiService
import com.manta.mobile.core.security.BiometricPromptManager
import com.manta.mobile.core.theme.ui.AppBackground
import com.manta.mobile.core.theme.ui.MutedText
import com.manta.mobile.core.theme.ui.SecondaryTransparent
import com.manta.mobile.core.theme.ui.TextLight
import com.manta.mobile.data.auth.AuthState
import com.manta.mobile.data.auth.JwtUtils
import com.manta.mobile.data.dashboard.DashboardSyncRepository
import com.manta.mobile.features.actions.ActionType
import com.manta.mobile.features.actions.ActionsScreen
import com.manta.mobile.features.actions.ActionsViewModel
import com.manta.mobile.features.actions.NudgeProvider
import com.manta.mobile.features.actions.PullRequestRepository
import com.manta.mobile.features.adr.AdrApprovalViewModel
import com.manta.mobile.features.adr.AdrRepository
import com.manta.mobile.features.alerts.AlertsScreen
import com.manta.mobile.features.alerts.AlertsViewModel
import com.manta.mobile.features.alerts.MessageRepository
import com.manta.mobile.features.auth.AuthRepository
import com.manta.mobile.features.projects.ProjectScreen
import com.manta.mobile.features.projects.ProjectViewModel
import com.manta.mobile.features.settings.SettingsScreen
import com.manta.mobile.ui.AppHeader
import com.manta.mobile.ui.sheets.AlertDetailSheet
import com.manta.mobile.ui.sheets.NudgeBiometricSheet
import com.manta.mobile.ui.sheets.ReassignBiometricSheet
import com.manta.mobile.ui.sheets.ReviewerOption

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NavShell(
    authRepository: AuthRepository? = null,
    fcmToken: String? = null,
    biometricPromptManager: BiometricPromptManager? = null,
    initialAlertId: String? = null
) {
    val context = LocalContext.current
    val navController = rememberNavController()
    var selectedProject by remember { mutableStateOf<ProjectItemResponse?>(null) }
    var selectedAlertIdSheet by remember { mutableStateOf<String?>(null) }
    var activeSheetMode by remember { mutableStateOf<String?>(null) } // "nudge" or "reassign"

    LaunchedEffect(initialAlertId) {
        if (!initialAlertId.isNullOrBlank()) {
            selectedAlertIdSheet = initialAlertId
        }
    }

    val sharedWebSocketClient = remember(authRepository) {
        authRepository?.let { repo ->
            AlertsWebSocketClient(
                authRepository = repo,
                tokenProvider = { repo.getAccessToken() },
                tenantIdProvider = {
                    val session = (repo.authState.value as? AuthState.Authenticated)?.session
                    session?.tenantId
                        ?: JwtUtils.parseClaims(repo.getAccessToken() ?: "")?.tenantId
                },
                lastSeqProvider = { tenantId -> repo.getLastSeq(tenantId) }
            )
        }
    }

    val sharedDashboardSyncRepository = remember(authRepository, sharedWebSocketClient) {
        if (authRepository != null && sharedWebSocketClient != null) {
            val projectApiService = RetrofitClientFactory
                .createAuthenticatedService<ProjectApiService>(authRepository)
            DashboardSyncRepository(
                authRepository = authRepository,
                projectApiService = projectApiService,
                webSocketClient = sharedWebSocketClient
            )
        } else {
            null
        }
    }

    val sharedProjectViewModel: ProjectViewModel? =
        if (authRepository != null &&
            sharedDashboardSyncRepository != null &&
            sharedWebSocketClient != null
        ) {
            androidx.lifecycle.viewmodel.compose.viewModel(
                factory = object : androidx.lifecycle.ViewModelProvider.Factory {
                    @Suppress("UNCHECKED_CAST")
                    override fun <T : androidx.lifecycle.ViewModel> create(
                        modelClass: Class<T>
                    ): T = ProjectViewModel(
                        sharedDashboardSyncRepository,
                        sharedWebSocketClient
                    ) as T
                }
            )
        } else {
            null
        }

    val sharedAlertsViewModel: AlertsViewModel? =
        if (authRepository != null && sharedWebSocketClient != null) {
            androidx.lifecycle.viewmodel.compose.viewModel(
                factory = object : androidx.lifecycle.ViewModelProvider.Factory {
                    @Suppress("UNCHECKED_CAST")
                    override fun <T : androidx.lifecycle.ViewModel> create(
                        modelClass: Class<T>
                    ): T = AlertsViewModel(
                        authRepository = authRepository,
                        webSocketClient = sharedWebSocketClient,
                        dashboardSyncRepository = sharedDashboardSyncRepository
                    ) as T
                }
            )
        } else {
            null
        }

    val sharedActionsViewModel: ActionsViewModel? = authRepository?.let { repo ->
        androidx.lifecycle.viewmodel.compose.viewModel(
            factory = object : androidx.lifecycle.ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T {
                    val prApi = RetrofitClientFactory
                        .createAuthenticatedService<PullRequestApiService>(repo)
                    val slackApi = RetrofitClientFactory
                        .createAuthenticatedService<SlackMappingsApiService>(repo)
                    val discordApi = RetrofitClientFactory
                        .createAuthenticatedService<DiscordMappingsApiService>(repo)
                    val repository = PullRequestRepository(
                        prApi,
                        slackApi,
                        kotlinx.coroutines.Dispatchers.IO,
                        discordApi
                    )
                    return ActionsViewModel(repository) as T
                }
            }
        )
    }

    val sharedAdrViewModel: AdrApprovalViewModel? = authRepository?.let { repo ->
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
        sharedAlertsViewModel?.alerts?.collectAsState()
            ?: remember { mutableStateOf(emptyList()) }
        )
    val fcmAlerts by MessageRepository.alertsFlow.collectAsState()

    val removedPrIds by (
        sharedActionsViewModel?.removedPrIds?.collectAsState()
            ?: remember { mutableStateOf(emptySet()) }
        )

    val selectedProvider by (
        sharedActionsViewModel?.selectedProvider?.collectAsState()
            ?: remember { mutableStateOf(NudgeProvider.Slack) }
        )

    val slackReviewers by (
        sharedActionsViewModel?.slackReviewers?.collectAsState()
            ?: remember { mutableStateOf(emptyList()) }
        )

    val discordReviewers by (
        sharedActionsViewModel?.discordReviewers?.collectAsState()
            ?: remember { mutableStateOf(emptyList()) }
        )

    val hasSlackMappings by (
        sharedActionsViewModel?.hasSlackMappings?.collectAsState()
            ?: remember { mutableStateOf(true) }
        )

    val hasDiscordMappings by (
        sharedActionsViewModel?.hasDiscordMappings?.collectAsState()
            ?: remember { mutableStateOf(true) }
        )

    val projectRiskCounts by (
        sharedDashboardSyncRepository?.projectRiskCounts?.collectAsState()
            ?: remember { mutableStateOf(emptyMap()) }
        )

    val notificationCount = remember(liveAlerts, fcmAlerts, removedPrIds) {
        val activeAlerts = (liveAlerts + fcmAlerts).distinctBy { it.id.removePrefix("#") }
        activeAlerts.count { alert ->
            val cleanId = alert.id.removePrefix("#")
            val cleanPrId = alert.pullRequestId?.removePrefix("#")
            !removedPrIds.contains(cleanId) &&
                !removedPrIds.contains("#$cleanId") &&
                (
                    cleanPrId == null ||
                        (!removedPrIds.contains(cleanPrId) && !removedPrIds.contains("#$cleanPrId"))
                    )
        }
    }

    val reviewersList by (
        sharedActionsViewModel?.reviewers?.collectAsState()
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

    LaunchedEffect(sharedActionsViewModel) {
        sharedActionsViewModel?.userMessage?.collect { msg ->
            Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
        }
    }

    LaunchedEffect(removedPrIds, liveAlerts, fcmAlerts) {
        if (removedPrIds.isNotEmpty()) {
            removedPrIds.forEach { id ->
                sharedAlertsViewModel?.removeAlert(id)
                MessageRepository.removeAlert(id, context)
            }
        }
    }

    LaunchedEffect(biometricPromptManager, sharedActionsViewModel, sharedAdrViewModel) {
        biometricPromptManager?.promptResults?.collect { result ->
            when (result) {
                is BiometricPromptManager.BiometricResult.AuthenticationSuccess -> {
                    sharedActionsViewModel?.executePendingActionOnBiometricSuccess()
                    sharedAdrViewModel?.executePendingActionOnBiometricSuccess()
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

    Scaffold(
        topBar = {
            AppHeader(
                authRepository = authRepository,
                selectedProjectName = selectedProject?.name ?: "Select your project",
                onProjectSelected = { proj ->
                    selectedProject = proj
                },
                projectRiskCounts = projectRiskCounts,
                notificationCount = notificationCount,
                onNotificationClick = {
                    navController.navigate(NavItem.Alerts.route) {
                        popUpTo(navController.graph.findStartDestination().id) {
                            saveState = true
                        }
                        launchSingleTop = true
                        restoreState = true
                    }
                }
            )
        },
        bottomBar = {
            NavigationBar(
                containerColor = AppBackground,
                contentColor = TextLight
            ) {
                val navBackStackEntry by navController.currentBackStackEntryAsState()
                val currentDestination = navBackStackEntry?.destination

                navItems.forEach { item ->
                    val selected =
                        currentDestination?.hierarchy?.any { it.route == item.route } == true
                    NavigationBarItem(
                        selected = selected,
                        onClick = {
                            navController.navigate(item.route) {
                                popUpTo(navController.graph.findStartDestination().id) {
                                    saveState = true
                                }
                                launchSingleTop = true
                                restoreState = true
                            }
                        },
                        icon = {
                            Icon(imageVector = item.icon, contentDescription = item.title)
                        },
                        label = {
                            Text(
                                text = item.title,
                                style = MaterialTheme.typography.labelMedium
                            )
                        },
                        colors = NavigationBarItemDefaults.colors(
                            selectedIconColor = TextLight,
                            selectedTextColor = TextLight,
                            indicatorColor = SecondaryTransparent,
                            unselectedIconColor = MutedText,
                            unselectedTextColor = MutedText
                        )
                    )
                }
            }
        }
    ) { innerPadding ->
        NavHost(
            navController = navController,
            startDestination = NavItem.Alerts.route,
            modifier = Modifier.padding(innerPadding)
        ) {
            composable(NavItem.Alerts.route) {
                AlertsScreen(
                    authRepository = authRepository,
                    alertsViewModel = sharedAlertsViewModel,
                    onNavigateToProject = {
                        navController.navigate(NavItem.Project.route) {
                            popUpTo(navController.graph.findStartDestination().id) {
                                saveState = true
                            }
                            launchSingleTop = true
                            restoreState = true
                        }
                    },
                    onInspectAction = { alertId ->
                        selectedAlertIdSheet = alertId
                    }
                )
            }
            composable(NavItem.Project.route) {
                ProjectScreen(
                    authRepository = authRepository,
                    viewModel = sharedProjectViewModel,
                    selectedProjectId = selectedProject?.id ?: ""
                )
            }
            composable(NavItem.Actions.route) {
                ActionsScreen(
                    authRepository = authRepository,
                    biometricPromptManager = biometricPromptManager,
                    actionsViewModel = sharedActionsViewModel,
                    alertsViewModel = sharedAlertsViewModel,
                    adrApprovalViewModel = sharedAdrViewModel
                )
            }
            composable(NavItem.Settings.route) {
                SettingsScreen(
                    authRepository = authRepository,
                    fcmToken = fcmToken
                )
            }
        }
    }

    val selectedAlert = selectedAlertIdSheet?.let { targetId ->
        liveAlerts.find { it.id == targetId }
            ?: fcmAlerts.find { it.id == targetId }
            ?: MessageRepository.getAlert(targetId)
    }

    LaunchedEffect(selectedAlertIdSheet, selectedAlert) {
        if (selectedAlertIdSheet != null && selectedAlert == null) {
            selectedAlertIdSheet = null
            activeSheetMode = null
        }
    }

    if (selectedAlert != null) {
        val rawId = selectedAlert.id.removePrefix("#")
        val displayPrNumber = "#" + rawId.substringBefore("-")

        AlertDetailSheet(
            onDismissRequest = {
                selectedAlertIdSheet = null
                activeSheetMode = null
            },
            onNudgeClick = {
                if (selectedAlert.isPullRequest) {
                    activeSheetMode = "nudge"
                }
            },
            onReassignClick = {
                if (selectedAlert.isPullRequest) {
                    activeSheetMode = "reassign"
                }
            },
            idNumber = displayPrNumber,
            title = selectedAlert.title,
            badgeText = selectedAlert.badgeText.ifBlank {
                "⚠ ${selectedAlert.severity} SLA breach"
            },
            serviceTag = selectedAlert.serviceTag,
            sourcePlatform = selectedAlert.sourcePlatform,
            authorHandle = selectedAlert.authorHandle,
            reviewerHandle = selectedAlert.reviewerHandle,
            pingPongCycles = selectedAlert.pingPongCycles,
            descriptionBody = selectedAlert.description,
            isPullRequest = selectedAlert.isPullRequest,
            isActionable = selectedAlert.isPullRequest && selectedAlert.hasActionablePullRequestId
        )

        val triggerBiometricOrExecute: () -> Unit = {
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
            selectedAlertIdSheet = null
        }

        if (selectedAlert.isPullRequest && activeSheetMode == "nudge") {
            NudgeBiometricSheet(
                prId = displayPrNumber,
                prTitle = selectedAlert.title,
                authorHandle = selectedAlert.authorHandle,
                reviewerHandle = selectedAlert.reviewerHandle,
                reviewers = reviewersList,
                slackReviewers = slackReviewers,
                discordReviewers = discordReviewers,
                hasSlackMappings = hasSlackMappings,
                hasDiscordMappings = hasDiscordMappings,
                selectedProvider = selectedProvider,
                onProviderSelected = { provider ->
                    sharedActionsViewModel?.setSelectedProvider(provider)
                },
                onDismissRequest = { activeSheetMode = null },
                onAuthorizeClick = { targetReviewer ->
                    sharedActionsViewModel?.setPendingAction(
                        type = ActionType.Nudge,
                        prId = selectedAlert.pullRequestId ?: selectedAlert.id,
                        targetReviewer = targetReviewer,
                        provider = selectedProvider
                    )
                    triggerBiometricOrExecute()
                }
            )
        } else if (selectedAlert.isPullRequest && activeSheetMode == "reassign") {
            ReassignBiometricSheet(
                prId = displayPrNumber,
                prTitle = selectedAlert.title,
                authorHandle = selectedAlert.authorHandle,
                reviewerHandle = selectedAlert.reviewerHandle,
                reviewers = reviewersList,
                onDismissRequest = { activeSheetMode = null },
                onAuthorizeClick = { targetReviewer ->
                    sharedActionsViewModel?.setPendingAction(
                        type = ActionType.Reassign,
                        prId = selectedAlert.pullRequestId ?: selectedAlert.id,
                        targetReviewer = targetReviewer,
                        previousReviewer = selectedAlert.reviewerHandle.takeUnless {
                            it == "@lead" || it.isBlank()
                        }
                    )
                    triggerBiometricOrExecute()
                }
            )
        }
    }
}
