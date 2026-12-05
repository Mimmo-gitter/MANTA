package com.manta.mobile.features.actions

import android.util.Log
import com.manta.mobile.core.network.GithubSlackMappingDto
import com.manta.mobile.core.network.NudgeSlackRequest
import com.manta.mobile.core.network.NudgeSlackResponse
import com.manta.mobile.core.network.PullRequestApiService
import com.manta.mobile.core.network.ReassignReviewerRequest
import com.manta.mobile.core.network.ReassignReviewerResponse
import com.manta.mobile.core.network.SlackMappingsApiService
import com.manta.mobile.core.network.UnmappedHandleErrorResponse
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import retrofit2.Response

class PullRequestRepository(
    private val pullRequestApiService: PullRequestApiService,
    private val slackMappingsApiService: SlackMappingsApiService,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO
) {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }

    suspend fun fetchSlackMappings(): Result<List<GithubSlackMappingDto>> =
        withContext(ioDispatcher) {
            try {
                val response = slackMappingsApiService.listSlackMappings()
                if (response.isSuccessful && response.body() != null) {
                    Log.d(
                        TAG,
                        "Slack mappings fetched successfully (${response.body()?.size} items)"
                    )
                    Result.success(response.body()!!)
                } else {
                    if (response.code() == 403) {
                        Log.i(
                            TAG,
                            "Slack mappings endpoint returned 403 Forbidden " +
                                "(restricted to TENANT_ADMIN). " +
                                "SCRUM_MASTER / mobile user will use default reviewers list."
                        )
                    } else {
                        Log.w(TAG, "Failed to fetch Slack mappings (${response.code()})")
                    }
                    Result.success(emptyList())
                }
            } catch (e: Exception) {
                Log.e(TAG, "Error fetching Slack mappings: ${e.message}", e)
                Result.success(emptyList())
            }
        }

    private fun cleanPrId(prId: String): String = prId.removePrefix("#")

    private fun cleanGithubLogin(login: String): String = login.substringBefore(" ")
        .substringBefore("(")
        .removePrefix("@")
        .trim()
        .replace('_', '-')

    suspend fun reassignReviewer(
        prId: String,
        newReviewer: String,
        removeReviewer: String? = null
    ): Result<ReassignReviewerResponse> = withContext(ioDispatcher) {
        val targetPrId = cleanPrId(prId)
        val cleanNew = cleanGithubLogin(newReviewer)
        val cleanRemove = removeReviewer?.let { cleanGithubLogin(it) }?.takeIf {
            it.isNotBlank()
        }
        val request = ReassignReviewerRequest(
            newReviewerGithubLogin = cleanNew,
            removeReviewerGithubLogin = cleanRemove
        )

        Log.d(
            TAG,
            "Sending POST /api/v1/pull-requests/$targetPrId/reassign-reviewer payload=$request"
        )

        try {
            val response = pullRequestApiService.reassignReviewer(targetPrId, request)
            Log.d(TAG, "reassignReviewer response code=${response.code()}")
            if (response.isSuccessful && response.body() != null) {
                Log.d(TAG, "reassignReviewer succeeded: ${response.body()}")
                Result.success(response.body()!!)
            } else {
                val errorMessage = parseErrorMessage(response)
                Log.w(TAG, "reassignReviewer failed: $errorMessage")
                Result.failure(Exception(errorMessage))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Exception during reassignReviewer: ${e.message}", e)
            Result.failure(e)
        }
    }

    suspend fun nudgeSlack(
        prId: String,
        reviewer: String,
        message: String? = null
    ): Result<NudgeSlackResponse> = withContext(ioDispatcher) {
        val targetPrId = cleanPrId(prId)
        val cleanRev = cleanGithubLogin(reviewer)
        val request = NudgeSlackRequest(
            reviewerGithubLogin = cleanRev,
            message = message?.takeIf { it.isNotBlank() }
        )

        Log.d(
            TAG,
            "Sending POST /api/v1/pull-requests/$targetPrId/nudge-slack payload=$request"
        )

        try {
            val response = pullRequestApiService.nudgeSlack(targetPrId, request)
            Log.d(TAG, "nudgeSlack response code=${response.code()}")
            if (response.isSuccessful && response.body() != null) {
                Log.d(TAG, "nudgeSlack succeeded: ${response.body()}")
                Result.success(response.body()!!)
            } else {
                val errorMessage = parseErrorMessage(response)
                Log.w(TAG, "nudgeSlack failed: $errorMessage")
                Result.failure(Exception(errorMessage))
            }
        } catch (e: Exception) {
            Log.e(TAG, "Exception during nudgeSlack: ${e.message}", e)
            Result.failure(e)
        }
    }

    private fun <T> parseErrorMessage(response: Response<T>): String {
        val code = response.code()
        val errorBodyStr = response.errorBody()?.string() ?: ""
        Log.d(TAG, "HTTP $code raw error body: '$errorBodyStr'")

        if (code == 422 && errorBodyStr.isNotBlank()) {
            val parsed = runCatching {
                json.decodeFromString<UnmappedHandleErrorResponse>(errorBodyStr)
            }.getOrNull()
            val detail = parsed?.detail
            if (detail?.message != null) {
                return detail.message
            }
            if (detail?.githubLogin != null) {
                return "GitHub handle '${detail.githubLogin}' has no Slack mapping. " +
                    "Ask a Tenant Admin to add it under Slack mappings."
            }
        }

        return when (code) {
            404 -> "Pull request not found."
            409 -> "Missing integration configuration."
            502 -> "Downstream API error (GitHub/Slack)."
            else -> "Action failed (HTTP $code)."
        }
    }

    companion object {
        private const val TAG = "PullRequestRepository"
    }
}
