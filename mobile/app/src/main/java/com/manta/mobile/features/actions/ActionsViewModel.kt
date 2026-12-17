package com.manta.mobile.features.actions

import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.manta.mobile.features.alerts.MessageRepository
import com.manta.mobile.ui.sheets.ReviewerOption
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

sealed interface ActionExecutionState {
    data object Idle : ActionExecutionState
    data object Submitting : ActionExecutionState
    data class Success(val message: String) : ActionExecutionState
    data class Error(val message: String) : ActionExecutionState
}

enum class ActionType {
    Nudge,
    Reassign
}

enum class NudgeProvider {
    Slack,
    Discord
}

data class PendingAction(
    val type: ActionType,
    val prId: String,
    val targetReviewer: String,
    val previousReviewer: String? = null,
    val message: String? = null,
    val provider: NudgeProvider = NudgeProvider.Slack
)

class ActionsViewModel(private val pullRequestRepository: PullRequestRepository) : ViewModel() {

    private val _executionState =
        MutableStateFlow<ActionExecutionState>(ActionExecutionState.Idle)
    val executionState: StateFlow<ActionExecutionState> = _executionState.asStateFlow()

    private val _reviewers = MutableStateFlow<List<ReviewerOption>>(emptyList())
    val reviewers: StateFlow<List<ReviewerOption>> = _reviewers.asStateFlow()

    private val _slackReviewers = MutableStateFlow<List<ReviewerOption>>(emptyList())
    val slackReviewers: StateFlow<List<ReviewerOption>> = _slackReviewers.asStateFlow()

    private val _discordReviewers = MutableStateFlow<List<ReviewerOption>>(emptyList())
    val discordReviewers: StateFlow<List<ReviewerOption>> = _discordReviewers.asStateFlow()

    private val _hasSlackMappings = MutableStateFlow(false)
    val hasSlackMappings: StateFlow<Boolean> = _hasSlackMappings.asStateFlow()

    private val _hasDiscordMappings = MutableStateFlow(false)
    val hasDiscordMappings: StateFlow<Boolean> = _hasDiscordMappings.asStateFlow()

    private val _removedPrIds = MutableStateFlow<Set<String>>(emptySet())
    val removedPrIds: StateFlow<Set<String>> = _removedPrIds.asStateFlow()

    private val _userMessage = MutableSharedFlow<String>()
    val userMessage: SharedFlow<String> = _userMessage.asSharedFlow()

    private val _selectedProvider = MutableStateFlow(NudgeProvider.Slack)
    val selectedProvider: StateFlow<NudgeProvider> = _selectedProvider.asStateFlow()

    private var pendingAction: PendingAction? = null

    init {
        loadReviewers()
    }

    fun setSelectedProvider(provider: NudgeProvider) {
        _selectedProvider.value = provider
    }

    fun loadReviewers() {
        viewModelScope.launch {
            val slackResult = pullRequestRepository.fetchSlackMappings()
            val discordResult = pullRequestRepository.fetchDiscordMappings()

            val slackMappings = slackResult.getOrNull() ?: emptyList()
            val discordMappings = discordResult.getOrNull() ?: emptyList()

            _hasSlackMappings.value = slackMappings.isNotEmpty()
            _hasDiscordMappings.value = discordMappings.isNotEmpty()

            if (slackMappings.isEmpty() && discordMappings.isNotEmpty()) {
                _selectedProvider.value = NudgeProvider.Discord
            } else if (slackMappings.isNotEmpty()) {
                _selectedProvider.value = NudgeProvider.Slack
            }

            _slackReviewers.value = slackMappings.map { mapping ->
                ReviewerOption(
                    handle = "@${mapping.githubLogin}",
                    status = "Slack: ${mapping.slackUserId}",
                    hasSlack = true,
                    hasDiscord = false
                )
            }

            _discordReviewers.value = discordMappings.map { mapping ->
                ReviewerOption(
                    handle = "@${mapping.githubLogin}",
                    status = "Discord: ${mapping.discordUserId}",
                    hasSlack = false,
                    hasDiscord = true
                )
            }

            val allLogins = buildSet {
                slackMappings.forEach { add(it.githubLogin) }
                discordMappings.forEach { add(it.githubLogin) }
            }

            if (allLogins.isNotEmpty()) {
                val mappedList = allLogins.map { login ->
                    val inSlack = slackMappings.any {
                        it.githubLogin.equals(login, ignoreCase = true)
                    }
                    val inDiscord = discordMappings.any {
                        it.githubLogin.equals(login, ignoreCase = true)
                    }
                    val statusText = when {
                        inSlack && inDiscord -> "Slack & Discord"
                        inSlack -> "Slack"
                        inDiscord -> "Discord"
                        else -> "Connected"
                    }
                    ReviewerOption(
                        handle = "@$login",
                        status = statusText,
                        hasSlack = inSlack,
                        hasDiscord = inDiscord
                    )
                }
                _reviewers.value = mappedList
            } else {
                _reviewers.value = emptyList()
            }
        }
    }

