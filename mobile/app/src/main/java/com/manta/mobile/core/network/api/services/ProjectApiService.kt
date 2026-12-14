package com.manta.mobile.core.network.api.services

import com.manta.mobile.core.network.DashboardStateResponse
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import retrofit2.Response
import retrofit2.http.GET
import retrofit2.http.Path

@Serializable
data class ProjectItemResponse(
    val id: String = "",
    val name: String = "",
    val slug: String = "",
    @SerialName("alert_count") val alertCount: Int = 0
)

interface ProjectApiService {
    @GET("projects/")
    suspend fun getProjects(): Response<List<ProjectItemResponse>>

    @GET("projects/{project_id}/dashboard-state/")
    suspend fun getDashboardState(
        @Path("project_id") projectId: String
    ): Response<DashboardStateResponse>
}
