package com.manta.mobile.features.actions

import com.manta.mobile.core.network.GithubDiscordMappingDto
import com.manta.mobile.core.network.GithubSlackMappingDto
import com.manta.mobile.core.network.NudgeDiscordRequest
import com.manta.mobile.core.network.NudgeDiscordResponse
import com.manta.mobile.core.network.NudgeSlackRequest
import com.manta.mobile.core.network.NudgeSlackResponse
import com.manta.mobile.core.network.ReassignReviewerRequest
import com.manta.mobile.core.network.ReassignReviewerResponse
import com.manta.mobile.core.network.api.services.DiscordMappingsApiService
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
        var nudgeResponse: Response<NudgeSlackResponse>? = null,
        var nudgeDiscordResponse: Response<NudgeDiscordResponse>? = null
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
            payload: NudgeDiscordRequest
        ): Response<NudgeDiscordResponse> = nudgeDiscordResponse ?: Response.success(
            NudgeDiscordResponse(
                pullRequestId = prId,
                reviewerGithubLogin = payload.reviewerGithubLogin,
                discordUserId = "D12345",
                deliveryMode = "dm",
                channelId = "C12345",
                messageId = "M12345",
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

    private class FakeDiscordMappingsApiService(
        var mappingsResponse: Response<List<GithubDiscordMappingDto>>? = null
    ) : DiscordMappingsApiService {
        override suspend fun listDiscordMappings(): Response<List<GithubDiscordMappingDto>> =
            mappingsResponse ?: Response.success(
                listOf(
                    GithubDiscordMappingDto("id-d1", "alex_k", "D111"),
                    GithubDiscordMappingDto("id-d2", "olena_dev", "D222")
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
    fun fetchDiscordMappings_returnsSuccessList() = runTest {
        val repo = PullRequestRepository(
            FakePullRequestApiService(),
            FakeSlackMappingsApiService(),
            discordMappingsApiService = FakeDiscordMappingsApiService()
        )
        val result = repo.fetchDiscordMappings()
        assertTrue(result.isSuccess)
        val list = result.getOrNull()!!
        assertEquals(2, list.size)
        assertEquals("alex_k", list[0].githubLogin)
        assertEquals("D111", list[0].discordUserId)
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
    fun nudgeDiscord_success_returnsResponse() = runTest {
        val repo = PullRequestRepository(
            FakePullRequestApiService(),
            FakeSlackMappingsApiService(),
            discordMappingsApiService = FakeDiscordMappingsApiService()
        )
        val result = repo.nudgeDiscord("#1402", "@alex_k", "Review PR on Discord")
        assertTrue(result.isSuccess)
        val resp = result.getOrNull()!!
        assertEquals("alex_k", resp.reviewerGithubLogin)
        assertEquals("D12345", resp.discordUserId)
        assertEquals("dm", resp.deliveryMode)
    }

    @Test
    fun nudgeDiscord_channelMentionFallback_returnsResponse() = runTest {
        val fallbackResponse = Response.success(
            NudgeDiscordResponse(
                pullRequestId = "1402",
                reviewerGithubLogin = "olena_dev",
                discordUserId = "D222",
                deliveryMode = "channel_mention",
                channelId = "C99999",
                messageId = "M99999",
                delivered = true
            )
        )
        val prApi = FakePullRequestApiService(nudgeDiscordResponse = fallbackResponse)
        val repo =
            PullRequestRepository(
                prApi,
                FakeSlackMappingsApiService(),
                discordMappingsApiService = FakeDiscordMappingsApiService()
            )

        val result = repo.nudgeDiscord("#1402", "@olena_dev")
        assertTrue(result.isSuccess)
        val resp = result.getOrNull()!!
        assertEquals("channel_mention", resp.deliveryMode)
        assertEquals("C99999", resp.channelId)
    }

    @Test
    fun nudgeDiscord_unmapped422_parsesErrorDetail() = runTest {
        val errorJson = """
            {
              "detail": {
                "code": "GITHUB_HANDLE_UNMAPPED",
                "github_login": "unknown_discord_user",
                "message": "GitHub handle 'unknown_discord_user' has no Discord mapping. Ask a Tenant Admin to add it under Discord mappings."
              }
            }
        """.trimIndent()
        val errorResponse = Response.error<NudgeDiscordResponse>(
            422,
            errorJson.toResponseBody()
        )

        val prApi = FakePullRequestApiService(nudgeDiscordResponse = errorResponse)
        val repo =
            PullRequestRepository(
                prApi,
                FakeSlackMappingsApiService(),
                discordMappingsApiService = FakeDiscordMappingsApiService()
            )

        val result = repo.nudgeDiscord("#1402", "@unknown_discord_user")
        assertTrue(result.isFailure)
        val err = result.exceptionOrNull()?.message
        assertTrue(err?.contains("no Discord mapping") == true)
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
