package com.manta.mobile.features.actions

import android.util.Log
import com.manta.mobile.core.network.GithubSlackMappingDto
import com.manta.mobile.core.network.NudgeSlackRequest
import com.manta.mobile.core.network.NudgeSlackResponse
import com.manta.mobile.core.network.ReassignReviewerRequest
import com.manta.mobile.core.network.ReassignReviewerResponse
import com.manta.mobile.core.network.UnmappedHandleErrorResponse
import com.manta.mobile.core.network.api.services.PullRequestApiService
import com.manta.mobile.core.network.api.services.SlackMappingsApiService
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
                Log.d(TAG, "Executing GET /api/v1/slack/mappings/")
                val response = slackMappingsApiService.listSlackMappings()
                if (response.isSuccessful && response.body() != null) {
                    val body = response.body()!!
                    Log.d(
                        TAG,
                        "GET /api/v1/slack/mappings/ succeeded (${body.size} items): $body"
                    )
                    Result.success(body)
                } else {
                    val code = response.code()
                    val errorStr = response.errorBody()?.string() ?: ""
                    if (code == 403) {
                        Log.w(
                            TAG,
                            "GET /api/v1/slack/mappings/ 403 Forbidden: $errorStr " +
                                "(Requires TENANT_ADMIN / SCRUM_MASTER permissions)."
                        )
                    } else {
                        Log.w(
                            TAG,
                            "Failed GET /api/v1/slack/mappings/: HTTP $code, body='$errorStr'"
                        )
                    }
                    Result.success(emptyList())
                }
            } catch (e: Exception) {
                Log.e(TAG, "Error executing GET /api/v1/slack/mappings/: ${e.message}", e)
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
            "Executing POST /api/v1/pull-requests/$targetPrId/reassign-reviewer/ payload=$request"
        )

        try {
            val response = pullRequestApiService.reassignReviewer(targetPrId, request)
            if (response.isSuccessful && response.body() != null) {
                Log.d(
                    TAG,
                    "reassignReviewer succeeded (HTTP ${response.code()}): ${response.body()}"
                )
                Result.success(response.body()!!)
            } else {
                val errorMessage = parseErrorMessage(response)
                Log.w(TAG, "reassignReviewer failed (HTTP ${response.code()}): $errorMessage")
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
            "Executing POST /api/v1/pull-requests/$targetPrId/nudge-slack/ payload=$request"
        )

        try {
            val response = pullRequestApiService.nudgeSlack(targetPrId, request)
            if (response.isSuccessful && response.body() != null) {
                Log.d(TAG, "nudgeSlack succeeded (HTTP ${response.code()}): ${response.body()}")
                Result.success(response.body()!!)
            } else {
                val errorMessage = parseErrorMessage(response)
                Log.w(TAG, "nudgeSlack failed (HTTP ${response.code()}): $errorMessage")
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
        private const val TAG = "SlackEndpoints"
    }
}
