package com.manta.mobile.core.network

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class ReassignReviewerRequest(
    @SerialName("new_reviewer_github_login") val newReviewerGithubLogin: String,
    @SerialName("remove_reviewer_github_login") val removeReviewerGithubLogin: String? = null
)

@Serializable
data class ReassignReviewerResponse(
    @SerialName("pull_request_id") val pullRequestId: String,
    @SerialName("requested_reviewer") val requestedReviewer: String,
    @SerialName("removed_reviewer") val removedReviewer: String? = null
)

@Serializable
data class NudgeSlackRequest(
    @SerialName("reviewer_github_login") val reviewerGithubLogin: String,
    val message: String? = null
)

@Serializable
data class NudgeSlackResponse(
    @SerialName("pull_request_id") val pullRequestId: String,
    @SerialName("reviewer_github_login") val reviewerGithubLogin: String,
    @SerialName("slack_user_id") val slackUserId: String,
    val delivered: Boolean = true
)

@Serializable
data class GithubSlackMappingDto(
    val id: String = "",
    @SerialName("github_login") val githubLogin: String = "",
    @SerialName("slack_user_id") val slackUserId: String = ""
)

@Serializable
data class UnmappedHandleDetail(
    val code: String? = null,
    @SerialName("github_login") val githubLogin: String? = null,
    val message: String? = null
)

@Serializable
data class UnmappedHandleErrorResponse(val detail: UnmappedHandleDetail? = null)
