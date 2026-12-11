package com.manta.mobile.core.network

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class DashboardRiskDto(
    val id: String = "",
    val type: String = "",
    val severity: String = "",
    val status: String = "",
    @SerialName("subject_type") val subjectType: String = "",
    @SerialName("subject_id") val subjectId: String = "",
    @SerialName("created_at") val createdAt: String = ""
)

@Serializable
data class DeploymentStatusDto(
    val id: String = "",
    val environment: String = "production",
    val status: String = "SUCCESS",
    @SerialName("commit_sha") val commitSha: String = "",
    @SerialName("service_name") val serviceName: String = "",
    val version: String = "",
    @SerialName("deployed_at") val deployedAt: String = "",
    val duration: String = "",
    @SerialName("author_name") val authorName: String = "",
    @SerialName("branch_name") val branchName: String = "",
    @SerialName("error_message") val errorMessage: String? = null
)

@Serializable
data class DoraAggregatesDto(
    @SerialName("lead_time_hours") val leadTimeHours: Double? = null,
    @SerialName("deployment_frequency_per_day") val deploymentFrequencyPerDay: Double? = null,
    @SerialName("change_failure_rate_pct") val changeFailureRatePct: Double? = null,
    @SerialName("mttr_hours") val mttrHours: Double? = null
)

@Serializable
data class DoraDailyPointDto(
    val date: String = "",
    @SerialName("lead_time_hours") val leadTimeHours: Double? = null,
    @SerialName("deployment_frequency_per_day") val deploymentFrequencyPerDay: Double? = null,
    @SerialName("change_failure_rate_pct") val changeFailureRatePct: Double? = null,
    @SerialName("mttr_hours") val mttrHours: Double? = null
)

@Serializable
data class DoraMetricsResponseDto(
    @SerialName("project_id") val projectId: String = "",
    val window: String = "14d",
    @SerialName("authoritative_deployment_signal") val authoritativeDeploymentSignal: String = "",
    val aggregates: DoraAggregatesDto = DoraAggregatesDto(),
    val notes: List<String> = emptyList(),
    val trend: List<DoraDailyPointDto> = emptyList()
)

@Serializable
data class DashboardStateResponse(
    @SerialName("project_id") val projectId: String = "",
    @SerialName("generated_at") val generatedAt: String = "",
    val dora: DoraMetricsResponseDto = DoraMetricsResponseDto(),
    @SerialName("active_risks") val activeRisks: List<DashboardRiskDto> = emptyList(),
    @SerialName("recent_deployments") val recentDeployments: List<DeploymentStatusDto> =
        emptyList(),
    @SerialName("last_seq") val lastSeq: String = ""
)
