package com.manta.mobile.features.alerts

import android.util.Log
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.manta.mobile.core.network.AlertsWebSocketClient
import com.manta.mobile.core.network.WebSocketConnectionState
import com.manta.mobile.core.network.WebSocketIncomingFrame
import com.manta.mobile.data.auth.AuthState
import com.manta.mobile.data.auth.JwtUtils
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

class AlertsViewModel(private val authRepository: AuthRepository) : ViewModel() {
    private val _alerts = MutableStateFlow<List<AlertItem>>(emptyList())
    val alerts: StateFlow<List<AlertItem>> = _alerts.asStateFlow()

    private val _connectionStatus =
        MutableStateFlow(StreamConnectionStatus.Connecting)
    val connectionStatus: StateFlow<StreamConnectionStatus> =
        _connectionStatus.asStateFlow()

    private val removedCleanIds = mutableSetOf<String>()

    private val jsonParser = Json {
        ignoreUnknownKeys = true
        isLenient = true
        coerceInputValues = true
    }

    private val webSocketClient = AlertsWebSocketClient(
        authRepository = authRepository,
        tokenProvider = { authRepository.getAccessToken() },
        tenantIdProvider = {
            val session =
                (authRepository.authState.value as? AuthState.Authenticated)?.session
            session?.tenantId
                ?: JwtUtils.parseClaims(authRepository.getAccessToken() ?: "")?.tenantId
        },
        lastSeqProvider = { tenantId -> authRepository.getLastSeq(tenantId) }
    )

    init {
        startWebSocketStream()
        observeLocalMessages()
    }

    private fun observeLocalMessages() {
        viewModelScope.launch {
            MessageRepository.alertsFlow.collect { localAlerts ->
                val activeLocalCleanIds = localAlerts.map {
                    it.id.trim().removePrefix("#").lowercase()
                }.toSet()

                _alerts.update { existing ->
                    val currentList = existing
                        .filterNot { alert ->
                            val clean = alert.id.trim().removePrefix("#").lowercase()
                            clean in removedCleanIds ||
                                (alert.seq == "0" && clean !in activeLocalCleanIds)
                        }
                        .toMutableList()

                    for (localAlert in localAlerts) {
                        val localClean = localAlert.id.trim().removePrefix("#").lowercase()
                        if (localClean in removedCleanIds) continue
                        if (currentList.none {
                                it.id.trim().removePrefix(
                                    "#"
                                ).equals(localClean, ignoreCase = true) ||
                                    it.eventId.trim().removePrefix(
                                        "#"
                                    ).equals(localClean, ignoreCase = true)
                            }
                        ) {
                            currentList.add(0, localAlert)
                        }
                    }
                    currentList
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
                    when (frame.type) {
                        "event" -> {
                            val seq = frame.seq ?: return@collect
                            val eventId = frame.eventId ?: seq
                            val cleanEventId = eventId.trim().removePrefix("#").lowercase()
                            if (cleanEventId in removedCleanIds) return@collect

                            val alertItem = parseAlertItem(frame)

                            val currentList = _alerts.value.toMutableList()
                            if (currentList.none { it.seq == seq || it.id == eventId }) {
                                currentList.add(0, alertItem)
                                _alerts.value = currentList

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
                        "control" -> {
                            val controlType = frame.data?.get("control_type")?.toString()
                                ?.removeSurrounding("\"")
                            if (controlType == "REPLAY_GAP" || frame.eventType == "REPLAY_GAP") {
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
                            }
                        }
                    }
                }
            }

            webSocketClient.connect()
        }
    }

    private fun parseAlertItem(frame: WebSocketIncomingFrame): AlertItem {
        val rawData = frame.data
        val d = if (rawData is JsonObject) rawData else null

        val rawFallback = runCatching {
            d?.get("raw")?.toString()?.removeSurrounding("\"")?.let {
                jsonParser.parseToJsonElement(it) as? JsonObject
            }
        }.getOrNull()

        val resolvedProjectId = d?.str("project_id", rawFallback) ?: frame.projectId

        val eventType = frame.eventType ?: "event"
        val riskType = d?.str("risk_type", rawFallback)
        val title = when {
            eventType == "deployment.failed" -> "Deployment Failed"
            riskType == "STALE_PR" -> "Stale Pull Request"
            riskType == "INCIDENT_SPIKE" -> "Incident Spike"
            else -> eventType
        }

        val summary = d?.str("summary", rawFallback)
            ?: d?.str("environment", rawFallback)?.let { "Environment: $it" }
            ?: "Real-time alert (${frame.seq ?: "live"})"

        val severityStr = d?.str("severity", rawFallback)
            ?: if (eventType == "deployment.failed") "CRITICAL" else "HIGH"

        val severity = when (severityStr.uppercase()) {
            "CRITICAL", "HIGH", "SEV-1", "DANGER" -> ActionSeverity.Danger
            "MEDIUM", "SEV-2", "ALERT" -> ActionSeverity.Alert
            else -> ActionSeverity.Info
        }

        val sourcePlatform = d?.str("source_platform", rawFallback)
            ?: if (riskType.equals("STALE_PR", ignoreCase = true) ||
                eventType.startsWith("pull_request", ignoreCase = true)
            ) {
                "GitHub"
            } else {
                "System"
            }

        return AlertItem(
            id = frame.eventId ?: d.str("event_id", rawFallback) ?: frame.seq ?: "",
            seq = frame.seq ?: "",
            eventType = eventType,
            title = title,
            summary = summary,
            severity = severity,
            projectId = resolvedProjectId,
            tenantId = frame.tenantId ?: d.str("tenant_id", rawFallback) ?: "",
            occurredAt = frame.occurredAt ?: d.str("occurred_at", rawFallback) ?: "",
            sourcePlatform = sourcePlatform,
            riskType = riskType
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

    fun removeAlert(alertId: String) {
        val cleanId = alertId.trim().removePrefix("#")
        if (cleanId.isEmpty()) return
        removedCleanIds.add(cleanId.lowercase())

        _alerts.update { list ->
            list.filterNot { item ->
                item.id.trim().removePrefix("#").equals(cleanId, ignoreCase = true) ||
                    item.eventId.trim().removePrefix("#").equals(cleanId, ignoreCase = true)
            }
        }
        MessageRepository.removeAlert(alertId)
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