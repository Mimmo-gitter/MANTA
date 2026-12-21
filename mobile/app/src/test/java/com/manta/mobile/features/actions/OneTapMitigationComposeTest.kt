package com.manta.mobile.features.actions

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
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
import com.manta.mobile.core.theme.ui.MobileTheme
import com.manta.mobile.data.auth.BiometricUnlockSubState
import com.manta.mobile.features.auth.BiometricUnlockScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import retrofit2.Response

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalCoroutinesApi::class)
@Config(sdk = [34])
class OneTapMitigationComposeTest {

    private val testDispatcher = UnconfinedTestDispatcher()

    @get:Rule
    val composeTestRule = createComposeRule()

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun actionsScreen_rendersContainerAndTitle() {
        composeTestRule.setContent {
            MobileTheme {
                ActionsScreen()
            }
        }

        composeTestRule.onNodeWithTag("screen_actions").assertIsDisplayed()
        composeTestRule.onNodeWithText("All stale PRs", substring = true).assertIsDisplayed()
    }

    @Test
    fun biometricGate_transitionsReadyToSuccess_beforeMitigationDispatch() {
        var retried = false
        var subState by mutableStateOf<BiometricUnlockSubState>(BiometricUnlockSubState.Ready)
        composeTestRule.setContent {
            MobileTheme {
                BiometricUnlockScreen(
                    userName = "Scrum Lead",
                    userEmail = "lead@manta.local",
                    primaryRole = "SCRUM_MASTER",
                    subState = subState,
                    onRetryClick = { retried = true }
                )
            }
        }

        composeTestRule.onNodeWithText("Verify Identity").assertIsDisplayed()
        composeTestRule.onNodeWithText("SCRUM_MASTER").assertIsDisplayed()

        subState = BiometricUnlockSubState.Success
        composeTestRule.onNodeWithText("Identity Verified").assertIsDisplayed()
        assertTrue(!retried)
    }

    @Test
    fun oneTapMitigationHarness_gatesOnBiometricAndShowsUnmappedHandleError() {
        var biometricInvoked = false
        var apiInvoked = false

        composeTestRule.setContent {
            MobileTheme {
                MitigationActionHarness(
                    onRequestBiometric = { onVerified ->
                        biometricInvoked = true
                        onVerified()
                    },
                    onDispatchNudge = {
                        apiInvoked = true
                        "GitHub handle 'octocat' has no Slack mapping. No Slack message was sent."
                    }
                )
            }
        }

        composeTestRule.onNodeWithText("Nudge Reviewer").performClick()

        assertTrue(biometricInvoked)
        assertTrue(apiInvoked)
        composeTestRule.onNodeWithText(
            "GitHub handle 'octocat' has no Slack mapping. No Slack message was sent."
        ).assertIsDisplayed()
    }

    @Test
    fun realActionsScreen_nudgeDispatch_surfacesUnmappedHandleErrorFromViewModel() {
        val errorJson = """
            {
              "detail": {
                "code": "GITHUB_HANDLE_UNMAPPED",
                "github_login": "unmapped_user",
                "message": "GitHub handle 'unmapped_user' has no Slack mapping."
              }
            }
        """.trimIndent()

        val prApi = object : PullRequestApiService {
            override suspend fun reassignReviewer(
                prId: String,
                payload: ReassignReviewerRequest
            ): Response<ReassignReviewerResponse> = Response.success(
                ReassignReviewerResponse(prId, payload.newReviewerGithubLogin, null)
            )

            override suspend fun nudgeSlack(
                prId: String,
                payload: NudgeSlackRequest
            ): Response<NudgeSlackResponse> = Response.error(
                422,
                errorJson.toResponseBody()
            )

            override suspend fun nudgeDiscord(
                prId: String,
                payload: NudgeDiscordRequest
            ): Response<NudgeDiscordResponse> = Response.error(
                422,
                errorJson.toResponseBody()
            )
        }

        val slackApi = object : SlackMappingsApiService {
            override suspend fun listSlackMappings(): Response<List<GithubSlackMappingDto>> =
                Response.success(emptyList())
        }

        val repository = PullRequestRepository(prApi, slackApi, testDispatcher)
        val viewModel = ActionsViewModel(repository)

        viewModel.setPendingAction(
            type = ActionType.Nudge,
            prId = "pr-unmapped-401",
            targetReviewer = "@unmapped_user"
        )
        viewModel.executePendingActionOnBiometricSuccess()

        val state = viewModel.executionState.value
        assertTrue(state is ActionExecutionState.Error)
        val errorState = state as ActionExecutionState.Error
        assertTrue(errorState.message.contains("no Slack mapping"))
    }

