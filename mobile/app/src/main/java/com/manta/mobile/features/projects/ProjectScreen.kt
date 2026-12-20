package com.manta.mobile.features.projects

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.RocketLaunch
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.manta.mobile.core.network.AlertsWebSocketClient
import com.manta.mobile.core.network.RetrofitClientFactory
import com.manta.mobile.core.network.api.services.ProjectApiService
import com.manta.mobile.core.theme.ui.AppBackground
import com.manta.mobile.core.theme.ui.CyanText
import com.manta.mobile.core.theme.ui.Danger
import com.manta.mobile.core.theme.ui.DangerContainer
import com.manta.mobile.core.theme.ui.DarkSurface
import com.manta.mobile.core.theme.ui.GrayText
import com.manta.mobile.core.theme.ui.TextLight
import com.manta.mobile.data.auth.AuthState
import com.manta.mobile.data.auth.JwtUtils
import com.manta.mobile.data.dashboard.DashboardSyncRepository
import com.manta.mobile.features.auth.AuthRepository
import com.manta.mobile.ui.FilterPillItem
import com.manta.mobile.ui.FilterPillRow
import com.manta.mobile.ui.PaginationFooter
import com.manta.mobile.ui.buttons.PrimaryButton
import com.manta.mobile.ui.cards.DeploymentStatus
import com.manta.mobile.ui.cards.DoraMetricsGrid
import com.manta.mobile.ui.cards.TimeLogCard

