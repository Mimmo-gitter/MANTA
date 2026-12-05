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

    fun saveAlert(
        context: Context? = null,
        alertId: String,
        title: String,
        body: String,
        severity: String = "CRITICAL",
        serviceTag: String = "auth-service",
        authorHandle: String = "@alex_k",
        reviewerHandle: String = "@thijn-lead",
        pingPongCycles: Int = 6
    ) {
        val actionSeverity = when (severity.uppercase()) {
            "CRITICAL", "HIGH", "SEV-1", "DANGER" -> ActionSeverity.Danger
            "MEDIUM", "SEV-2", "ALERT" -> ActionSeverity.Alert
            else -> ActionSeverity.Info
        }

        val alertItem = AlertItem(
            id = alertId,
            seq = "0",
            eventType = "risk.detected",
            title = title,
            summary = body,
            severity = actionSeverity,
            projectId = null,
            tenantId = "",
            occurredAt = "Just now",
            description = body,
            serviceTag = serviceTag,
            badgeText = "⚠ $severity SLA breach",
            sourcePlatform = "GitHub",
            timeAgo = "Just now",
            authorHandle = authorHandle,
            pingPongCycles = pingPongCycles,
            reviewerHandle = reviewerHandle
        )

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
