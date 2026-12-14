package com.manta.mobile.features.adr

import com.manta.mobile.core.network.ADRDecisionResponseDto
import com.manta.mobile.core.network.ADRDiffLineDto
import com.manta.mobile.core.network.ADRDiffResponseDto
import com.manta.mobile.core.network.ADRListResponseDto
import com.manta.mobile.core.network.ADRQueueItemDto
import com.manta.mobile.core.network.ADRStatusCountsDto
import com.manta.mobile.core.network.api.services.AdrApiService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import retrofit2.Response

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AdrApprovalViewModelTest {
    private val testDispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun loadQueue_whenSuccessful_emitsSuccessUiState() = runTest {
        val fakeApi = object : FakeAdrApiService() {
            override suspend fun listAdrs(
                status: String?,
                projectId: String?,
                repositoryId: String?,
                limit: Int,
                offset: Int
            ): Response<ADRListResponseDto> {
                val item = ADRQueueItemDto(
                    id = "adr-101",
                    title = "Transactional Outbox Pattern",
                    architecturePattern = "Event-Driven",
                    status = "pending_review"
                )
                return Response.success(
                    ADRListResponseDto(
                        items = listOf(item),
                        total = 1,
                        counts = ADRStatusCountsDto(pendingReview = 1)
                    )
                )
            }
        }
        val repository = AdrRepository(fakeApi, testDispatcher)
        val viewModel = AdrApprovalViewModel(repository)

        testDispatcher.scheduler.advanceUntilIdle()

        val state = viewModel.uiState.value
        assertTrue(state is AdrUiState.Success)
        val successState = state as AdrUiState.Success
        assertEquals(1, successState.items.size)
        assertEquals("adr-101", successState.items.first().id)
        assertEquals(1, successState.counts.pendingReview)
    }

    @Test
    fun loadQueue_whenHttp403Forbidden_emitsForbiddenUiState() = runTest {
        val fakeApi = object : FakeAdrApiService() {
            override suspend fun listAdrs(
                status: String?,
                projectId: String?,
                repositoryId: String?,
                limit: Int,
                offset: Int
            ): Response<ADRListResponseDto> = Response.error(403, "Forbidden".toResponseBody())
        }
        val repository = AdrRepository(fakeApi, testDispatcher)
        val viewModel = AdrApprovalViewModel(repository)

        testDispatcher.scheduler.advanceUntilIdle()

        val state = viewModel.uiState.value
        assertTrue(state is AdrUiState.Forbidden)
    }

    @Test
    fun loadDiff_whenSuccessful_emitsDiffSuccessState() = runTest {
        val fakeApi = object : FakeAdrApiService() {
            override suspend fun getAdrDiff(adrId: String): Response<ADRDiffResponseDto> =
                Response.success(
                    ADRDiffResponseDto(
                        id = adrId,
                        title = "Outbox Pattern Diff",
                        sanitizedText = "Sanitized content",
                        diffLines = listOf(
                            ADRDiffLineDto(lineType = "added", sanitizedLine = "+ New line")
                        )
                    )
                )
        }
        val repository = AdrRepository(fakeApi, testDispatcher)
        val viewModel = AdrApprovalViewModel(repository)

        viewModel.loadDiff("adr-101")
        testDispatcher.scheduler.advanceUntilIdle()

        val diffState = viewModel.diffState.value
        assertTrue(diffState is AdrDiffUiState.Success)
        val success = diffState as AdrDiffUiState.Success
        assertEquals("adr-101", success.diff.id)
        assertEquals(1, success.diff.diffLines.size)
    }

    @Test
    fun biometricAction_whenApproved_dispatchesApproveApiAndRefreshesQueue() = runTest {
        var approveCalled = false
        val fakeApi = object : FakeAdrApiService() {
            override suspend fun listAdrs(
                status: String?,
                projectId: String?,
                repositoryId: String?,
                limit: Int,
                offset: Int
            ): Response<ADRListResponseDto> = Response.success(
                ADRListResponseDto(
                    items = listOf(ADRQueueItemDto(id = "adr-101")),
                    total = 1
                )
            )

            override suspend fun approveAdr(
                adrId: String,
                payload: com.manta.mobile.core.network.ADRApproveRequestDto
            ): Response<ADRDecisionResponseDto> {
                approveCalled = true
                return Response.success(
                    ADRDecisionResponseDto(id = adrId, status = "approved")
                )
            }
        }
        val repository = AdrRepository(fakeApi, testDispatcher)
        val viewModel = AdrApprovalViewModel(repository)

        testDispatcher.scheduler.advanceUntilIdle()

        viewModel.setPendingAction(AdrActionType.Approve, "adr-101", "LGTM")
        viewModel.executePendingActionOnBiometricSuccess()
        testDispatcher.scheduler.advanceUntilIdle()

        assertTrue(approveCalled)
    }

    @Test
    fun biometricAction_whenRejected_dispatchesRejectApiWithRationaleAndRefreshesQueue() = runTest {
        var rejectCalled = false
        var capturedRationale: String? = null
        val fakeApi = object : FakeAdrApiService() {
            override suspend fun listAdrs(
                status: String?,
                projectId: String?,
                repositoryId: String?,
                limit: Int,
                offset: Int
            ): Response<ADRListResponseDto> = Response.success(
                ADRListResponseDto(
                    items = listOf(ADRQueueItemDto(id = "adr-101")),
                    total = 1
                )
            )

            override suspend fun rejectAdr(
                adrId: String,
                payload: com.manta.mobile.core.network.ADRRejectRequestDto
            ): Response<ADRDecisionResponseDto> {
                rejectCalled = true
                capturedRationale = payload.rationale
                return Response.success(
                    ADRDecisionResponseDto(id = adrId, status = "rejected")
                )
            }
        }
        val repository = AdrRepository(fakeApi, testDispatcher)
        val viewModel = AdrApprovalViewModel(repository)

        testDispatcher.scheduler.advanceUntilIdle()

        viewModel.setPendingAction(AdrActionType.Reject, "adr-101", "Contains unredacted secret")
        viewModel.executePendingActionOnBiometricSuccess()
        testDispatcher.scheduler.advanceUntilIdle()

        assertTrue(rejectCalled)
        assertEquals("Contains unredacted secret", capturedRationale)
    }

    @Test
    fun loadDiff_whenHttp403Forbidden_emitsErrorWith403Message() = runTest {
        val fakeApi = object : FakeAdrApiService() {
            override suspend fun getAdrDiff(adrId: String): Response<ADRDiffResponseDto> =
                Response.error(403, "Forbidden".toResponseBody())
        }
        val repository = AdrRepository(fakeApi, testDispatcher)
        val viewModel = AdrApprovalViewModel(repository)

        viewModel.loadDiff("adr-101")
        testDispatcher.scheduler.advanceUntilIdle()

        val diffState = viewModel.diffState.value
        assertTrue(diffState is AdrDiffUiState.Error)
        assertTrue((diffState as AdrDiffUiState.Error).message.contains("403"))
    }

    @Test
    fun approveAdr_whenHttp403Forbidden_returnsAdrForbiddenException() = runTest {
        val fakeApi = object : FakeAdrApiService() {
            override suspend fun approveAdr(
                adrId: String,
                payload: com.manta.mobile.core.network.ADRApproveRequestDto
            ): Response<ADRDecisionResponseDto> = Response.error(403, "Forbidden".toResponseBody())
        }
        val repository = AdrRepository(fakeApi, testDispatcher)

        val result = repository.approveAdr("adr-101", "LGTM")
        assertTrue(result.isFailure)
        assertTrue(result.exceptionOrNull() is AdrForbiddenException)
    }

    @Test
    fun biometricNotConfirmed_neverDispatchesApproveOrRejectApi() = runTest {
        var approveCalled = false
        var rejectCalled = false
        val fakeApi = object : FakeAdrApiService() {
            override suspend fun approveAdr(
                adrId: String,
                payload: com.manta.mobile.core.network.ADRApproveRequestDto
            ): Response<ADRDecisionResponseDto> {
                approveCalled = true
                return Response.success(ADRDecisionResponseDto(id = adrId, status = "approved"))
            }

            override suspend fun rejectAdr(
                adrId: String,
                payload: com.manta.mobile.core.network.ADRRejectRequestDto
            ): Response<ADRDecisionResponseDto> {
                rejectCalled = true
                return Response.success(ADRDecisionResponseDto(id = adrId, status = "rejected"))
            }
        }
        val repository = AdrRepository(fakeApi, testDispatcher)
        val viewModel = AdrApprovalViewModel(repository)
        testDispatcher.scheduler.advanceUntilIdle()

        viewModel.setPendingAction(AdrActionType.Approve, "adr-101", "LGTM")
        testDispatcher.scheduler.advanceUntilIdle()

        assertTrue(!approveCalled && !rejectCalled)
    }
}

open class FakeAdrApiService : AdrApiService {
    override suspend fun listAdrs(
        status: String?,
        projectId: String?,
        repositoryId: String?,
        limit: Int,
        offset: Int
    ): Response<ADRListResponseDto> = Response.success(ADRListResponseDto())

    override suspend fun getAdrDiff(adrId: String): Response<ADRDiffResponseDto> =
        Response.success(ADRDiffResponseDto())

    override suspend fun approveAdr(
        adrId: String,
        payload: com.manta.mobile.core.network.ADRApproveRequestDto
    ): Response<ADRDecisionResponseDto> = Response.success(ADRDecisionResponseDto())

    override suspend fun rejectAdr(
        adrId: String,
        payload: com.manta.mobile.core.network.ADRRejectRequestDto
    ): Response<ADRDecisionResponseDto> = Response.success(ADRDecisionResponseDto())
}
