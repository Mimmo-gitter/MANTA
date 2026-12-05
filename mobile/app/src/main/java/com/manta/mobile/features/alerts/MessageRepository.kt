package com.manta.mobile.features.alerts

import android.content.Context
import android.util.Log
import com.manta.mobile.ui.cards.ActionSeverity
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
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

    private var appContext: Context? = null
    private var isInitialized = false
    private val alertMap = mutableMapOf<String, AlertItem>()
    private val _alertsFlow = MutableStateFlow<List<AlertItem>>(emptyList())
    val alertsFlow: StateFlow<List<AlertItem>> = _alertsFlow.asStateFlow()

    private val _latestMessage = MutableStateFlow("Waiting for Firebase message...")
    val latestMessage: StateFlow<String> = _latestMessage.asStateFlow()

    fun init(context: Context) {
        appContext = context.applicationContext
        if (isInitialized) return
        try {
            val prefs = appContext!!.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val jsonStr = prefs.getString(KEY_ALERTS_JSON, null)
            if (!jsonStr.isNullOrBlank()) {
                val savedList = json.decodeFromString<List<AlertItem>>(jsonStr)
                savedList.forEach { item ->
                    alertMap.putIfAbsent(item.id, item)
                }
                _alertsFlow.value = alertMap.values.toList()
                Log.d(TAG, "Loaded ${savedList.size} alerts from persistent storage")
            }
            isInitialized = true
        } catch (e: Exception) {
            Log.e(TAG, "Error loading saved alerts: ${e.message}", e)
        }
    }

    private fun persist(context: Context? = appContext) {
        val targetContext = context ?: return
        try {
            val prefs = targetContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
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
        init(context)
        val alertId = data["alert_id"] ?: data["event_id"] ?: return null
        val title = data["title"]?.takeIf { it.isNotBlank() } ?: "M.A.N.T.A. Alert"
        val body = data["body"]?.takeIf { it.isNotBlank() }
            ?: data["summary"]?.takeIf { it.isNotBlank() }
            ?: "Incoming alert notification."
        val severity = data["severity"] ?: "CRITICAL"
        val serviceTag = data["service_tag"] ?: "general"
        val authorHandle = data["author_handle"] ?: "@system"
        val reviewerHandle = data["reviewer_handle"] ?: "@lead"
        val pingPongCycles = data["ping_pong_cycles"]?.toIntOrNull() ?: 0
        val eventType = data["event_type"] ?: "risk.detected"
        val riskType = data["risk_type"]?.takeIf { it.isNotBlank() }
        val sourcePlatform = data["source_platform"]?.takeIf { it.isNotBlank() }
            ?: if (riskType.equals("STALE_PR", ignoreCase = true)) "GitHub" else "System"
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
            riskType = riskType,
            sourcePlatform = sourcePlatform,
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
        serviceTag: String = "general",
        authorHandle: String = "@system",
        reviewerHandle: String = "@lead",
        pingPongCycles: Int = 0,
        eventType: String = "risk.detected",
        riskType: String? = null,
        sourcePlatform: String = "System",
        projectId: String? = null,
        tenantId: String = "",
        occurredAt: String = "Just now"
    ) {
        (context ?: appContext)?.let { init(it) }

        val actionSeverity = when (severity.uppercase()) {
            "CRITICAL", "HIGH", "SEV-1", "DANGER" -> ActionSeverity.Danger
            "MEDIUM", "SEV-2", "ALERT" -> ActionSeverity.Alert
            else -> ActionSeverity.Info
        }

        val badgeText = if (riskType.equals("STALE_PR", ignoreCase = true)) {
            "⚠ $severity SLA breach"
        } else {
            "⚠ $severity"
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
            badgeText = badgeText,
            sourcePlatform = sourcePlatform,
            timeAgo = "Just now",
            authorHandle = authorHandle,
            pingPongCycles = pingPongCycles,
            reviewerHandle = reviewerHandle,
            riskType = riskType
        )

        alertMap.remove(alertId)
        alertMap[alertId] = alertItem
        _alertsFlow.value = alertMap.values.toList()
        updateMessage(title, body)

        persist(context ?: appContext)
    }

    fun removeAlert(alertId: String, context: Context? = null) {
        val effectiveContext = context ?: appContext
        effectiveContext?.let { init(it) }

        val raw = alertId.trim()
        if (raw.isEmpty()) return

        val cleanId = raw.removePrefix("#")
        val prefixedId = "#$cleanId"

        val keysToRemove = alertMap.filter { (key, item) ->
            val itemCleanId = item.id.trim().removePrefix("#")
            val itemCleanEventId = item.eventId.trim().removePrefix("#")
            key.equals(raw, ignoreCase = true) ||
                key.equals(cleanId, ignoreCase = true) ||
                key.equals(prefixedId, ignoreCase = true) ||
                itemCleanId.equals(cleanId, ignoreCase = true) ||
                itemCleanEventId.equals(cleanId, ignoreCase = true)
        }.keys.toList()

        if (keysToRemove.isNotEmpty()) {
            keysToRemove.forEach { alertMap.remove(it) }
            _alertsFlow.value = alertMap.values.toList()
            persist(effectiveContext)
            Log.d(TAG, "Removed alert(s) $keysToRemove for id=$alertId")
        }
    }

    fun getAlert(alertId: String): AlertItem? = alertMap[alertId]
}