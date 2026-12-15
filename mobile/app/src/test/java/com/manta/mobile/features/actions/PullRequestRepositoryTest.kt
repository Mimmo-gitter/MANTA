package com.manta.mobile.features.actions

import com.manta.mobile.core.network.GithubSlackMappingDto
import com.manta.mobile.core.network.NudgeSlackRequest
import com.manta.mobile.core.network.NudgeSlackResponse
import com.manta.mobile.core.network.ReassignReviewerRequest
import com.manta.mobile.core.network.ReassignReviewerResponse
import com.manta.mobile.core.network.api.services.PullRequestApiService
import com.manta.mobile.core.network.api.services.SlackMappingsApiService
import kotlinx.coroutines.test.runTest
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import retrofit2.Response

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PullRequestRepositoryTest {

    private class FakePullRequestApiService(
        var reassignResponse: Response<ReassignReviewerResponse>? = null,
        var nudgeResponse: Response<NudgeSlackResponse>? = null
    ) : PullRequestApiService {
        override suspend fun reassignReviewer(
            prId: String,
            payload: ReassignReviewerRequest
        ): Response<ReassignReviewerResponse> = reassignResponse ?: Response.success(
            ReassignReviewerResponse(
                pullRequestId = prId,
                requestedReviewer = payload.newReviewerGithubLogin,
                removedReviewer = payload.removeReviewerGithubLogin
            )
        )

        override suspend fun nudgeSlack(
            prId: String,
            payload: NudgeSlackRequest
        ): Response<NudgeSlackResponse> = nudgeResponse ?: Response.success(
            NudgeSlackResponse(
                pullRequestId = prId,
                reviewerGithubLogin = payload.reviewerGithubLogin,
                slackUserId = "U12345",
                delivered = true
            )
        )

        override suspend fun nudgeDiscord(
            prId: String,
            payload: com.manta.mobile.core.network.NudgeDiscordRequest
        ): Response<com.manta.mobile.core.network.NudgeDiscordResponse> = Response.success(
            com.manta.mobile.core.network.NudgeDiscordResponse(
                pullRequestId = prId,
                reviewerGithubLogin = payload.reviewerGithubLogin,
                discordUserId = "D12345",
                deliveryMode = "dm",
                channelId = "C12345",
                messageId = null,
                delivered = true
            )
        )
    }

    private class FakeSlackMappingsApiService(
        var mappingsResponse: Response<List<GithubSlackMappingDto>>? = null
    ) : SlackMappingsApiService {
        override suspend fun listSlackMappings(): Response<List<GithubSlackMappingDto>> =
            mappingsResponse ?: Response.success(
                listOf(
                    GithubSlackMappingDto("id-1", "alex_k", "U111"),
                    GithubSlackMappingDto("id-2", "marcus_lead", "U222")
                )
            )
    }

    @Test
    fun fetchSlackMappings_returnsSuccessList() = runTest {
        val repo = PullRequestRepository(
            FakePullRequestApiService(),
            FakeSlackMappingsApiService()
        )
        val result = repo.fetchSlackMappings()
        assertTrue(result.isSuccess)
        val list = result.getOrNull()!!
        assertEquals(2, list.size)
        assertEquals("alex_k", list[0].githubLogin)
    }

    @Test
    fun nudgeSlack_success_returnsResponse() = runTest {
        val repo = PullRequestRepository(
            FakePullRequestApiService(),
            FakeSlackMappingsApiService()
        )
        val result = repo.nudgeSlack("#1402", "@alex_k", "Please review PR")
        assertTrue(result.isSuccess)
        val resp = result.getOrNull()!!
        assertEquals("alex_k", resp.reviewerGithubLogin)
        assertEquals("U12345", resp.slackUserId)
    }

    @Test
    fun nudgeSlack_unmapped422_parsesErrorDetail() = runTest {
        val errorJson = """
            {
              "detail": {
                "code": "GITHUB_HANDLE_UNMAPPED",
                "github_login": "unknown_user",
                "message": "GitHub handle 'unknown_user' has no Slack mapping. Ask a Tenant Admin to add it under Slack mappings. No Slack message was sent."
              }
            }
        """.trimIndent()
        val errorResponse = Response.error<NudgeSlackResponse>(
            422,
            errorJson.toResponseBody()
        )

        val prApi = FakePullRequestApiService(nudgeResponse = errorResponse)
        val repo = PullRequestRepository(prApi, FakeSlackMappingsApiService())

        val result = repo.nudgeSlack("#1402", "@unknown_user")
        assertTrue(result.isFailure)
        val err = result.exceptionOrNull()?.message
        assertTrue(err?.contains("no Slack mapping") == true)
    }

    @Test
    fun reassignReviewer_success_returnsResponse() = runTest {
        val repo = PullRequestRepository(
            FakePullRequestApiService(),
            FakeSlackMappingsApiService()
        )
        val result = repo.reassignReviewer("#1402", "@marcus_lead", "@thijn_lead")
        assertTrue(result.isSuccess)
        val resp = result.getOrNull()!!
        assertEquals("marcus_lead", resp.requestedReviewer)
        assertEquals("thijn_lead", resp.removedReviewer)
    }
}
