package com.manta.mobile.features.alerts

import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.manta.mobile.core.network.AlertsWebSocketClient
import com.manta.mobile.core.network.WebSocketConnectionState
import com.manta.mobile.core.network.WebSocketIncomingFrame
import com.manta.mobile.data.auth.AuthState
import com.manta.mobile.data.auth.JwtUtils
import com.manta.mobile.data.dashboard.DashboardSyncRepository
import com.manta.mobile.features.auth.AuthRepository
import com.manta.mobile.ui.cards.ActionSeverity
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

class AlertsViewModel(
    private val authRepository: AuthRepository,
    private val webSocketClient: AlertsWebSocketClient = AlertsWebSocketClient(
        authRepository = authRepository,
        tokenProvider = { authRepository.getAccessToken() },
        tenantIdProvider = {
            val session =
                (authRepository.authState.value as? AuthState.Authenticated)?.session
            session?.tenantId
                ?: JwtUtils.parseClaims(authRepository.getAccessToken() ?: "")?.tenantId
        },
        lastSeqProvider = { tenantId -> authRepository.getLastSeq(tenantId) }
    ),
    private val dashboardSyncRepository: DashboardSyncRepository? = null
) : ViewModel() {
    private val _alerts = MutableStateFlow<List<AlertItem>>(emptyList())
    val alerts: StateFlow<List<AlertItem>> = _alerts.asStateFlow()

    private val _connectionStatus =
        MutableStateFlow(StreamConnectionStatus.Connecting)
    val connectionStatus: StateFlow<StreamConnectionStatus> =
        _connectionStatus.asStateFlow()

    private val jsonParser = Json {
        ignoreUnknownKeys = true
        isLenient = true
        coerceInputValues = true
    }

    init {
        startWebSocketStream()
        observeLocalMessages()
    }

    private fun observeLocalMessages() {
        viewModelScope.launch {
            MessageRepository.alertsFlow.collect { localAlerts ->
                if (localAlerts.isNotEmpty()) {
                    val currentList = _alerts.value.toMutableList()
                    for (localAlert in localAlerts) {
                        val isDuplicate = currentList.any {
                            it.id == localAlert.id || it.eventId == localAlert.id
                        }
                        if (!isDuplicate) {
                            currentList.add(0, localAlert)
                        }
                    }
                    _alerts.value = currentList.sortedByDescending { it.occurredAt }
                }
            }
        }
    }

    private fun startWebSocketStream() {
        viewModelScope.launch {
            launch {
                webSocketClient.connectionState.collect { state ->
                    _connectionStatus.value = when (state) {
                        WebSocketConnectionState.Connected ->
                            StreamConnectionStatus.Connected
                        WebSocketConnectionState.Reconnecting ->
                            StreamConnectionStatus.Reconnecting
                        WebSocketConnectionState.Connecting ->
                            StreamConnectionStatus.Connecting
                        WebSocketConnectionState.Disconnected,
                        is WebSocketConnectionState.AuthError ->
                            StreamConnectionStatus.Disconnected
                    }
                }
            }

            launch {
                webSocketClient.incomingFrames.collect { frame ->
                    val isControlReplay = frame.type == "control" &&
                        frame.data?.get("control_type")?.toString()?.removeSurrounding("\"") ==
                        "REPLAY_GAP"
                    val isReplayGap = frame.type == "REPLAY_GAP" ||
                        frame.code == "REPLAY_GAP" ||
                        frame.eventType == "REPLAY_GAP" ||
                        isControlReplay

                    if (isReplayGap) {
                        Log.w(
                            TAG,
                            "Received REPLAY_GAP control frame. Triggering snapshot resync."
                        )
                        val session =
                            (
                                authRepository.authState.value
                                    as? AuthState.Authenticated
                                )?.session
                        val tenantId = session?.tenantId
                            ?: JwtUtils.parseClaims(
                                authRepository.getAccessToken() ?: ""
                            )?.tenantId
                        val lastSeq = if (!tenantId.isNullOrBlank()) {
                            authRepository.getLastSeq(tenantId) ?: ""
                        } else {
                            ""
                        }
                        webSocketClient.reconnectWithLastSeq(lastSeq)
                    } else if (frame.type == "event") {
                        val sessionTenant = (
                            authRepository.authState.value as? AuthState.Authenticated
                            )?.session?.tenantId
                        if (!frame.tenantId.isNullOrBlank() &&
                            !sessionTenant.isNullOrBlank() &&
                            frame.tenantId != sessionTenant
                        ) {
                            Log.w(
                                TAG,
                                "Ignoring frame for foreign tenant '${frame.tenantId}' " +
                                    "(session tenant is '$sessionTenant')"
                            )
                            return@collect
                        }

                        val rawD = frame.data
                        val eventId = frame.eventId
                            ?: rawD?.get("event_id")?.toString()?.removeSurrounding("\"")
                            ?: frame.seq
                            ?: System.currentTimeMillis().toString()
                        val seq = frame.seq ?: eventId
                        val alertItem = parseAlertItem(frame)

                        Log.d(
                            TAG,
                            "Parsed WebSocket AlertItem: id=${alertItem.id}, " +
                                "title='${alertItem.title}', " +
                                "isPR=${alertItem.isPullRequest}, " +
                                "riskType='${alertItem.riskType}'"
                        )

                        val currentList = _alerts.value.toMutableList()
                        if (currentList.none {
                                it.id == alertItem.id ||
                                    (seq.isNotBlank() && it.seq == seq)
                            }
                        ) {
                            currentList.add(0, alertItem)
                            _alerts.value = currentList.sortedByDescending { it.occurredAt }
                            MessageRepository.ingestWebSocketFrame(null, frame)

                            val session =
                                (
                                    authRepository.authState.value
                                        as? AuthState.Authenticated
                                    )?.session
                            val tenantId = session?.tenantId
                                ?: JwtUtils.parseClaims(
                                    authRepository.getAccessToken() ?: ""
                                )?.tenantId
                            if (!tenantId.isNullOrBlank() && seq.isNotBlank()) {
                                authRepository.saveLastSeq(tenantId, seq)
                            }
                        }
                    }
                }
            }

            webSocketClient.connect()
        }
    }

    private fun extractField(raw: String, key: String): String? {
        val pattern = Regex("""$key[:=]([^,}]+)""")
        return pattern.find(raw)?.groupValues?.get(1)?.trim()?.removeSurrounding("\"")
    }

    private fun parseAlertItem(frame: WebSocketIncomingFrame): AlertItem {
        val rawData = frame.data
        val d = if (rawData is JsonObject) rawData else null

        val rawFallback = runCatching {
            d?.get("raw")?.toString()?.removeSurrounding("\"")?.let {
                jsonParser.parseToJsonElement(it) as? JsonObject
            }
        }.getOrNull()

        val rawString = d?.str("raw", null) ?: rawData?.toString() ?: ""

        val resolvedProjectId = d.str("project_id", rawFallback) ?: frame.projectId
        val eventType = frame.eventType ?: d.str("event_type", rawFallback) ?: "event"
        val riskType = d.str("risk_type", rawFallback) ?: extractField(rawString, "risk_type")

        val summary = d.str("summary", rawFallback)
            ?: d.str("body", rawFallback)
            ?: extractField(rawString, "summary")
            ?: d.str("environment", rawFallback)?.let { "Environment: $it" }
            ?: "Real-time alert (${frame.seq ?: "live"})"

        val title = d.str("title", rawFallback) ?: extractField(rawString, "title") ?: when {
            eventType == "deployment.failed" -> "Deployment Failed"
            riskType.equals("STALE_PR", ignoreCase = true) ||
                summary.contains("PR #", ignoreCase = true) -> {
                val prMatch = Regex("""PR\s*#?(\d+)""", RegexOption.IGNORE_CASE).find(summary)
                if (prMatch != null) {
                    "PR #${prMatch.groupValues[1]}: Stale Pull Request"
                } else {
                    "PR: Stale Pull Request"
                }
            }
            riskType.equals("INCIDENT_SPIKE", ignoreCase = true) -> "Incident Spike"
            else -> eventType
        }

        val severityStr = d.str("severity", rawFallback)
            ?: extractField(rawString, "severity")
            ?: when {
                eventType.contains("failed", ignoreCase = true) -> "CRITICAL"
                eventType.contains("succeeded", ignoreCase = true) ||
                    eventType.contains("success", ignoreCase = true) ||
                    eventType.contains("recovered", ignoreCase = true) -> "SUCCESS"
                else -> "HIGH"
            }

        val severity = when (severityStr.uppercase()) {
            "CRITICAL", "HIGH", "SEV-1", "DANGER" -> ActionSeverity.Danger
            "MEDIUM", "SEV-2", "ALERT" -> ActionSeverity.Alert
            else -> ActionSeverity.Info
        }

        val sourcePlatform = d.str("source_platform", rawFallback)
            ?: extractField(rawString, "source_platform")
            ?: if (riskType.equals("STALE_PR", ignoreCase = true) ||
                eventType.startsWith("pull_request", ignoreCase = true) ||
                summary.contains("PR", ignoreCase = true)
            ) {
                "GitHub"
            } else {
                "System"
            }

        val serviceTag = d.str("service_tag", rawFallback)
            ?: extractField(rawString, "service_tag")
            ?: "production"

        val authorHandle = d.str("author_handle", rawFallback)
            ?: extractField(rawString, "author_handle")
            ?: "@system"

        val reviewerHandle = d.str("reviewer_handle", rawFallback)
            ?: extractField(rawString, "reviewer_handle")
            ?: "@lead"

        val pingPongCycles = d.intVal("ping_pong_cycles", rawFallback)
            ?: extractField(rawString, "ping_pong_cycles")?.toIntOrNull()
            ?: 0

        val badgeText = d.str("badge_text", rawFallback)
            ?: extractField(rawString, "badge_text")
            ?: when {
                riskType.equals("STALE_PR", ignoreCase = true) ||
                    (
                        title.contains("PR #", ignoreCase = true) &&
                            !eventType.startsWith("deployment", ignoreCase = true)
                        ) -> {
                    "⚠ $severityStr SLA breach"
                }
                eventType.contains("succeeded", ignoreCase = true) ||
                    eventType.contains("success", ignoreCase = true) ||
                    eventType.contains("recovered", ignoreCase = true) -> {
                    "✓ Success"
                }
                eventType.contains("failed", ignoreCase = true) -> {
                    "⚠ Failed"
                }
                else -> {
                    "⚠ $severityStr"
                }
            }

        val alertId = frame.eventId
            ?: d.str("event_id", rawFallback)
            ?: extractField(rawString, "event_id")
            ?: frame.seq
            ?: System.currentTimeMillis().toString()

        val effectiveRiskType = riskType
            ?: if (summary.contains("PR #", ignoreCase = true) ||
                title.contains("PR", ignoreCase = true)
            ) {
                "STALE_PR"
            } else {
                null
            }

        val subjectType = d.str("subject_type", rawFallback)
            ?: extractField(rawString, "subject_type")
        val pullRequestId = d.str("pull_request_id", rawFallback)
            ?: extractField(rawString, "pull_request_id")
            ?: (d.str("subject_id", rawFallback) ?: extractField(rawString, "subject_id"))
                ?.takeIf {
                    subjectType.equals("pull_request", ignoreCase = true) ||
                        subjectType.equals("PULL_REQUEST", ignoreCase = true) ||
                        effectiveRiskType.equals("STALE_PR", ignoreCase = true)
                }

        return AlertItem(
            id = alertId,
            seq = frame.seq ?: alertId,
            eventType = eventType,
            title = title,
            summary = summary,
            severity = severity,
            projectId = resolvedProjectId,
            tenantId = frame.tenantId ?: d.str("tenant_id", rawFallback) ?: "",
            occurredAt = frame.occurredAt ?: d.str("occurred_at", rawFallback) ?: "",
            eventId = alertId,
            pullRequestId = pullRequestId,
            description = summary,
            serviceTag = serviceTag,
            badgeText = badgeText,
            sourcePlatform = sourcePlatform,
            timeAgo = "Just now",
            authorHandle = authorHandle,
            pingPongCycles = pingPongCycles,
            reviewerHandle = reviewerHandle,
            riskType = effectiveRiskType
        )
    }

    private fun JsonObject?.str(key: String, fallback: JsonObject? = null): String? {
        val element = this?.get(key) ?: fallback?.get(key)
        return when (element) {
            is JsonPrimitive -> element.content.takeIf { it != "null" && it.isNotBlank() }
            is JsonNull -> null
            else -> element?.toString()?.removeSurrounding("\"")?.takeIf {
                it != "null" &&
                    it.isNotBlank()
            }
        }
    }

    private fun JsonObject?.intVal(key: String, fallback: JsonObject? = null): Int? {
        val element = this?.get(key) ?: fallback?.get(key)
        return when (element) {
            is JsonPrimitive -> element.content.toIntOrNull()
            else -> element?.toString()?.removeSurrounding("\"")?.toIntOrNull()
        }
    }

    fun removeAlert(alertId: String) {
        val cleanId = alertId.trim().removePrefix("#")
        if (cleanId.isEmpty()) return

        _alerts.update { list ->
            list.filterNot { item ->
                val itemIdClean = item.id.trim().removePrefix("#")
                val itemEventIdClean = item.eventId.trim().removePrefix("#")
                val itemPrIdClean = item.pullRequestId?.trim()?.removePrefix("#")
                itemIdClean.equals(cleanId, ignoreCase = true) ||
                    itemEventIdClean.equals(cleanId, ignoreCase = true) ||
                    itemPrIdClean?.equals(cleanId, ignoreCase = true) == true
            }
        }
    }

    fun refreshWebSocket() {
        Log.d(TAG, "User requested manual WebSocket refresh")
        webSocketClient.disconnect()
        webSocketClient.connect()
    }

    override fun onCleared() {
        super.onCleared()
        webSocketClient.disconnect()
    }

    companion object {
        private const val TAG = "AlertsViewModel"
    }
}
