package com.manta.mobile.core.network

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class NudgeDiscordRequest(
    @SerialName("reviewer_github_login") val reviewerGithubLogin: String,
    val message: String? = null
)

@Serializable
data class NudgeDiscordResponse(
    @SerialName("pull_request_id") val pullRequestId: String,
    @SerialName("reviewer_github_login") val reviewerGithubLogin: String,
    @SerialName("discord_user_id") val discordUserId: String,
    @SerialName("delivery_mode") val deliveryMode: String = "dm",
    @SerialName("channel_id") val channelId: String = "",
    @SerialName("message_id") val messageId: String? = null,
    val delivered: Boolean = true
)
