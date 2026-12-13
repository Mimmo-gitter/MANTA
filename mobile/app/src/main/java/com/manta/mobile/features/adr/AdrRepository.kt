package com.manta.mobile.features.adr

import android.util.Log
import com.manta.mobile.core.network.ADRApproveRequestDto
import com.manta.mobile.core.network.ADRDecisionResponseDto
import com.manta.mobile.core.network.ADRDiffResponseDto
import com.manta.mobile.core.network.ADRListResponseDto
import com.manta.mobile.core.network.ADRRejectRequestDto
import com.manta.mobile.core.network.api.services.AdrApiService
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class AdrForbiddenException(
    message: String = "403 Access Denied: Solution Architect or Manager " +
        "role required to access ADR Governance."
) : Exception(message)

class AdrRepository(
    private val adrApiService: AdrApiService,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO
) {
    suspend fun fetchAdrQueue(
        status: String? = "pending_review",
        projectId: String? = null,
        limit: Int = 50,
        offset: Int = 0
    ): Result<ADRListResponseDto> = withContext(ioDispatcher) {
        try {
            Log.d(TAG, "Executing GET /api/v1/adrs/ (status=$status, projectId=$projectId)")
            val response = adrApiService.listAdrs(
                status = status,
                projectId = projectId,
                limit = limit,
                offset = offset
            )
            if (response.isSuccessful && response.body() != null) {
                val body = response.body()!!
                Log.d(
                    TAG,
                    "GET /api/v1/adrs/ succeeded: items=${body.items.size}, total=${body.total}"
                )
                Result.success(body)
            } else {
                val code = response.code()
                val errorStr = response.errorBody()?.string() ?: ""
                Log.w(TAG, "GET /api/v1/adrs/ failed: HTTP $code, body='$errorStr'")
                if (code == 403) {
                    Result.failure(AdrForbiddenException())
                } else {
                    Result.failure(Exception("Failed to fetch ADR queue (HTTP $code)."))
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Exception fetching ADR queue: ${e.message}", e)
            Result.failure(e)
        }
    }

    suspend fun fetchAdrDiff(adrId: String): Result<ADRDiffResponseDto> =
        withContext(ioDispatcher) {
            try {
                Log.d(TAG, "Executing GET /api/v1/adrs/$adrId/diff/")
                val response = adrApiService.getAdrDiff(adrId)
                if (response.isSuccessful && response.body() != null) {
                    Log.d(TAG, "GET /api/v1/adrs/$adrId/diff/ succeeded")
                    Result.success(response.body()!!)
                } else {
                    val code = response.code()
                    val errorStr = response.errorBody()?.string() ?: ""
                    Log.w(TAG, "GET /api/v1/adrs/$adrId/diff/ failed: HTTP $code, body='$errorStr'")
                    if (code == 403) {
                        Result.failure(AdrForbiddenException())
                    } else {
                        Result.failure(Exception("Failed to fetch ADR diff (HTTP $code)."))
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "Exception fetching ADR diff: ${e.message}", e)
                Result.failure(e)
            }
        }

    suspend fun approveAdr(
        adrId: String,
        rationale: String? = null
    ): Result<ADRDecisionResponseDto> = withContext(ioDispatcher) {
        try {
            val payload = ADRApproveRequestDto(
                rationale = rationale?.takeIf { it.isNotBlank() },
                sanitizationConfirmed = true
            )
            Log.d(TAG, "Executing POST /api/v1/adrs/$adrId/approve/ payload=$payload")
            val response = adrApiService.approveAdr(adrId, payload)
            if (response.isSuccessful && response.body() != null) {
                Log.d(TAG, "POST /api/v1/adrs/$adrId/approve/ succeeded: ${response.body()}")
                Result.success(response.body()!!)
            } else {
                val code = response.code()
                val errorStr = response.errorBody()?.string() ?: ""
                Log.w(TAG, "POST /api/v1/adrs/$adrId/approve/ failed: HTTP $code, body='$errorStr'")
                if (code == 403) {
                    Result.failure(AdrForbiddenException())
                } else {
                    Result.failure(Exception("Failed to approve ADR (HTTP $code)."))
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Exception approving ADR: ${e.message}", e)
            Result.failure(e)
        }
    }

    suspend fun rejectAdr(
        adrId: String,
        rationale: String? = null
    ): Result<ADRDecisionResponseDto> = withContext(ioDispatcher) {
        try {
            val payload = ADRRejectRequestDto(
                rationale = rationale?.takeIf { it.isNotBlank() }
            )
            Log.d(TAG, "Executing POST /api/v1/adrs/$adrId/reject/ payload=$payload")
            val response = adrApiService.rejectAdr(adrId, payload)
            if (response.isSuccessful && response.body() != null) {
                Log.d(TAG, "POST /api/v1/adrs/$adrId/reject/ succeeded: ${response.body()}")
                Result.success(response.body()!!)
            } else {
                val code = response.code()
                val errorStr = response.errorBody()?.string() ?: ""
                Log.w(TAG, "POST /api/v1/adrs/$adrId/reject/ failed: HTTP $code, body='$errorStr'")
                if (code == 403) {
                    Result.failure(AdrForbiddenException())
                } else {
                    Result.failure(Exception("Failed to reject ADR (HTTP $code)."))
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Exception rejecting ADR: ${e.message}", e)
            Result.failure(e)
        }
    }

    companion object {
        private const val TAG = "AdrRepository"
    }
}
