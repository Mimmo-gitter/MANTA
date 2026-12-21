package com.manta.mobile.features.adr

import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.manta.mobile.core.network.ADRDiffResponseDto
import com.manta.mobile.core.network.ADRQueueItemDto
import com.manta.mobile.core.network.ADRStatusCountsDto
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

sealed interface AdrUiState {
    data object Loading : AdrUiState
    data object Empty : AdrUiState
    data class Error(val message: String) : AdrUiState
    data class Forbidden(
        val message: String = "403 Access Denied: Solution Architect or Manager " +
            "role required to access ADR Governance."
    ) : AdrUiState
    data class Success(
        val items: List<ADRQueueItemDto>,
        val counts: ADRStatusCountsDto,
        val total: Int
    ) : AdrUiState
}

sealed interface AdrDiffUiState {
    data object Idle : AdrDiffUiState
    data object Loading : AdrDiffUiState
    data class Error(val message: String) : AdrDiffUiState
    data class Success(val diff: ADRDiffResponseDto) : AdrDiffUiState
}

enum class AdrActionType {
    Approve,
    Reject
}

data class PendingAdrAction(
    val type: AdrActionType,
    val adrId: String,
    val rationale: String? = null
)

class AdrApprovalViewModel(private val adrRepository: AdrRepository) : ViewModel() {
    private val _uiState = MutableStateFlow<AdrUiState>(AdrUiState.Loading)
    val uiState: StateFlow<AdrUiState> = _uiState.asStateFlow()

    private val _diffState = MutableStateFlow<AdrDiffUiState>(AdrDiffUiState.Idle)
    val diffState: StateFlow<AdrDiffUiState> = _diffState.asStateFlow()

    private val _userMessage = MutableSharedFlow<String>()
    val userMessage: SharedFlow<String> = _userMessage.asSharedFlow()

    private var pendingAction: PendingAdrAction? = null
    private var currentFilterStatus: String? = "pending_review"
    private var currentProjectId: String? = null

    init {
        loadQueue()
    }

    fun loadQueue(
        statusFilter: String? = currentFilterStatus,
        projectId: String? = currentProjectId
    ) {
        currentFilterStatus = statusFilter
        currentProjectId = projectId
        _uiState.value = AdrUiState.Loading

        viewModelScope.launch {
            val result = adrRepository.fetchAdrQueue(
                status = statusFilter,
                projectId = projectId
            )
            if (result.isSuccess) {
                val body = result.getOrNull()
                if (body != null && body.items.isNotEmpty()) {
                    _uiState.value = AdrUiState.Success(
                        items = body.items,
                        counts = body.counts,
                        total = body.total
                    )
                } else if (body != null) {
                    _uiState.value = AdrUiState.Empty
                } else {
                    _uiState.value = AdrUiState.Error("Failed to load ADR review queue.")
                }
            } else {
                val exception = result.exceptionOrNull()
                if (exception is AdrForbiddenException) {
                    Log.w(TAG, "Access forbidden to ADR queue: ${exception.message}")
                    _uiState.value = AdrUiState.Forbidden()
                } else {
                    val msg = exception?.message ?: "Failed to load ADR review queue."
                    _uiState.value = AdrUiState.Error(msg)
                }
            }
        }
    }

    fun loadDiff(adrId: String) {
        if (adrId.isBlank()) return
        _diffState.value = AdrDiffUiState.Loading

        viewModelScope.launch {
            val result = adrRepository.fetchAdrDiff(adrId)
            if (result.isSuccess) {
                val body = result.getOrNull()
                if (body != null) {
                    _diffState.value = AdrDiffUiState.Success(body)
                } else {
                    _diffState.value = AdrDiffUiState.Error("Failed to load ADR diff viewer.")
                }
            } else {
                val exception = result.exceptionOrNull()
                val msg = exception?.message ?: "Failed to load ADR diff viewer."
                _diffState.value = AdrDiffUiState.Error(msg)
            }
        }
    }

    fun clearDiffState() {
        _diffState.value = AdrDiffUiState.Idle
    }

    fun setPendingAction(type: AdrActionType, adrId: String, rationale: String? = null) {
        Log.d(TAG, "setPendingAction: type=$type, adrId=$adrId, rationale=$rationale")
        pendingAction = PendingAdrAction(type, adrId, rationale)
    }

    fun executePendingActionOnBiometricSuccess() {
        val action = pendingAction
        if (action == null) {
            Log.w(TAG, "executePendingActionOnBiometricSuccess called but pendingAction is null!")
            return
        }
        Log.d(TAG, "Biometric authorization success! Executing ADR action: $action")

        viewModelScope.launch {
            when (action.type) {
                AdrActionType.Approve -> {
                    val result = adrRepository.approveAdr(action.adrId, action.rationale)
                    if (result.isSuccess) {
                        val msg = "ADR ${action.adrId.takeLast(6)} approved for vector indexing!"
                        Log.d(TAG, msg)
                        _userMessage.emit(msg)
                        loadQueue()
                    } else {
                        val err = result.exceptionOrNull()?.message ?: "Failed to approve ADR."
                        Log.e(TAG, "Approval failed: $err")
                        _userMessage.emit(err)
                    }
                }
                AdrActionType.Reject -> {
                    val result = adrRepository.rejectAdr(action.adrId, action.rationale)
                    if (result.isSuccess) {
                        val msg = "ADR ${action.adrId.takeLast(6)} rejected and quarantined."
                        Log.d(TAG, msg)
                        _userMessage.emit(msg)
                        loadQueue()
                    } else {
                        val err = result.exceptionOrNull()?.message ?: "Failed to reject ADR."
                        Log.e(TAG, "Rejection failed: $err")
                        _userMessage.emit(err)
                    }
                }
            }
            pendingAction = null
        }
    }

    companion object {
        private const val TAG = "AdrApprovalViewModel"
    }
}
