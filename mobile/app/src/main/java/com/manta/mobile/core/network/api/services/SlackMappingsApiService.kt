package com.manta.mobile.core.network.api.services

import com.manta.mobile.core.network.GithubSlackMappingDto
import retrofit2.Response
import retrofit2.http.GET

interface SlackMappingsApiService {
    @GET("slack/mappings/")
    suspend fun listSlackMappings(): Response<List<GithubSlackMappingDto>>
}
