package com.manta.mobile.core.network

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class GithubDiscordMappingDto(
    val id: String = "",
    @SerialName("github_login") val githubLogin: String = "",
    @SerialName("discord_user_id") val discordUserId: String = ""
)
