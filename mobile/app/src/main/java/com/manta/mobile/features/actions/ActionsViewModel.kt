package com.manta.mobile.features.actions

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.manta.mobile.data.dashboard.DashboardSyncRepository
import com.manta.mobile.ui.sheets.ReviewerOption
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

sealed interface ActionExecutionState {
    data object Idle : ActionExecutionState
    data object Submitting : ActionExecutionState
    data class Success(val message: String) : ActionExecutionState
    data class Error(val message: String) : ActionExecutionState
}

data class PendingAction(
    val type: ActionType,
    val prId: String,
    val targetReviewer: String,
    val previousReviewer: String? = null,
    val message: String? = null
)

enum class ActionType {
    Nudge,
    Reassign
}

class ActionsViewModel(
    private val pullRequestRepository: PullRequestRepository,
    private val dashboardSyncRepository: DashboardSyncRepository? = null
) : ViewModel() {

    private val _executionState =
        MutableStateFlow<ActionExecutionState>(ActionExecutionState.Idle)
    val executionState: StateFlow<ActionExecutionState> = _executionState.asStateFlow()

    private val _reviewers = MutableStateFlow<List<ReviewerOption>>(emptyList())
    val reviewers: StateFlow<List<ReviewerOption>> = _reviewers.asStateFlow()

    private val _userMessage = MutableSharedFlow<String>()
    val userMessage: SharedFlow<String> = _userMessage.asSharedFlow()

    private var pendingAction: PendingAction? = null

    init {
        loadReviewers()
    }

    fun loadReviewers() {
        viewModelScope.launch {
            val result = pullRequestRepository.fetchSlackMappings()
            if (result.isSuccess) {
                val mappings = result.getOrNull() ?: emptyList()
                if (mappings.isNotEmpty()) {
                    val mappedList = mappings.map { mapping ->
                        ReviewerOption(
                            handle = "@${mapping.githubLogin}",
                            status = "Slack: ${mapping.slackUserId}"
                        )
                    }
                    _reviewers.value = mappedList
                    return@launch
                }
            }
            _reviewers.value = listOf(
                ReviewerOption("@marcus_lead", "Active • 2 PRs in flight"),
                ReviewerOption("@olena_dev", "Idle • 0 PRs in flight"),
                ReviewerOption("@dev_kenji", "1 PR in flight • 98% Review SLA"),
                ReviewerOption("@sarah_infra", "3 PRs in flight")
            )
        }
    }

    fun setPendingAction(
        type: ActionType,
        prId: String,
        targetReviewer: String,
        previousReviewer: String? = null,
        message: String? = null
    ) {
        pendingAction = PendingAction(type, prId, targetReviewer, previousReviewer, message)
    }

    fun executePendingActionOnBiometricSuccess() {
        val action = pendingAction ?: return
        viewModelScope.launch {
            _executionState.value = ActionExecutionState.Submitting
            when (action.type) {
                ActionType.Nudge -> {
                    val result = pullRequestRepository.nudgeSlack(
                        prId = action.prId,
                        reviewer = action.targetReviewer,
                        message = action.message
                    )
                    if (result.isSuccess) {
                        val resp = result.getOrNull()
                        val msg =
                            "Slack Nudge delivered to @${resp?.reviewerGithubLogin ?: action.targetReviewer}!"
                        _executionState.value = ActionExecutionState.Success(msg)
                        _userMessage.emit(msg)
                    } else {
                        val err =
                            result.exceptionOrNull()?.message ?: "Slack Nudge failed."
                        _executionState.value = ActionExecutionState.Error(err)
                        _userMessage.emit(err)
                    }
                }
                ActionType.Reassign -> {
                    val result = pullRequestRepository.reassignReviewer(
                        prId = action.prId,
                        newReviewer = action.targetReviewer,
                        removeReviewer = action.previousReviewer
                    )
                    if (result.isSuccess) {
                        val resp = result.getOrNull()
                        val msg =
                            "PR ${action.prId} reassigned to @${resp?.requestedReviewer ?: action.targetReviewer}!"
                        _executionState.value = ActionExecutionState.Success(msg)
                        _userMessage.emit(msg)
                    } else {
                        val err =
                            result.exceptionOrNull()?.message ?: "Reassign reviewer failed."
                        _executionState.value = ActionExecutionState.Error(err)
                        _userMessage.emit(err)
                    }
                }
            }
            pendingAction = null
        }
    }

    fun clearExecutionState() {
        _executionState.value = ActionExecutionState.Idle
    }

    companion object {
        private const val TAG = "ActionsViewModel"
    }
}
