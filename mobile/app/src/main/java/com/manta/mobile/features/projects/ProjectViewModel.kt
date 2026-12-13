package com.manta.mobile.features.projects

import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.manta.mobile.core.network.AlertsWebSocketClient
import com.manta.mobile.core.network.DashboardRiskDto
import com.manta.mobile.core.network.DeploymentStatusDto
import com.manta.mobile.core.network.DoraMetricsResponseDto
import com.manta.mobile.data.dashboard.DashboardSyncRepository
import com.manta.mobile.data.dashboard.ProjectDashboardState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

sealed interface ProjectUiState {
    data object NoProjectSelected : ProjectUiState
    data object Loading : ProjectUiState
    data object Empty : ProjectUiState
    data class Error(val message: String, val isForbidden: Boolean = false) : ProjectUiState
    data class Success(
        val projectId: String,
        val generatedAt: String,
        val dora: DoraMetricsResponseDto,
        val activeRisks: List<DashboardRiskDto>,
        val recentDeployments: List<DeploymentStatusDto>,
        val isResyncing: Boolean = false
    ) : ProjectUiState
}

class ProjectViewModel(
    private val dashboardSyncRepository: DashboardSyncRepository,
    private val webSocketClient: AlertsWebSocketClient
) : ViewModel() {
    private val _uiState = MutableStateFlow<ProjectUiState>(ProjectUiState.NoProjectSelected)
    val uiState: StateFlow<ProjectUiState> = _uiState.asStateFlow()
    private var currentProjectId: String = ""

    init {
        viewModelScope.launch {
            dashboardSyncRepository.dashboardState.collect { state ->
                _uiState.value = mapStateToUiState(state)
            }
        }

        viewModelScope.launch {
            webSocketClient.incomingFrames.collect { frame ->
                if (frame.type == "event") {
                    val eventType = frame.eventType ?: return@collect
                    if (eventType.startsWith("deployment.")) {
                        val d = extractPayloadData(frame) ?: return@collect
                        val eventProjectId = d.str("project_id") ?: frame.projectId
                        if (!eventProjectId.isNullOrBlank() && eventProjectId != currentProjectId) {
                            return@collect
                        }

                        val env = d.str("environment") ?: "production"
                        val status = when (eventType) {
                            "deployment.failed" -> "FAILED"
                            "deployment.succeeded" -> "SUCCESS"
                            "deployment.recovered" -> "RECOVERED"
                            else -> "IN_PROGRESS"
                        }
                        val commitSha = d.str("commit_sha").orEmpty()
                        val serviceName = d.str("service_name") ?: "service"

                        if (commitSha.isNotBlank()) {
                            Log.d(
                                TAG,
                                "Received live deployment event: commit=$commitSha, status=$status, service=$serviceName"
                            )
                            val newDeployment = DeploymentStatusDto(
                                id = d.str("deployment_id") ?: frame.eventId ?: frame.seq ?: "",
                                environment = env,
                                status = status,
                                commitSha = commitSha,
                                serviceName = serviceName,
                                deployedAt = frame.occurredAt ?: "Just now"
                            )
                            dashboardSyncRepository.updateRecentDeployment(newDeployment)
                        }
                    }
                }
            }
        }

        webSocketClient.connect()
    }

    private fun JsonObject?.str(key: String): String? =
        this?.get(key)?.toString()?.removeSurrounding("\"")?.takeIf {
            it != "null" && it.isNotBlank()
        }

    private fun extractPayloadData(
        frame: com.manta.mobile.core.network.WebSocketIncomingFrame
    ): JsonObject? {
        var currentObj = frame.data ?: return null
        while (true) {
            val rawString = currentObj.str("raw")
            if (!rawString.isNullOrBlank()) {
                val parsed = runCatching {
                    Json.parseToJsonElement(rawString) as? JsonObject
                }.getOrNull()
                if (parsed != null) {
                    val inner = (parsed["data"] as? JsonObject) ?: parsed
                    currentObj = inner
                    continue
                }
            }
            break
        }
        return currentObj
    }

    fun loadProject(projectId: String) {
        if (projectId.isBlank() || projectId == "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa") {
            _uiState.value = ProjectUiState.NoProjectSelected
            return
        }
        currentProjectId = projectId
        dashboardSyncRepository.fetchDashboardState(projectId)
    }

    fun refresh() {
        if (currentProjectId.isNotBlank()) {
            dashboardSyncRepository.fetchDashboardState(currentProjectId, isResync = true)
        }
    }

    private fun mapStateToUiState(state: ProjectDashboardState): ProjectUiState {
        if (state.projectId.isBlank() ||
            state.projectId == "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
        ) {
            return ProjectUiState.NoProjectSelected
        }
        if (state.isLoading) return ProjectUiState.Loading
        if (state.error != null) {
            return ProjectUiState.Error(state.error, isForbidden = state.isForbidden)
        }

        val hasNoDoraData = state.dora.aggregates.leadTimeHours == null &&
            state.dora.aggregates.deploymentFrequencyPerDay == null &&
            state.dora.aggregates.changeFailureRatePct == null &&
            state.dora.aggregates.mttrHours == null
        val hasNoDeployments = state.recentDeployments.isEmpty()
        val hasNoActiveRisks = state.activeRisks.isEmpty()

        if (hasNoDoraData && hasNoDeployments && hasNoActiveRisks) {
            return ProjectUiState.Empty
        }

        return ProjectUiState.Success(
            projectId = state.projectId,
            generatedAt = state.generatedAt,
            dora = state.dora,
            activeRisks = state.activeRisks,
            recentDeployments = state.recentDeployments,
            isResyncing = state.isResyncing
        )
    }

    companion object {
        private const val TAG = "ProjectViewModel"
    }
}