@Preview
@Composable
fun ProjectScreen(
    modifier: Modifier = Modifier,
    viewModel: ProjectViewModel? = null,
    authRepository: AuthRepository? = null,
    selectedProjectId: String = ""
) {
    var selectedEnvId by remember { mutableStateOf("all") }

    val resolvedViewModel = viewModel ?: authRepository?.let { repo ->
        androidx.lifecycle.viewmodel.compose.viewModel(
            factory = object : androidx.lifecycle.ViewModelProvider.Factory {
                @Suppress("UNCHECKED_CAST")
                override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T {
                    val projectApiService =
                        RetrofitClientFactory.createAuthenticatedService<ProjectApiService>(repo)
                    val webSocketClient = AlertsWebSocketClient(
                        authRepository = repo,
                        tokenProvider = { repo.getAccessToken() },
                        tenantIdProvider = {
                            val session =
                                (repo.authState.value as? AuthState.Authenticated)?.session
                            session?.tenantId
                                ?: JwtUtils.parseClaims(repo.getAccessToken() ?: "")?.tenantId
                        },
                        lastSeqProvider = { tenantId -> repo.getLastSeq(tenantId) }
                    )
                    val dashboardSyncRepository = DashboardSyncRepository(
                        authRepository = repo,
                        projectApiService = projectApiService,
                        webSocketClient = webSocketClient
                    )
                    return ProjectViewModel(dashboardSyncRepository, webSocketClient) as T
                }
            }
        )
    }

    LaunchedEffect(selectedProjectId, resolvedViewModel) {
        if (selectedProjectId.isNotBlank()) {
            resolvedViewModel?.loadProject(selectedProjectId)
        }
    }

    val defaultPreviewState = remember {
        ProjectUiState.Success(
            projectId = "preview-proj",
            generatedAt = "Just now",
            dora = com.manta.mobile.core.network.DoraMetricsResponseDto(
                aggregates = com.manta.mobile.core.network.DoraAggregatesDto(
                    deploymentFrequencyPerDay = 2.4,
                    leadTimeHours = 12.5,
                    changeFailureRatePct = 0.0,
                    mttrHours = 1.2
                )
            ),
            activeRisks = emptyList(),
            recentDeployments = listOf(
                com.manta.mobile.core.network.DeploymentStatusDto(
                    id = "dep-1",
                    environment = "PRODUCTION",
                    status = "SUCCESS",
                    commitSha = "a1b2c3d",
                    serviceName = "auth-service",
                    version = "v2.4.2",
                    deployedAt = "14m ago",
                    duration = "2m 14s",
                    authorName = "Alex Vance",
                    branchName = "main"
                )
            )
        )
    }

    val uiState by (
        resolvedViewModel?.uiState?.collectAsState()
            ?: remember {
                mutableStateOf(
                    if (selectedProjectId.isBlank()) {
                        ProjectUiState.NoProjectSelected
                    } else {
                        defaultPreviewState
                    }
                )
            }
        )

    val envPills = listOf(
        FilterPillItem("all", "All Environments"),
        FilterPillItem("production", "Production"),
        FilterPillItem("staging", "Staging")
    )

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(AppBackground)
            .testTag("screen_project")
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 12.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Deployment Status",
                        style = MaterialTheme.typography.headlineLarge,
                        color = TextLight,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = "Continuous Delivery & DORA Velocity metrics",
                        style = MaterialTheme.typography.bodySmall,
                        color = GrayText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                Spacer(modifier = Modifier.width(8.dp))
                IconButton(onClick = { resolvedViewModel?.refresh() }) {
                    Icon(
                        imageVector = Icons.Default.Refresh,
                        contentDescription = "Reload DORA Metrics",
                        tint = TextLight
                    )
                }
            }

            Spacer(modifier = Modifier.height(16.dp))

            FilterPillRow(
                items = envPills,
                selectedId = selectedEnvId,
                onItemSelected = { selectedEnvId = it }
            )

            Spacer(modifier = Modifier.height(16.dp))

            when (val state = uiState) {
                is ProjectUiState.Loading -> {
                    Column(modifier = Modifier.fillMaxWidth()) {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                        Spacer(modifier = Modifier.height(16.dp))
                        repeat(4) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(100.dp)
                                    .padding(vertical = 4.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(DarkSurface.copy(alpha = 0.5f))
                            )
                        }
                    }
                }

                is ProjectUiState.NoProjectSelected -> {
                    Card(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                        shape = RoundedCornerShape(16.dp),
                        colors = CardDefaults.cardColors(containerColor = DarkSurface)
                    ) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(32.dp),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            Text(
                                text = "Select a Project",
                                style = MaterialTheme.typography.headlineMedium,
                                color = TextLight,
                                fontWeight = FontWeight.Bold
                            )
                            Spacer(modifier = Modifier.height(8.dp))
                            Text(
                                text = "Choose a project from the top header dropdown " +
                                    "to view metrics.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = GrayText,
                                textAlign = TextAlign.Center
                            )
                        }
                    }
                }

                is ProjectUiState.Empty -> {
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
                                    .background(DarkSurface),
                                contentAlignment = Alignment.Center
                            ) {
                                Icon(
                                    imageVector = Icons.Default.RocketLaunch,
                                    contentDescription = "No Deployments",
                                    tint = CyanText,
                                    modifier = Modifier.size(36.dp)
                                )
                            }

                            Spacer(modifier = Modifier.height(16.dp))

                            Text(
                                text = "No Active Pipelines",
                                style = MaterialTheme.typography.headlineMedium,
                                color = TextLight,
                                fontWeight = FontWeight.Bold,
                                textAlign = TextAlign.Center
                            )

                            Spacer(modifier = Modifier.height(8.dp))

                            Text(
                                text = "There are no active or recent continuous delivery " +
                                    "pipelines recorded for this environment",
                                style = MaterialTheme.typography.bodyMedium,
                                color = GrayText,
                                textAlign = TextAlign.Center
                            )
                        }
                    }
                }

                is ProjectUiState.Error -> {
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
                                    imageVector = Icons.Default.Warning,
                                    contentDescription = "Error",
                                    tint = Danger,
                                    modifier = Modifier.size(36.dp)
                                )
                            }

                            Spacer(modifier = Modifier.height(16.dp))

                            Text(
                                text = if (state.isForbidden) {
                                    "Access Denied"
                                } else {
                                    "Error Loading Data"
                                },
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

                            Spacer(modifier = Modifier.height(24.dp))

                            PrimaryButton(
                                text = "Retry",
                                onClick = { resolvedViewModel?.refresh() },
                                icon = Icons.Default.Refresh
                            )
                        }
                    }
                }

                is ProjectUiState.Success -> {
                    Column {
                        val dora = state.dora

                        DoraMetricsGrid(dora = dora)

                        Spacer(modifier = Modifier.height(24.dp))

                        Text(
                            text = "Recent Deployments",
                            style = MaterialTheme.typography.titleLarge,
                            color = TextLight,
                            fontWeight = FontWeight.Bold
                        )

                        Spacer(modifier = Modifier.height(12.dp))

                        val filteredDeployments = state.recentDeployments.filter { dep ->
                            when (selectedEnvId) {
                                "production" -> dep.environment.equals(
                                    "production",
                                    ignoreCase = true
                                )
                                "staging" -> dep.environment.equals("staging", ignoreCase = true)
                                else -> true
                            }
                        }

                        if (filteredDeployments.isEmpty()) {
                            Text(
                                text = "No deployments found for this environment.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = GrayText
                            )
                        } else {
                            var currentPage by remember(selectedEnvId) { mutableIntStateOf(1) }
                            val pageSize = 8
                            val totalPages = (filteredDeployments.size + pageSize - 1) / pageSize
                            val startIndex = (currentPage - 1) * pageSize
                            val endIndex = (startIndex + pageSize).coerceAtMost(
                                filteredDeployments.size
                            )
                            val pagedDeployments =
                                if (filteredDeployments.isNotEmpty() &&
                                    startIndex < filteredDeployments.size
                                ) {
                                    filteredDeployments.subList(startIndex, endIndex)
                                } else {
                                    emptyList()
                                }

                            pagedDeployments.forEach { dep ->
                                val status = when (dep.status.uppercase()) {
                                    "SUCCESS" -> DeploymentStatus.Success
                                    "FAILED", "FAILURE" -> DeploymentStatus.FailedRollback
                                    else -> DeploymentStatus.InProgress
                                }

                                TimeLogCard(
                                    status = status,
                                    environment = dep.environment.uppercase(),
                                    commitHash = dep.commitSha.takeIf { it.isNotBlank() }?.take(7),
                                    serviceName = dep.serviceName.takeIf { it.isNotBlank() },
                                    version = dep.version.takeIf { it.isNotBlank() },
                                    timeAgo = dep.deployedAt.ifBlank { "Just now" },
                                    duration = dep.duration.ifBlank { "2m" },
                                    authorName = dep.authorName.ifBlank { "System" },
                                    branchName = dep.branchName.ifBlank { "main" },
                                    errorMessage = dep.errorMessage
                                )

                                Spacer(modifier = Modifier.height(8.dp))
                            }

                            if (totalPages > 1) {
                                Spacer(modifier = Modifier.height(8.dp))
                                val rangeText = "Showing ${startIndex + 1}-$endIndex of " +
                                    "${filteredDeployments.size} deployments"
                                PaginationFooter(
                                    currentPage = currentPage,
                                    totalPages = totalPages,
                                    showingRangeText = rangeText,
                                    onPageSelected = { currentPage = it }
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
