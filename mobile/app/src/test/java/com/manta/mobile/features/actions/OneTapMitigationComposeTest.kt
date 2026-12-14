package com.manta.mobile.features.actions

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.test.core.app.ApplicationProvider
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.KeysetHandle
import com.google.crypto.tink.aead.AeadConfig
import com.manta.mobile.core.network.GithubSlackMappingDto
import com.manta.mobile.core.network.NudgeSlackRequest
import com.manta.mobile.core.network.NudgeSlackResponse
import com.manta.mobile.core.network.ReassignReviewerRequest
import com.manta.mobile.core.network.ReassignReviewerResponse
import com.manta.mobile.core.network.api.services.PullRequestApiService
import com.manta.mobile.core.network.api.services.SlackMappingsApiService
import com.manta.mobile.core.security.EncryptedStorage
import com.manta.mobile.core.theme.ui.MobileTheme
import com.manta.mobile.data.auth.BiometricUnlockSubState
import com.manta.mobile.features.alerts.AlertsViewModel
import com.manta.mobile.features.alerts.MessageRepository
import com.manta.mobile.features.auth.AuthRepository
import com.manta.mobile.features.auth.BiometricUnlockScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLooper
import retrofit2.Response

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalCoroutinesApi::class)
@Config(sdk = [34])
class OneTapMitigationComposeTest {

    @get:Rule
    val composeTestRule = createComposeRule()

    @get:Rule
    @JvmField
    val tempFolder = TemporaryFolder()

    private val testDispatcher = UnconfinedTestDispatcher()
    private lateinit var authRepository: AuthRepository

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
        MessageRepository.alertsFlow.value.map {
            it.id
        }.forEach { MessageRepository.removeAlert(it) }
        tempFolder.create()
        AeadConfig.register()
        val aead: Aead = KeysetHandle.generateNew(KeyTemplates.get("AES256_GCM"))
            .getPrimitive(Aead::class.java)
        val dataStore = PreferenceDataStoreFactory.create(
            produceFile = { tempFolder.newFile("actions_compose_test.preferences_pb") }
        )
        authRepository = AuthRepository(EncryptedStorage(dataStore, aead))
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
    fun realActionsScreen_nudgeDispatch_surfacesUnmappedHandleErrorFromViewModel() {
        val context: Context = ApplicationProvider.getApplicationContext()
        val prId = "pr-unmapped-402"
        MessageRepository.ingestFcmData(
            context,
            mapOf(
                "alert_id" to prId,
                "pull_request_id" to prId,
                "risk_type" to "STALE_PR",
                "title" to "Fix token rotation",
                "reviewer_handle" to "@octocat",
                "author_handle" to "@alex",
                "service_tag" to "auth-service"
            )
        )

        var apiInvoked = false
        val fakePrApi = object : PullRequestApiService {
            override suspend fun reassignReviewer(
                prId: String,
                payload: ReassignReviewerRequest
            ): Response<ReassignReviewerResponse> = error("unused")

            override suspend fun nudgeSlack(
                prId: String,
                payload: NudgeSlackRequest
            ): Response<NudgeSlackResponse> {
                apiInvoked = true
                val errBody = """
                    {
                      "detail": {
                        "error": "GITHUB_USER_NOT_MAPPED",
                        "message": "GitHub handle 'octocat' has no Slack mapping. No Slack message was sent.",
                        "github_login": "octocat"
                      }
                    }
                """.trimIndent().toResponseBody("application/json".toMediaType())
                return Response.error(422, errBody)
            }
        }
        val fakeSlackApi = object : SlackMappingsApiService {
            override suspend fun listSlackMappings(): Response<List<GithubSlackMappingDto>> =
                Response.success(emptyList())
        }

        val actionsViewModel = ActionsViewModel(
            PullRequestRepository(fakePrApi, fakeSlackApi, testDispatcher)
        )
        val alertsViewModel = AlertsViewModel(authRepository)

        composeTestRule.setContent {
            MobileTheme {
                ActionsScreen(
                    authRepository = authRepository,
                    actionsViewModel = actionsViewModel,
                    alertsViewModel = alertsViewModel,
                    onBiometricAuthorized = {
                        actionsViewModel.executePendingActionOnBiometricSuccess()
                    }
                )
            }
        }

        composeTestRule.onNodeWithText("Nudge @octocat").performScrollTo().performClick()
        composeTestRule.waitUntil(timeoutMillis = 5_000) {
            ShadowLooper.idleMainLooper()
            composeTestRule
                .onAllNodesWithText("Authorize & Dispatch Slack Nudge")
                .fetchSemanticsNodes()
                .isNotEmpty()
        }
        composeTestRule.onNodeWithText("Authorize & Dispatch Slack Nudge")
            .performScrollTo()
            .performClick()
        composeTestRule.waitForIdle()

        assertTrue(apiInvoked)
        val state = actionsViewModel.executionState.value
        assertTrue(state is ActionExecutionState.Error)
        assertEquals(
            "GitHub handle 'octocat' has no Slack mapping. No Slack message was sent.",
            (state as ActionExecutionState.Error).message
        )
    }

