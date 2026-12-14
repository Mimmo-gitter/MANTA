package com.manta.mobile.core.network.api.services

import com.manta.mobile.core.network.ADRApproveRequestDto
import com.manta.mobile.core.network.ADRDecisionResponseDto
import com.manta.mobile.core.network.ADRDiffResponseDto
import com.manta.mobile.core.network.ADRListResponseDto
import com.manta.mobile.core.network.ADRRejectRequestDto
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Query

interface AdrApiService {
    @GET("adrs/")
    suspend fun listAdrs(
        @Query("status") status: String? = null,
        @Query("project_id") projectId: String? = null,
        @Query("repository_id") repositoryId: String? = null,
        @Query("limit") limit: Int = 50,
        @Query("offset") offset: Int = 0
    ): Response<ADRListResponseDto>

    @GET("adrs/{adr_id}/diff/")
    suspend fun getAdrDiff(@Path("adr_id") adrId: String): Response<ADRDiffResponseDto>

    @POST("adrs/{adr_id}/approve/")
    suspend fun approveAdr(
        @Path("adr_id") adrId: String,
        @Body payload: ADRApproveRequestDto = ADRApproveRequestDto()
    ): Response<ADRDecisionResponseDto>

    @POST("adrs/{adr_id}/reject/")
    suspend fun rejectAdr(
        @Path("adr_id") adrId: String,
        @Body payload: ADRRejectRequestDto = ADRRejectRequestDto()
    ): Response<ADRDecisionResponseDto>
}
