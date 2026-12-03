package com.manta.mobile.features.alerts

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

enum class StreamConnectionStatus(val label: String) {
    Disconnected("OFFLINE"),
    Connecting("CONNECTING"),
    Connected("LIVE"),
    Reconnecting("RECONNECTING"),
    Resyncing("RESYNCING"),
    Error("ERROR")
}

data class AlertItem(
    val id: String,
    val seq: String,
    val eventType: String,
    val title: String,
    val summary: String,
    val severity: String,
    val projectId: String?,
    val tenantId: String,
    val occurredAt: String
)

data class AlertFeedUiState(
    val alerts: List<AlertItem> = emptyList(),
    val lastSeq: String? = null,
    val connectionStatus: StreamConnectionStatus = StreamConnectionStatus.Disconnected,
    val resyncCount: Int = 0,
    val errorMessage: String? = null
)

@Serializable
data class DashboardRiskDto(
    val id: String,
    val type: String,
    val severity: String,
    val status: String,
    @SerialName("subject_type") val subjectType: String,
    @SerialName("subject_id") val subjectId: String,
    @SerialName("created_at") val createdAt: String
)

@Serializable
data class DashboardStateSnapshot(
    @SerialName("project_id") val projectId: String,
    @SerialName("last_seq") val lastSeq: String,
    @SerialName("active_risks") val activeRisks: List<DashboardRiskDto> = emptyList()
)

@Serializable
data class StreamResumePayload(
    val type: String = "resume",
    @SerialName("last_seq") val lastSeq: String
)