    fun setPendingAction(
        type: ActionType,
        prId: String,
        targetReviewer: String,
        previousReviewer: String? = null,
        message: String? = null,
        provider: NudgeProvider = _selectedProvider.value
    ) {
        val sanitizedPrevious = previousReviewer?.takeUnless { prev ->
            val cleaned = prev.substringBefore(" ").removePrefix("@").trim()
            cleaned.isBlank() ||
                cleaned.equals("lead", ignoreCase = true) ||
                cleaned.equals("system", ignoreCase = true)
        }
        Log.d(
            TAG,
            "setPendingAction: type=$type, prId=$prId, reviewer=$targetReviewer, provider=$provider"
        )
        pendingAction = PendingAction(
            type = type,
            prId = prId,
            targetReviewer = targetReviewer,
            previousReviewer = sanitizedPrevious,
            message = message,
            provider = provider
        )
    }

    fun executePendingActionOnBiometricSuccess() {
        val action = pendingAction
        if (action == null) {
            Log.w(TAG, "executePendingActionOnBiometricSuccess called but pendingAction is null!")
            return
        }
        Log.d(
            TAG,
            "Biometric success! Executing action type=${action.type}, " +
                "prId=${action.prId}, reviewer=${action.targetReviewer}, provider=${action.provider}"
        )

        viewModelScope.launch {
            _executionState.value = ActionExecutionState.Submitting
            when (action.type) {
                ActionType.Nudge -> {
                    if (action.provider == NudgeProvider.Discord) {
                        val result = pullRequestRepository.nudgeDiscord(
                            prId = action.prId,
                            reviewer = action.targetReviewer,
                            message = action.message
                        )
                        if (result.isSuccess) {
                            val resp = result.getOrNull()
                            val modeStr = if (resp?.deliveryMode == "channel_mention") {
                                "Channel Mention"
                            } else {
                                "Direct DM"
                            }
                            val msg =
                                "Discord Nudge ($modeStr) delivered to @${resp?.reviewerGithubLogin ?: action.targetReviewer}!"
                            Log.d(TAG, "Discord Nudge success: $msg")
                            _removedPrIds.update {
                                it + action.prId + action.prId.removePrefix("#")
                            }
                            MessageRepository.removeAlert(action.prId)
                            _executionState.value = ActionExecutionState.Success(msg)
                            _userMessage.emit(msg)
                        } else {
                            val err =
                                result.exceptionOrNull()?.message ?: "Discord Nudge failed."
                            Log.w(TAG, "Discord Nudge failed: $err")
                            _executionState.value = ActionExecutionState.Error(err)
                            _userMessage.emit(err)
                        }
                    } else {
                        val result = pullRequestRepository.nudgeSlack(
                            prId = action.prId,
                            reviewer = action.targetReviewer,
                            message = action.message
                        )
                        if (result.isSuccess) {
                            val resp = result.getOrNull()
                            val msg =
                                "Slack Nudge delivered to @${resp?.reviewerGithubLogin ?: action.targetReviewer}!"
                            Log.d(TAG, "Slack Nudge success: $msg")
                            _removedPrIds.update {
                                it + action.prId + action.prId.removePrefix("#")
                            }
                            MessageRepository.removeAlert(action.prId)
                            _executionState.value = ActionExecutionState.Success(msg)
                            _userMessage.emit(msg)
                        } else {
                            val err =
                                result.exceptionOrNull()?.message ?: "Slack Nudge failed."
                            Log.w(TAG, "Slack Nudge failed: $err")
                            _executionState.value = ActionExecutionState.Error(err)
                            _userMessage.emit(err)
                        }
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
                        Log.d(TAG, "Reassign success: $msg")
                        _removedPrIds.update {
                            it + action.prId + action.prId.removePrefix("#")
                        }
                        MessageRepository.removeAlert(action.prId)
                        _executionState.value = ActionExecutionState.Success(msg)
                        _userMessage.emit(msg)
                    } else {
                        val err =
                            result.exceptionOrNull()?.message ?: "Reassign reviewer failed."
                        Log.w(TAG, "Reassign failed: $err")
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
