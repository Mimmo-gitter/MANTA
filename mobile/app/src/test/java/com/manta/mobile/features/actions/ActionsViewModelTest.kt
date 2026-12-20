package com.manta.mobile.features.actions

import com.manta.mobile.core.network.GithubSlackMappingDto
import com.manta.mobile.core.network.NudgeSlackRequest
import com.manta.mobile.core.network.NudgeSlackResponse
import com.manta.mobile.core.network.ReassignReviewerRequest
import com.manta.mobile.core.network.ReassignReviewerResponse
import com.manta.mobile.core.network.api.services.PullRequestApiService
import com.manta.mobile.core.network.api.services.SlackMappingsApiService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import retrofit2.Response

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalCoroutinesApi::class)
@Config(sdk = [34])
class ActionsViewModelTest {

    private val testDispatcher = UnconfinedTestDispatcher()

    private class FakePrApi : PullRequestApiService {
        override suspend fun reassignReviewer(
            prId: String,
            payload: ReassignReviewerRequest
        ): Response<ReassignReviewerResponse> = Response.success(
            ReassignReviewerResponse(
                pullRequestId = prId,
                requestedReviewer = payload.newReviewerGithubLogin,
                removedReviewer = payload.removeReviewerGithubLogin
            )
        )

        override suspend fun nudgeSlack(
            prId: String,
            payload: NudgeSlackRequest
        ): Response<NudgeSlackResponse> = Response.success(
            NudgeSlackResponse(
                pullRequestId = prId,
                reviewerGithubLogin = payload.reviewerGithubLogin,
                slackUserId = "U999",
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
                discordUserId = "D999",
                deliveryMode = "dm",
                channelId = "C999",
                messageId = null,
                delivered = true
            )
        )
    }

    private class FakeSlackMappingsApi : SlackMappingsApiService {
        override suspend fun listSlackMappings(): Response<List<GithubSlackMappingDto>> =
            Response.success(
                listOf(
                    GithubSlackMappingDto("1", "dev_a", "U100"),
                    GithubSlackMappingDto("2", "dev_b", "U200")
                )
            )
    }

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun viewModel_loadsReviewersFromSlackMappings() = runTest(testDispatcher) {
        val repo = PullRequestRepository(FakePrApi(), FakeSlackMappingsApi(), testDispatcher)
        val viewModel = ActionsViewModel(repo)

        val reviewers = viewModel.reviewers.value
        assertEquals(2, reviewers.size)
        assertEquals("@dev_a", reviewers[0].handle)
    }

    @Test
    fun viewModel_nudgeSlack_dispatchesPendingActionOnBiometricSuccess() = runTest(testDispatcher) {
        val repo = PullRequestRepository(FakePrApi(), FakeSlackMappingsApi(), testDispatcher)
        val viewModel = ActionsViewModel(repo)

        viewModel.setPendingAction(
            type = ActionType.Nudge,
            prId = "#1402",
            targetReviewer = "@dev-a",
            message = "Nudge msg"
        )
        viewModel.executePendingActionOnBiometricSuccess()

        val state = viewModel.executionState.value
        assertTrue(state is ActionExecutionState.Success)
        val successState = state as ActionExecutionState.Success
        assertTrue(successState.message.contains("@dev-a"))
    }

    @Test
    fun viewModel_reassignReviewer_dispatchesPendingActionOnBiometricSuccess() =
        runTest(testDispatcher) {
            val repo = PullRequestRepository(FakePrApi(), FakeSlackMappingsApi(), testDispatcher)
            val viewModel = ActionsViewModel(repo)

            viewModel.setPendingAction(
                type = ActionType.Reassign,
                prId = "#1402",
                targetReviewer = "@dev-b",
                previousReviewer = "@dev-a"
            )
            viewModel.executePendingActionOnBiometricSuccess()

            val state = viewModel.executionState.value
            assertTrue(state is ActionExecutionState.Success)
            val successState = state as ActionExecutionState.Success
            assertTrue(successState.message.contains("@dev-b"))
        }
}
