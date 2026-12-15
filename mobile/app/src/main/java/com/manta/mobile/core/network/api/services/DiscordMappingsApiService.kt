package com.manta.mobile.core.network.api.services

import com.manta.mobile.core.network.GithubDiscordMappingDto
import retrofit2.Response
import retrofit2.http.GET

interface DiscordMappingsApiService {
    @GET("discord/mappings/")
    suspend fun listDiscordMappings(): Response<List<GithubDiscordMappingDto>>
}