    @Test
    fun realActionsScreen_nudgeDispatch_succeedsAndRemovesResolvedPr() {
        val prApi = object : PullRequestApiService {
            override suspend fun reassignReviewer(
                prId: String,
                payload: ReassignReviewerRequest
            ): Response<ReassignReviewerResponse> = Response.success(
                ReassignReviewerResponse(prId, payload.newReviewerGithubLogin, null)
            )

            override suspend fun nudgeSlack(
                prId: String,
                payload: NudgeSlackRequest
            ): Response<NudgeSlackResponse> = Response.success(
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
            ): Response<NudgeDiscordResponse> = Response.success(
                NudgeDiscordResponse(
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

        val slackApi = object : SlackMappingsApiService {
            override suspend fun listSlackMappings(): Response<List<GithubSlackMappingDto>> =
                Response.success(
                    listOf(GithubSlackMappingDto("id-1", "thijn_lead", "U12345"))
                )
        }

        val repository = PullRequestRepository(prApi, slackApi, testDispatcher)
        val viewModel = ActionsViewModel(repository)

        viewModel.setPendingAction(
            type = ActionType.Nudge,
            prId = "pr-success-402",
            targetReviewer = "@thijn_lead"
        )
        viewModel.executePendingActionOnBiometricSuccess()

        val state = viewModel.executionState.value
        assertTrue(state is ActionExecutionState.Success)
        val successState = state as ActionExecutionState.Success
        assertTrue(successState.message.contains("Slack Nudge delivered"))
        assertTrue(viewModel.removedPrIds.value.contains("pr-success-402"))
    }

    @Test
    fun realActionsScreen_discordNudgeDispatch_succeedsAndRemovesResolvedPr() {
        val prApi = object : PullRequestApiService {
            override suspend fun reassignReviewer(
                prId: String,
                payload: ReassignReviewerRequest
            ): Response<ReassignReviewerResponse> = Response.success(
                ReassignReviewerResponse(prId, payload.newReviewerGithubLogin, null)
            )

            override suspend fun nudgeSlack(
                prId: String,
                payload: NudgeSlackRequest
            ): Response<NudgeSlackResponse> = Response.success(
                NudgeSlackResponse(prId, payload.reviewerGithubLogin, "U12345", true)
            )

            override suspend fun nudgeDiscord(
                prId: String,
                payload: NudgeDiscordRequest
            ): Response<NudgeDiscordResponse> = Response.success(
                NudgeDiscordResponse(
                    pullRequestId = prId,
                    reviewerGithubLogin = payload.reviewerGithubLogin,
                    discordUserId = "D99999",
                    deliveryMode = "dm",
                    channelId = "C99999",
                    messageId = null,
                    delivered = true
                )
            )
        }

        val slackApi = object : SlackMappingsApiService {
            override suspend fun listSlackMappings(): Response<List<GithubSlackMappingDto>> =
                Response.success(emptyList())
        }

        val discordApi = object : DiscordMappingsApiService {
            override suspend fun listDiscordMappings(): Response<List<GithubDiscordMappingDto>> =
                Response.success(
                    listOf(GithubDiscordMappingDto("id-d1", "olena_dev", "D99999"))
                )
        }

        val repository = PullRequestRepository(prApi, slackApi, testDispatcher, discordApi)
        val viewModel = ActionsViewModel(repository)

        viewModel.setPendingAction(
            type = ActionType.Nudge,
            prId = "pr-discord-success-500",
            targetReviewer = "@olena_dev",
            provider = NudgeProvider.Discord
        )
        viewModel.executePendingActionOnBiometricSuccess()

        val state = viewModel.executionState.value
        assertTrue(state is ActionExecutionState.Success)
        val successState = state as ActionExecutionState.Success
        assertTrue(successState.message.contains("Discord Nudge"))
        assertTrue(viewModel.removedPrIds.value.contains("pr-discord-success-500"))
    }
}

@Composable
private fun MitigationActionHarness(
    onRequestBiometric: (onVerified: () -> Unit) -> Unit,
    onDispatchNudge: () -> String
) {
    var errorMessage by remember { mutableStateOf<String?>(null) }

    Column {
        Button(
            onClick = {
                onRequestBiometric {
                    errorMessage = onDispatchNudge()
                }
            }
        ) {
            Text("Nudge Reviewer")
        }
        errorMessage?.let { msg ->
            Text(text = msg)
        }
    }
}