    @Test
    fun realActionsScreen_nudgeDispatch_succeedsAndRemovesResolvedPr() {
        val context: Context = ApplicationProvider.getApplicationContext()
        val prId = "pr-success-402"
        MessageRepository.ingestFcmData(
            context,
            mapOf(
                "alert_id" to prId,
                "pull_request_id" to prId,
                "risk_type" to "STALE_PR",
                "title" to "Harden webhook verifier",
                "reviewer_handle" to "@olena",
                "author_handle" to "@dev",
                "service_tag" to "webhooks"
            )
        )

        var nudgedPrId: String? = null
        val fakePrApi = object : PullRequestApiService {
            override suspend fun reassignReviewer(
                prId: String,
                payload: ReassignReviewerRequest
            ): Response<ReassignReviewerResponse> = error("unused")

            override suspend fun nudgeSlack(
                prId: String,
                payload: NudgeSlackRequest
            ): Response<NudgeSlackResponse> {
                nudgedPrId = prId
                return Response.success(
                    NudgeSlackResponse(
                        pullRequestId = prId,
                        reviewerGithubLogin = payload.reviewerGithubLogin,
                        slackUserId = "U12345",
                        delivered = true
                    )
                )
            }
        }
        val fakeSlackApi = object : SlackMappingsApiService {
            override suspend fun listSlackMappings(): Response<List<GithubSlackMappingDto>> =
                Response.success(emptyList())
        }

        val actionsViewModel = ActionsViewModel(
            PullRequestRepository(fakePrApi, fakeSlackApi, testDispatcher)
        )
        val alertsViewModel = AlertsViewModel(authRepository)

        composeTestRule.setContent {
            MobileTheme {
                ActionsScreen(
                    authRepository = authRepository,
                    actionsViewModel = actionsViewModel,
                    alertsViewModel = alertsViewModel,
                    onBiometricAuthorized = {
                        actionsViewModel.executePendingActionOnBiometricSuccess()
                    }
                )
            }
        }

        composeTestRule.onNodeWithText("Nudge @olena").performScrollTo().performClick()
        composeTestRule.waitUntil(timeoutMillis = 5_000) {
            ShadowLooper.idleMainLooper()
            composeTestRule
                .onAllNodesWithText("Authorize & Dispatch Slack Nudge")
                .fetchSemanticsNodes()
                .isNotEmpty()
        }
        composeTestRule.onNodeWithText("Authorize & Dispatch Slack Nudge")
            .performScrollTo()
            .performClick()
        composeTestRule.waitForIdle()

        assertEquals(prId, nudgedPrId)
        assertTrue(actionsViewModel.executionState.value is ActionExecutionState.Success)
        assertTrue(actionsViewModel.removedPrIds.value.contains(prId))
    }
}
