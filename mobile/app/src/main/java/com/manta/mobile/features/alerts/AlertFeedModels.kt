package com.manta.mobile.features.alerts

import com.manta.mobile.ui.cards.ActionSeverity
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

@Serializable
data class AlertItem(
    val id: String,
    val seq: String,
    val eventType: String,
    val title: String,
    val summary: String,
    val severity: ActionSeverity,
    val projectId: String?,
    val tenantId: String,
    val occurredAt: String,
    val eventId: String = id,
    val pullRequestId: String? = null,
    val description: String = summary,
    val serviceTag: String = "production",
    val badgeText: String = eventType,
    val sourcePlatform: String = "System",
    val timeAgo: String = occurredAt,
    val authorHandle: String = "@system",
    val pingPongCycles: Int = 0,
    val reviewerHandle: String = "@lead",
    val riskType: String? = null
) {
    val isPullRequest: Boolean
        get() {
            if (eventType.startsWith("deployment", ignoreCase = true) ||
                eventType.contains("deploy", ignoreCase = true) ||
                riskType?.contains("DEPLOY", ignoreCase = true) == true ||
                title.contains("Deployment", ignoreCase = true)
            ) {
                return false
            }
            return riskType.equals("STALE_PR", ignoreCase = true) ||
                eventType.startsWith("pull_request", ignoreCase = true) ||
                eventType.equals("pr", ignoreCase = true) ||
                badgeText.contains("Stale", ignoreCase = true) ||
                title.contains("PR #", ignoreCase = true) ||
                title.contains("Pull Request", ignoreCase = true)
        }

    val hasActionablePullRequestId: Boolean
        get() = isPullRequest && !pullRequestId.isNullOrBlank()

    constructor(
        id: String,
        seq: String,
        eventType: String,
        title: String,
        summary: String,
        severity: String,
        projectId: String?,
        tenantId: String,
        occurredAt: String
    ) : this(
        id = id,
        seq = seq,
        eventType = eventType,
        title = title,
        summary = summary,
        severity = when (severity.uppercase()) {
            "CRITICAL", "HIGH", "SEV-1", "DANGER" -> ActionSeverity.Danger
            "MEDIUM", "SEV-2", "ALERT" -> ActionSeverity.Alert
            else -> ActionSeverity.Info
        },
        projectId = projectId,
        tenantId = tenantId,
        occurredAt = occurredAt
    )
}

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
