package com.manta.mobile.data.dashboard

import android.util.Log
import com.manta.mobile.core.network.AlertsWebSocketClient
import com.manta.mobile.core.network.DashboardRiskDto
import com.manta.mobile.core.network.DashboardStateResponse
import com.manta.mobile.core.network.DeploymentStatusDto
import com.manta.mobile.core.network.DoraMetricsResponseDto
import com.manta.mobile.core.network.WebSocketControlEvent
import com.manta.mobile.core.network.api.services.ProjectApiService
import com.manta.mobile.data.auth.AuthState
import com.manta.mobile.features.alerts.MessageRepository
import com.manta.mobile.features.auth.AuthRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class ProjectDashboardState(
    val projectId: String = "",
    val generatedAt: String = "",
    val dora: DoraMetricsResponseDto = DoraMetricsResponseDto(),
    val activeRisks: List<DashboardRiskDto> = emptyList(),
    val recentDeployments: List<DeploymentStatusDto> = emptyList(),
    val lastSeq: String = "",
    val isLoading: Boolean = false,
    val isResyncing: Boolean = false,
    val error: String? = null,
    val isForbidden: Boolean = false
)

class DashboardSyncRepository(
    private val authRepository: AuthRepository,
    private val projectApiService: ProjectApiService,
    private val webSocketClient: AlertsWebSocketClient,
    private val scope: CoroutineScope = CoroutineScope(Dispatchers.IO + Job())
) {
    private val _dashboardState = MutableStateFlow(ProjectDashboardState())
    val dashboardState: StateFlow<ProjectDashboardState> = _dashboardState.asStateFlow()

    private val _projectRiskCounts = MutableStateFlow<Map<String, Int>>(emptyMap())
    val projectRiskCounts: StateFlow<Map<String, Int>> = _projectRiskCounts.asStateFlow()

    private val _syncResult = MutableSharedFlow<Result<DashboardStateResponse>>()
    val syncResult: SharedFlow<Result<DashboardStateResponse>> = _syncResult.asSharedFlow()

    private var activeProjectId: String = ""
    private var fetchJob: Job? = null
    private val projectDeploymentsMap = mutableMapOf<String, List<DeploymentStatusDto>>()

    init {
        scope.launch {
            webSocketClient.controlEvents.collect { event ->
                when (event) {
                    is WebSocketControlEvent.ReplayGap -> {
                        Log.w(
                            TAG,
                            "Received REPLAY_GAP control event (${event.reason}). Triggering resync..."
                        )
                        if (activeProjectId.isNotBlank()) {
                            fetchDashboardState(activeProjectId, isResync = true)
                        }
                    }
                }
            }
        }

        scope.launch {
            authRepository.authState.collect { authState ->
                if (authState !is AuthState.Authenticated) {
                    activeProjectId = ""
                    fetchJob?.cancel()
                    _dashboardState.value = ProjectDashboardState()
                }
            }
        }
    }

    fun fetchDashboardState(projectId: String, isResync: Boolean = false) {
        if (projectId.isBlank()) return
        activeProjectId = projectId

        fetchJob?.cancel()
        fetchJob = scope.launch {
            val currentState = _dashboardState.value
            _dashboardState.value = currentState.copy(
                projectId = projectId,
                isLoading = !isResync && currentState.projectId != projectId,
                isResyncing = isResync,
                error = null,
                isForbidden = false
            )

            try {
                val response = projectApiService.getDashboardState(projectId)
                val body = response.body()

                if (response.isSuccessful && body != null) {
                    if (activeProjectId != projectId) return@launch

                    _projectRiskCounts.update { it + (projectId to body.activeRisks.size) }

                    Log.d(
                        TAG,
                        "Dashboard state fetched successfully for project $projectId: " +
                            "DORA aggregates=${body.dora.aggregates}, " +
                            "Active Risks count=${body.activeRisks.size}, " +
                            "Recent Deployments count=${body.recentDeployments.size}, " +
                            "Recent Deployments=${body.recentDeployments}"
                    )

                    val currentAuth = authRepository.authState.value
                    val tenantId = (currentAuth as? AuthState.Authenticated)?.session?.tenantId
                    if (!tenantId.isNullOrBlank() && body.lastSeq.isNotBlank()) {
                        authRepository.saveLastSeq(tenantId, body.lastSeq)
                    }
                    if (body.activeRisks.isNotEmpty()) {
                        MessageRepository.ingestActiveRisks(
                            activeRisks = body.activeRisks,
                            defaultProjectId = projectId
                        )
                    }

                    val trendDeployments = body.dora.trend
                        .filter { day ->
                            val freq = day.deploymentFrequencyPerDay ?: 0.0
                            val cfr = day.changeFailureRatePct ?: 0.0
                            freq > 0.0 || cfr > 0.0
                        }
                        .sortedByDescending { it.date }
                        .map { day ->
                            val freq = day.deploymentFrequencyPerDay ?: 0.0
                            val cfr = day.changeFailureRatePct ?: 0.0
                            val mttr = day.mttrHours ?: 0.0
                            val lead = day.leadTimeHours ?: 0.0

                            val (status, desc) = when {
                                freq == 0.0 && cfr > 0.0 -> {
                                    "FAILED" to "Recovered in ${"%.1f".format(mttr)}h"
                                }
                                freq > 0.0 && cfr == 0.0 -> {
                                    "SUCCESS" to "Lead time: ${"%.1f".format(lead)}h"
                                }
                                else -> {
                                    "FAILED" to (
                                        "CFR: ${"%.1f".format(cfr)}% | " +
                                            "Lead time: ${"%.1f".format(lead)}h"
                                        )
                                }
                            }

                            DeploymentStatusDto(
                                id = day.date,
                                environment = body.dora.authoritativeDeploymentSignal.ifBlank {
                                    "github_deployments_api"
                                },
                                status = status,
                                commitSha = "",
                                serviceName = "",
                                version = "",
                                deployedAt = day.date,
                                duration = desc,
                                authorName = "System",
                                branchName = ""
                            )
                        }

                    val baseDeployments = body.recentDeployments.ifEmpty {
                        trendDeployments
                    }

                    projectDeploymentsMap[projectId] = baseDeployments

                    _dashboardState.value = ProjectDashboardState(
                        projectId = body.projectId.ifBlank { projectId },
                        generatedAt = body.generatedAt,
                        dora = body.dora,
                        activeRisks = body.activeRisks,
                        recentDeployments = baseDeployments,
                        lastSeq = body.lastSeq,
                        isLoading = false,
                        isResyncing = false,
                        error = null,
                        isForbidden = false
                    )

                    _syncResult.emit(Result.success(body))

                    if (isResync && body.lastSeq.isNotBlank()) {
                        webSocketClient.reconnectWithLastSeq(body.lastSeq)
                    }
                } else {
                    val code = response.code()
                    val errorBodyStr = response.errorBody()?.string() ?: ""
                    Log.e(
                        TAG,
                        "Failed to fetch dashboard state: HTTP $code, errorBody=$errorBodyStr"
                    )
                    val isForbidden = code == 403
                    val errorMessage = if (isForbidden) {
                        "Forbidden: You do not have project-membership permissions for this project."
                    } else {
                        "Failed to load dashboard state (HTTP $code)."
                    }
                    _dashboardState.value = _dashboardState.value.copy(
                        isLoading = false,
                        isResyncing = false,
                        error = errorMessage,
                        isForbidden = isForbidden
                    )
                    _syncResult.emit(Result.failure(Exception(errorMessage)))
                }
            } catch (e: Exception) {
                Log.e(TAG, "Network error fetching dashboard state: ${e.message}", e)
                val errorMessage = e.localizedMessage ?: "Network connection error."
                _dashboardState.value = _dashboardState.value.copy(
                    isLoading = false,
                    isResyncing = false,
                    error = errorMessage,
                    isForbidden = false
                )
                _syncResult.emit(Result.failure(e))
            }
        }
    }

    fun updateRecentDeployment(
        targetProjectId: String = activeProjectId,
        newDeployment: DeploymentStatusDto
    ) {
        val target = targetProjectId.ifBlank { activeProjectId }
        val currentList = (
            projectDeploymentsMap[target]
                ?: _dashboardState.value.recentDeployments
            ).toMutableList()
        val index = currentList.indexOfFirst { item ->
            (item.id.isNotBlank() && item.id == newDeployment.id) ||
                (item.commitSha.isNotBlank() && item.commitSha == newDeployment.commitSha)
        }
        if (index >= 0) {
            currentList[index] = newDeployment
        } else {
            currentList.add(0, newDeployment)
        }
        projectDeploymentsMap[target] = currentList

        if (target == activeProjectId || activeProjectId.isBlank()) {
            _dashboardState.value = _dashboardState.value.copy(
                recentDeployments = currentList
            )
        }
    }

    companion object {
        private const val TAG = "DashboardSyncRepo"
    }
}
