package com.manta.mobile.ui.navigation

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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.navigation.NavDestination.Companion.hierarchy
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import com.manta.mobile.core.network.ProjectItemResponse
import com.manta.mobile.core.security.BiometricPromptManager
import com.manta.mobile.core.theme.ui.AppBackground
import com.manta.mobile.core.theme.ui.MutedText
import com.manta.mobile.core.theme.ui.SecondaryTransparent
import com.manta.mobile.core.theme.ui.TextLight
import com.manta.mobile.features.actions.ActionsScreen
import com.manta.mobile.features.alerts.AlertsScreen
import com.manta.mobile.features.alerts.AlertsViewModel
import com.manta.mobile.features.alerts.MessageRepository
import com.manta.mobile.features.auth.AuthRepository
import com.manta.mobile.features.projects.ProjectScreen
import com.manta.mobile.features.settings.SettingsScreen
import com.manta.mobile.ui.AppHeader
import com.manta.mobile.ui.sheets.AlertDetailSheet
import com.manta.mobile.ui.sheets.NudgeBiometricSheet
import com.manta.mobile.ui.sheets.ReassignBiometricSheet

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NavShell(
    authRepository: AuthRepository? = null,
    fcmToken: String? = null,
    biometricPromptManager: BiometricPromptManager? = null,
    initialAlertId: String? = null
) {
    val navController = rememberNavController()
    var selectedProject by remember { mutableStateOf<ProjectItemResponse?>(null) }
    var selectedAlertIdSheet by remember { mutableStateOf<String?>(null) }
    var activeSheetMode by remember { mutableStateOf<String?>(null) } // "nudge" or "reassign"

    LaunchedEffect(initialAlertId) {
        if (!initialAlertId.isNullOrBlank()) {
            selectedAlertIdSheet = initialAlertId
        }
    }

    val sharedAlertsViewModel: AlertsViewModel? = authRepository?.let { repo ->
        androidx.lifecycle.viewmodel.compose.viewModel(
            factory = object : androidx.lifecycle.ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T =
                    AlertsViewModel(repo) as T
            }
        )
    }

    Scaffold(
        topBar = {
            AppHeader(
                authRepository = authRepository,
                selectedProjectName = selectedProject?.name ?: "Select your project",
                onProjectSelected = { proj ->
                    selectedProject = proj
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
                    selectedProjectId = selectedProject?.id ?: ""
                )
            }
            composable(NavItem.Actions.route) {
                ActionsScreen(
                    authRepository = authRepository,
                    biometricPromptManager = biometricPromptManager,
                    alertsViewModel = sharedAlertsViewModel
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

    if (selectedAlertIdSheet != null) {
        val entry = MessageRepository.getAlert(selectedAlertIdSheet!!)
        AlertDetailSheet(
            onDismissRequest = { selectedAlertIdSheet = null },
            onNudgeClick = { activeSheetMode = "nudge" },
            onReassignClick = { activeSheetMode = "reassign" },
            idNumber = "#${selectedAlertIdSheet?.takeLast(4) ?: "1402"}",
            title = entry.title,
            badgeText = entry.badgeText.ifBlank { "⚠ 54h stuck (${entry.severity} SLA breach)" },
            serviceTag = entry.serviceTag,
            authorHandle = entry.authorHandle,
            reviewerHandle = entry.reviewerHandle,
            pingPongCycles = entry.pingPongCycles,
            descriptionBody = entry.description,
            isPullRequest = true
        )
    }

    if (activeSheetMode == "nudge") {
        NudgeBiometricSheet(
            prId = "#${selectedAlertIdSheet?.takeLast(4) ?: "1402"}",
            onDismissRequest = { activeSheetMode = null },
            onAuthorizeClick = { targetReviewer ->
                activeSheetMode = null
                selectedAlertIdSheet = null
            }
        )
    } else if (activeSheetMode == "reassign") {
        ReassignBiometricSheet(
            prId = "#${selectedAlertIdSheet?.takeLast(4) ?: "1402"}",
            onDismissRequest = { activeSheetMode = null },
            onAuthorizeClick = { targetReviewer ->
                activeSheetMode = null
                selectedAlertIdSheet = null
            }
        )
    }
}
