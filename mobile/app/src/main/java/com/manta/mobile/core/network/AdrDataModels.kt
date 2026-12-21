package com.manta.mobile.core.network

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class ADRStatusCountsDto(
    @SerialName("pending_review") val pendingReview: Int = 0,
    val approved: Int = 0,
    val rejected: Int = 0,
    val quarantined: Int = 0,
    val draft: Int = 0
)

@Serializable
data class ADRQueueItemDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("project_id") val projectId: String = "",
    @SerialName("source_repository_id") val sourceRepositoryId: String? = null,
    @SerialName("repository_name") val repositoryName: String? = null,
    @SerialName("file_path") val filePath: String? = null,
    @SerialName("source_commit_sha") val sourceCommitSha: String? = null,
    val title: String = "",
    @SerialName("decision_summary") val decisionSummary: String? = null,
    @SerialName("architecture_pattern") val architecturePattern: String? = null,
    val visibility: String = "tenant_private",
    val status: String = "pending_review",
    @SerialName("sanitization_verified") val sanitizationVerified: Boolean = false,
    @SerialName("is_indexed") val isIndexed: Boolean = false,
    @SerialName("redaction_count") val redactionCount: Int = 0,
    @SerialName("redaction_categories") val redactionCategories: Map<String, Int> = emptyMap(),
    @SerialName("approved_by") val approvedBy: String? = null,
    @SerialName("approved_at") val approvedAt: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = ""
)

@Serializable
data class ADRListResponseDto(
    val items: List<ADRQueueItemDto> = emptyList(),
    val total: Int = 0,
    val counts: ADRStatusCountsDto = ADRStatusCountsDto()
)

@Serializable
data class ADRDiffLineDto(
    @SerialName("line_type") val lineType: String = "equal", // equal, removed, added
    @SerialName("raw_line") val rawLine: String? = null,
    @SerialName("sanitized_line") val sanitizedLine: String? = null
)

@Serializable
data class ADRDiffResponseDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("project_id") val projectId: String = "",
    @SerialName("repository_name") val repositoryName: String? = null,
    @SerialName("file_path") val filePath: String? = null,
    val title: String = "",
    @SerialName("decision_summary") val decisionSummary: String? = null,
    @SerialName("architecture_pattern") val architecturePattern: String? = null,
    val visibility: String = "tenant_private",
    val status: String = "pending_review",
    @SerialName("sanitization_verified") val sanitizationVerified: Boolean = false,
    @SerialName("redaction_count") val redactionCount: Int = 0,
    @SerialName("raw_markdown") val rawMarkdown: String? = null,
    @SerialName("sanitized_text") val sanitizedText: String = "",
    @SerialName("diff_lines") val diffLines: List<ADRDiffLineDto> = emptyList(),
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = ""
)

@Serializable
data class ADRApproveRequestDto(
    val rationale: String? = null,
    @SerialName("sanitization_confirmed") val sanitizationConfirmed: Boolean = true
)

@Serializable
data class ADRRejectRequestDto(val rationale: String? = null)

@Serializable
data class ADRDecisionResponseDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    val status: String = "",
    @SerialName("sanitization_verified") val sanitizationVerified: Boolean = false,
    val visibility: String = "tenant_private",
    @SerialName("approved_by") val approvedBy: String? = null,
    @SerialName("approved_at") val approvedAt: String? = null,
    @SerialName("embedding_queued") val embeddingQueued: Boolean = false,
    @SerialName("embedding_job_id") val embeddingJobId: String? = null,
    val rationale: String? = null,
    @SerialName("updated_at") val updatedAt: String = ""
)
