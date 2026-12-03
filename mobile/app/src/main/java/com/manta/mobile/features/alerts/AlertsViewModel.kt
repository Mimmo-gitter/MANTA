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
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

enum class ConnectionDisplayStatus {
    Live,
    Reconnecting,
    Offline,
    Connecting
}

class AlertsViewModel(private val authRepository: AuthRepository) : ViewModel() {
    private val _alerts = MutableStateFlow<List<AlertItem>>(emptyList())
    val alerts: StateFlow<List<AlertItem>> = _alerts.asStateFlow()

    private val _connectionStatus =
        MutableStateFlow(ConnectionDisplayStatus.Connecting)
    val connectionStatus: StateFlow<ConnectionDisplayStatus> =
        _connectionStatus.asStateFlow()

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
    }

    private fun startWebSocketStream() {
        viewModelScope.launch {
            launch {
                webSocketClient.connectionState.collect { state ->
                    _connectionStatus.value = when (state) {
                        WebSocketConnectionState.Connected ->
                            ConnectionDisplayStatus.Live
                        WebSocketConnectionState.Reconnecting ->
                            ConnectionDisplayStatus.Reconnecting
                        WebSocketConnectionState.Connecting ->
                            ConnectionDisplayStatus.Connecting
                        WebSocketConnectionState.Disconnected,
                        is WebSocketConnectionState.AuthError ->
                            ConnectionDisplayStatus.Offline
                    }
                }
            }

            launch {
                webSocketClient.incomingFrames.collect { frame ->
                    when (frame.type) {
                        "event" -> {
                            val seq = frame.seq ?: return@collect
                            val eventId = frame.eventId ?: seq
                            val alertItem = parseAlertItem(frame)

                            val currentList = _alerts.value.toMutableList()
                            if (currentList.none { it.seq == seq || it.eventId == eventId }) {
                                currentList.add(0, alertItem)
                                _alerts.value = currentList

                                val session =
                                    (
                                        authRepository.authState.value
                                            as? AuthState.Authenticated
                                        )?.session
                                val tenantId = session?.tenantId
                                if (!tenantId.isNullOrBlank()) {
                                    authRepository.saveLastSeq(tenantId, seq)
                                }
                            }
                        }
                        "REPLAY_GAP" -> {
                            Log.w(
                                TAG,
                                "Received REPLAY_GAP: reason=${frame.reason}, action=${frame.action}"
                            )
                            _alerts.value = emptyList()
                        }
                        "pong" -> {
                            Log.d(TAG, "Received pong frame")
                        }
                    }
                }
            }

            webSocketClient.connect()
        }
    }

    private fun JsonObject?.str(key: String, rawFallback: String? = null): String? {
        val element = this?.get(key)
        if (element != null && element !is JsonNull) {
            if (element is JsonPrimitive) {
                val c = element.contentOrNull?.takeIf { it.isNotBlank() }
                if (c != null) return c
            }
            val s = element.toString().removeSurrounding("\"").takeIf { it.isNotBlank() }
            if (s != null && s != "null") return s
        }
        if (!rawFallback.isNullOrBlank()) {
            return extractRegexValue(rawFallback, key)
        }
        return null
    }

    private fun extractRegexValue(rawString: String, key: String): String? {
        val regex = Regex("\"$key\"\\s*:\\s*(?:\"([^\"]*)\"|([A-Za-z0-9_-]+))")
        val match = regex.find(rawString)
        return match?.groupValues?.get(1)?.takeIf { it.isNotBlank() }
            ?: match?.groupValues?.get(2)?.takeIf { it.isNotBlank() }
    }

    private fun repairAndParseJson(rawString: String): JsonObject? {
        val trimmed = rawString.trim()
        if (trimmed.isEmpty()) return null

        val direct = runCatching {
            jsonParser.parseToJsonElement(trimmed) as? JsonObject
        }.getOrNull()
        if (direct != null) return direct

        val sb = StringBuilder(trimmed)
        var inString = false
        var isEscaped = false
        var openBraces = 0
        var openBrackets = 0

        for (ch in trimmed) {
            if (isEscaped) {
                isEscaped = false
                continue
            }
            if (ch == '\\') {
                isEscaped = true
                continue
            }
            if (ch == '"') {
                inString = !inString
                continue
            }
            if (!inString) {
                if (ch == '{') openBraces++
                if (ch == '}') openBraces = (openBraces - 1).coerceAtLeast(0)
                if (ch == '[') openBrackets++
                if (ch == ']') openBrackets = (openBrackets - 1).coerceAtLeast(0)
            }
        }

        if (inString) {
            sb.append('"')
        }
        repeat(openBrackets) { sb.append(']') }
        repeat(openBraces) { sb.append('}') }

        val repairedString = sb.toString()
        return runCatching {
            jsonParser.parseToJsonElement(repairedString) as? JsonObject
        }.getOrNull()
    }

    private fun extractPayload(
        frame: WebSocketIncomingFrame
    ): Triple<JsonObject?, String?, String?> {
        var currentObj: JsonObject? = frame.data ?: return Triple(null, frame.projectId, null)
        var resolvedProjectId = frame.projectId
        var capturedRawString: String? = null

        while (true) {
            val target = currentObj ?: break
            val rawString = target.str("raw")
            if (!rawString.isNullOrBlank()) {
                capturedRawString = rawString
                val parsed = repairAndParseJson(rawString)
                if (parsed != null) {
                    if (resolvedProjectId.isNullOrBlank()) {
                        resolvedProjectId = parsed.str("project_id", rawString)
                    }
                    val inner = parsed["data"] as? JsonObject ?: parsed
                    currentObj = inner
                    continue
                }
            }
            break
        }

        if (resolvedProjectId.isNullOrBlank()) {
            resolvedProjectId = currentObj.str("project_id", capturedRawString)
        }

        return Triple(currentObj, resolvedProjectId, capturedRawString)
    }

    private fun parseAlertItem(frame: WebSocketIncomingFrame): AlertItem {
        val (d, resolvedProjectId, rawFallback) = extractPayload(frame)
        val eventType = frame.eventType ?: d.str("event_type", rawFallback) ?: "UNKNOWN"
        val riskType = d.str("risk_type", rawFallback) ?: d.str("badge_text", rawFallback)

        val explicitTitle = d.str("title", rawFallback)
            ?: d.str("pr_title", rawFallback)
            ?: d.str("summary", rawFallback)
            ?: d.str("message", rawFallback)
            ?: d.str("name", rawFallback)

        val explicitDesc = d.str("description", rawFallback)
            ?: d.str("desc", rawFallback)
            ?: d.str("details", rawFallback)
            ?: d.str("reason", rawFallback)

        val (
            defaultTitle,
            defaultDesc,
            defaultSource,
            defaultBadge,
            defaultSeverity
        ) = when (eventType) {
            "risk.detected" -> when (riskType) {
                "STALE_PR" -> {
                    val prNum = d.str("external_pr_number", rawFallback)
                    val prTitle = d.str("pr_title", rawFallback)
                        ?: d.str("title", rawFallback)
                        ?: "Stale PR"
                    val prFormattedTitle = if (prNum != null) "PR #$prNum: $prTitle" else prTitle

                    val idleHours = d.str("idle_hours", rawFallback)
                    val slaHours = d.str("threshold_hours", rawFallback)
                    val formattedDesc = if (idleHours != null && slaHours != null) {
                        "Idle for ${idleHours}h (SLA ${slaHours}h)"
                    } else if (idleHours != null) {
                        "Idle for ${idleHours}h"
                    } else {
                        "Stale pull request detected."
                    }

                    listOf(
                        prFormattedTitle,
                        formattedDesc,
                        "GitHub",
                        "⏳ Stale PR",
                        ActionSeverity.Danger
                    )
                }
                "INCIDENT_SPIKE" -> listOf(
                    "Incident Spike (${d.str("incident_count", rawFallback) ?: "?"} incidents)",
                    "${d.str("incident_count", rawFallback) ?: "?"} incidents within ${
                        d.str("window_minutes", rawFallback) ?: "?"
                    } min",
                    "Monitor",
                    "🔥 Incident Spike",
                    ActionSeverity.Danger
                )
                else -> listOf(
                    if (!riskType.isNullOrBlank()) "Risk Detected: $riskType" else "Risk Detected",
                    "Automated risk detection trigger.",
                    "System",
                    "⚠ Risk",
                    ActionSeverity.Alert
                )
            }
            "deployment.failed" -> listOf(
                "Deploy ${d.str("status", rawFallback) ?: "FAILED"} (${
                    d.str("environment", rawFallback) ?: "prod"
                })",
                "Commit ${d.str("commit_sha", rawFallback)?.take(7) ?: "unknown"} failed",
                "GitHub",
                "❌ Deploy Failed",
                ActionSeverity.Danger
            )
            "deployment.succeeded" -> listOf(
                "Deploy Succeeded (${d.str("environment", rawFallback) ?: "prod"})",
                "Commit ${d.str("commit_sha", rawFallback)?.take(7) ?: "unknown"} deployed",
                "GitHub",
                "🚀 Deployed",
                ActionSeverity.Info
            )
            "incident.linked" -> listOf(
                "Incident ${d.str("issue_key", rawFallback) ?: ""} linked",
                "Correlated via ${d.str("correlation_source", rawFallback) ?: "Jira"}",
                "Jira",
                "🔗 Incident Linked",
                ActionSeverity.Alert
            )
            "incident.opened" -> listOf(
                "Production Outage (${d.str("severity", rawFallback) ?: "SEV-1"})",
                "Health probe (${d.str("probe_source", rawFallback) ?: "webhook"}) reported FAIL",
                "Health Probe",
                "🚨 Outage Open",
                ActionSeverity.Danger
            )
            "deployment.recovered" -> listOf(
                "Production Recovered",
                "Recovered in ${d.str("recovery_time_seconds", rawFallback) ?: "?"}s",
                "Health Probe",
                "✅ Recovered",
                ActionSeverity.Info
            )
            else -> listOf(
                eventType,
                "Automated event notification.",
                "System",
                "⚠ Event",
                ActionSeverity.Info
            )
        }

        val finalTitle = explicitTitle ?: (defaultTitle as String)
        val finalDesc = explicitDesc ?: (defaultDesc as String)

        val severityStr = d.str("severity", rawFallback)
            ?: d.str("risk_severity", rawFallback)
            ?: d.str("level", rawFallback)

        val severity = when (severityStr?.uppercase()) {
            "CRITICAL", "HIGH", "SEV-1", "DANGER" -> ActionSeverity.Danger
            "MEDIUM", "SEV-2", "ALERT" -> ActionSeverity.Alert
            "LOW", "INFO" -> ActionSeverity.Info
            else -> defaultSeverity as ActionSeverity
        }

        val sourcePlatform = d.str("source_platform", rawFallback)
            ?: d.str("source", rawFallback)
            ?: d.str("platform", rawFallback)
            ?: (defaultSource as String)

        val badgeText = d.str("badge_text", rawFallback)
            ?: d.str("badge", rawFallback)
            ?: (defaultBadge as String)

        val authorHandle = d.str("author_handle", rawFallback)
            ?: d.str("author_pseudonym_id", rawFallback)
            ?: d.str("author", rawFallback)
            ?: "@system"

        val reviewerHandle = d.str("reviewer_handle", rawFallback)
            ?: d.str("reviewer", rawFallback)
            ?: d.str("assignee", rawFallback)
            ?: "@lead"

        val pingPong = d.str("ping_pong_cycles", rawFallback)?.toIntOrNull()
            ?: d.str("ping_pong_count", rawFallback)?.toIntOrNull()
            ?: 0

        val serviceTag = d.str("service_tag", rawFallback)
            ?: d.str("environment", rawFallback)
            ?: d.str("probe_source", rawFallback)
            ?: d.str("service", rawFallback)
            ?: "production"

        return AlertItem(
            seq = frame.seq ?: "",
            eventId = frame.eventId ?: d.str("event_id", rawFallback) ?: frame.seq ?: "",
            eventType = eventType,
            tenantId = frame.tenantId ?: d.str("tenant_id", rawFallback) ?: "",
            projectId = resolvedProjectId ?: frame.projectId ?: "",
            occurredAt = frame.occurredAt ?: d.str("occurred_at", rawFallback) ?: "",
            title = finalTitle,
            description = finalDesc,
            serviceTag = serviceTag,
            severity = severity,
            badgeText = badgeText,
            sourcePlatform = sourcePlatform,
            timeAgo = d.str("time_ago", rawFallback) ?: "Just now",
            authorHandle = authorHandle,
            pingPongCycles = pingPong,
            reviewerHandle = reviewerHandle
        )
    }

    fun reconcileFromSnapshot(
        activeRisks: List<com.manta.mobile.core.network.DashboardRiskDto>,
        lastSeq: String
    ) {
        val reconciledItems = activeRisks.map { risk ->
            val severity = when (risk.severity.uppercase()) {
                "CRITICAL", "HIGH", "SEV-1", "DANGER" -> ActionSeverity.Danger
                "MEDIUM", "SEV-2", "ALERT" -> ActionSeverity.Alert
                "LOW", "INFO" -> ActionSeverity.Info
                else -> ActionSeverity.Alert
            }
            AlertItem(
                seq = lastSeq,
                eventId = risk.id,
                eventType = "risk.detected",
                tenantId = "",
                projectId = risk.subjectId,
                occurredAt = risk.createdAt,
                title = "Risk: ${risk.type}",
                description = "Active ${risk.severity} risk on ${risk.subjectType}",
                serviceTag = risk.subjectType.lowercase(),
                severity = severity,
                badgeText = "⚠ ${risk.type}",
                sourcePlatform = "System",
                timeAgo = "Active",
                authorHandle = "@system",
                pingPongCycles = 0,
                reviewerHandle = "@lead"
            )
        }
        _alerts.value = reconciledItems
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

data class AlertItem(
    val seq: String,
    val eventId: String,
    val eventType: String,
    val tenantId: String,
    val projectId: String,
    val occurredAt: String,
    val title: String,
    val description: String,
    val serviceTag: String,
    val severity: ActionSeverity,
    val badgeText: String,
    val sourcePlatform: String,
    val timeAgo: String,
    val authorHandle: String,
    val pingPongCycles: Int,
    val reviewerHandle: String
)
