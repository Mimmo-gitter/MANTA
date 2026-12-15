package com.manta.mobile.core.network.api.services

import com.manta.mobile.core.network.NudgeDiscordRequest
import com.manta.mobile.core.network.NudgeDiscordResponse
import com.manta.mobile.core.network.NudgeSlackRequest
import com.manta.mobile.core.network.NudgeSlackResponse
import com.manta.mobile.core.network.ReassignReviewerRequest
import com.manta.mobile.core.network.ReassignReviewerResponse
import retrofit2.Response
import retrofit2.http.Body
import retrofit2.http.POST
import retrofit2.http.Path

interface PullRequestApiService {
    @POST("pull-requests/{pr_id}/reassign-reviewer/")
    suspend fun reassignReviewer(
        @Path("pr_id") prId: String,
        @Body payload: ReassignReviewerRequest
    ): Response<ReassignReviewerResponse>

    @POST("pull-requests/{pr_id}/nudge-slack/")
    suspend fun nudgeSlack(
        @Path("pr_id") prId: String,
        @Body payload: NudgeSlackRequest
    ): Response<NudgeSlackResponse>

    @POST("pull-requests/{pr_id}/nudge-discord/")
    suspend fun nudgeDiscord(
        @Path("pr_id") prId: String,
        @Body payload: NudgeDiscordRequest
    ): Response<NudgeDiscordResponse>
}
