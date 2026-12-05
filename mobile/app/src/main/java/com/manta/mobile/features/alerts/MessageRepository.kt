package com.manta.mobile.features.alerts

import android.content.Context
import android.util.Log
import com.manta.mobile.ui.cards.ActionSeverity
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

object MessageRepository {
    private const val PREFS_NAME = "manta_fcm_alerts_prefs"
    private const val KEY_ALERTS_JSON = "saved_alerts_json"
    private const val TAG = "MessageRepository"

    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        coerceInputValues = true
    }

    private val alertMap = mutableMapOf<String, AlertItem>()
    private val _alertsFlow = MutableStateFlow<List<AlertItem>>(emptyList())
    val alertsFlow: StateFlow<List<AlertItem>> = _alertsFlow.asStateFlow()

    private val _latestMessage = MutableStateFlow("Waiting for Firebase message...")
    val latestMessage: StateFlow<String> = _latestMessage.asStateFlow()

    fun init(context: Context) {
        try {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val jsonStr = prefs.getString(KEY_ALERTS_JSON, null)
            if (!jsonStr.isNullOrBlank()) {
                val savedList = json.decodeFromString<List<AlertItem>>(jsonStr)
                savedList.forEach { alertMap[it.id] = it }
                _alertsFlow.value = alertMap.values.toList()
                Log.d(TAG, "Loaded ${savedList.size} alerts from persistent storage")
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error loading saved alerts: ${e.message}", e)
        }
    }

    private fun persist(context: Context) {
        try {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val list = alertMap.values.toList()
            val jsonStr = json.encodeToString(list)
            prefs.edit().putString(KEY_ALERTS_JSON, jsonStr).apply()
            Log.d(TAG, "Persisted ${list.size} alerts to disk")
        } catch (e: Exception) {
            Log.e(TAG, "Error persisting alerts: ${e.message}", e)
        }
    }

    fun updateMessage(newMessageTitle: String, newMessageBody: String) {
        _latestMessage.value = "Title: $newMessageTitle, Body: $newMessageBody"
    }

    fun ingestFcmData(context: Context, data: Map<String, String>): String? {
        val alertId = data["alert_id"] ?: data["event_id"] ?: return null
        val title = data["title"]?.takeIf { it.isNotBlank() } ?: "M.A.N.T.A. Alert"
        val body = data["body"]?.takeIf { it.isNotBlank() }
            ?: data["summary"]?.takeIf { it.isNotBlank() }
            ?: "Incoming alert notification."
        val severity = data["severity"] ?: "CRITICAL"
        val serviceTag = data["service_tag"] ?: "auth-service"
        val authorHandle = data["author_handle"] ?: "@alex_k"
        val reviewerHandle = data["reviewer_handle"] ?: "@thijn-lead"
        val pingPongCycles = data["ping_pong_cycles"]?.toIntOrNull() ?: 6
        val eventType = data["event_type"] ?: "risk.detected"
        val projectId = data["project_id"]?.takeIf { it.isNotBlank() }
        val tenantId = data["tenant_id"] ?: ""
        val occurredAt = data["occurred_at"] ?: "Just now"

        saveAlert(
            context = context,
            alertId = alertId,
            title = title,
            body = body,
            severity = severity,
            serviceTag = serviceTag,
            authorHandle = authorHandle,
            reviewerHandle = reviewerHandle,
            pingPongCycles = pingPongCycles,
            eventType = eventType,
            projectId = projectId,
            tenantId = tenantId,
            occurredAt = occurredAt
        )
        return alertId
    }

    fun saveAlert(
        context: Context? = null,
        alertId: String,
        title: String,
        body: String,
        severity: String = "CRITICAL",
        serviceTag: String = "auth-service",
        authorHandle: String = "@alex_k",
        reviewerHandle: String = "@thijn-lead",
        pingPongCycles: Int = 6,
        eventType: String = "risk.detected",
        projectId: String? = null,
        tenantId: String = "",
        occurredAt: String = "Just now"
    ) {
        val actionSeverity = when (severity.uppercase()) {
            "CRITICAL", "HIGH", "SEV-1", "DANGER" -> ActionSeverity.Danger
            "MEDIUM", "SEV-2", "ALERT" -> ActionSeverity.Alert
            else -> ActionSeverity.Info
        }

        val alertItem = AlertItem(
            id = alertId,
            seq = "0",
            eventType = eventType,
            title = title,
            summary = body,
            severity = actionSeverity,
            projectId = projectId,
            tenantId = tenantId,
            occurredAt = occurredAt,
            description = body,
            serviceTag = serviceTag,
            badgeText = "⚠ $severity SLA breach",
            sourcePlatform = "GitHub",
            timeAgo = "Just now",
            authorHandle = authorHandle,
            pingPongCycles = pingPongCycles,
            reviewerHandle = reviewerHandle
        )

        alertMap.remove(alertId)
        alertMap[alertId] = alertItem
        _alertsFlow.value = alertMap.values.toList()
        updateMessage(title, body)

        context?.let { persist(it) }
    }

    fun getAlert(alertId: String): AlertItem =
        alertMap[alertId] ?: alertMap.values.lastOrNull() ?: AlertItem(
            id = alertId,
            seq = "0",
            eventType = "risk.detected",
            title = "PR: Auth JWT refresh token rotation",
            summary = "Deadlock risk in token invalidation handler during Redis failover. " +
                "Security review hasn't progressed in 48 hours.",
            severity = ActionSeverity.Danger,
            projectId = null,
            tenantId = "",
            occurredAt = "Just now",
            description = "Deadlock risk in token invalidation handler during Redis failover. " +
                "Security review hasn't progressed in 48 hours.",
            serviceTag = "auth-service",
            badgeText = "⚠ CRITICAL SLA breach",
            sourcePlatform = "GitHub",
            timeAgo = "Just now",
            authorHandle = "@alex_k",
            pingPongCycles = 6,
            reviewerHandle = "@thijn-lead"
        )
}