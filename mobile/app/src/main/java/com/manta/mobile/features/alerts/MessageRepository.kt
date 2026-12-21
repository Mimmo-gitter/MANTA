package com.manta.mobile.features.alerts

import android.content.Context
import android.util.Log
import androidx.core.content.edit
import com.manta.mobile.core.network.DashboardRiskDto
import com.manta.mobile.core.network.WebSocketIncomingFrame
import com.manta.mobile.ui.cards.ActionSeverity
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

data class NotificationDeepLink(
    val projectId: String? = null,
    val alertType: String? = null,
    val dashboardUrl: String? = null,
    val eventType: String? = null
)

object MessageRepository {
    private const val PREFS_NAME = "manta_fcm_alerts_prefs"
    private const val KEY_ALERTS_JSON = "saved_alerts_json"
    private const val KEY_REMOVED_IDS = "saved_removed_ids"
    private const val TAG = "MessageRepository"

    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        coerceInputValues = true
    }

    private var appContext: Context? = null
    private var isInitialized = false
    private val alertMap = mutableMapOf<String, AlertItem>()
    private val removedIdsSet = mutableSetOf<String>()
    private val _alertsFlow = MutableStateFlow<List<AlertItem>>(emptyList())
    val alertsFlow: StateFlow<List<AlertItem>> = _alertsFlow.asStateFlow()

    private val _latestDeepLink = MutableStateFlow<NotificationDeepLink?>(null)
    val latestDeepLink: StateFlow<NotificationDeepLink?> = _latestDeepLink.asStateFlow()

    fun updateDeepLink(deepLink: NotificationDeepLink?) {
        _latestDeepLink.value = deepLink
    }

    fun init(context: Context) {
        appContext = context.applicationContext
        if (isInitialized) return
        try {
            val prefs = appContext!!.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val removedJson = prefs.getString(KEY_REMOVED_IDS, null)
            if (!removedJson.isNullOrBlank()) {
                val set = json.decodeFromString<Set<String>>(removedJson)
                removedIdsSet.addAll(set)
            }
            val jsonStr = prefs.getString(KEY_ALERTS_JSON, null)
            if (!jsonStr.isNullOrBlank()) {
                val savedList = json.decodeFromString<List<AlertItem>>(jsonStr)
                savedList.forEach { item ->
                    val cleanId = item.id.trim().removePrefix("#")
                    val cleanPrId = item.pullRequestId?.trim()?.removePrefix("#")
                    if (!removedIdsSet.contains(cleanId) &&
                        (cleanPrId == null || !removedIdsSet.contains(cleanPrId))
                    ) {
                        alertMap.putIfAbsent(item.id, item)
                    }
                }
                _alertsFlow.value = alertMap.values.toList()
                Log.d(TAG, "Loaded ${alertMap.size} alerts from persistent storage")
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
            prefs.edit { putString(KEY_ALERTS_JSON, jsonStr) }
            Log.d(TAG, "Persisted ${list.size} alerts to disk")
        } catch (e: Exception) {
            Log.e(TAG, "Error persisting alerts: ${e.message}", e)
        }
    }

    fun ingestFcmData(context: Context, data: Map<String, String>): String? {
        init(context)
        val alertId = data["alert_id"]
            ?: data["event_id"]
            ?: data["pull_request_id"]
            ?: return null

        val riskType = data["alert_type"]
            ?: data["risk_type"]
            ?: if (data.containsKey("pull_request_id")) "STALE_PR" else null

        val title = data["title"]?.takeIf { it.isNotBlank() } ?: when (riskType?.uppercase()) {
            "STALE_PR" -> {
                val prId = data["pull_request_id"] ?: alertId
                "PR #${prId.takeLast(4)}: Stale Pull Request"
            }
            "INCIDENT_SPIKE" -> "Incident Spike"
            "DEPLOYMENT_FAILED" -> "Deployment Failed"
            else -> "M.A.N.T.A. Alert"
        }

        val body = data["body"]?.takeIf { it.isNotBlank() }
            ?: data["summary"]?.takeIf { it.isNotBlank() }
            ?: when (riskType?.uppercase()) {
                "STALE_PR" -> "Pull request requires review (SLA breach)."
                "INCIDENT_SPIKE" -> "Multiple incident threshold exceeded."
                "DEPLOYMENT_FAILED" -> "Pipeline deployment execution failed."
                else -> "Incoming operational alert notification."
            }

        val severity = data["severity"] ?: "CRITICAL"
        val serviceTag = data["service_tag"] ?: "production"
        val authorHandle = data["author_handle"] ?: "@system"
        val reviewerHandle = data["reviewer_handle"] ?: "@lead"
        val pingPongCycles = data["ping_pong_cycles"]?.toIntOrNull() ?: 0
        val eventType = data["event_type"] ?: if (riskType != null) "risk.detected" else "alert"
        val sourcePlatform = data["source_platform"]?.takeIf { it.isNotBlank() }
            ?: if (riskType.equals("STALE_PR", ignoreCase = true) ||
                data.containsKey("pull_request_id")
            ) {
                "GitHub"
            } else {
                "System"
            }
        val projectId = data["project_id"]?.takeIf { it.isNotBlank() }
        val tenantId = data["tenant_id"] ?: ""
        val occurredAt = data["occurred_at"] ?: "Just now"

        val pullRequestId = data["pull_request_id"]?.takeIf { it.isNotBlank() }
            ?: data["subject_id"]?.takeIf {
                it.isNotBlank() && riskType.equals("STALE_PR", ignoreCase = true)
            }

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
            occurredAt = occurredAt,
            pullRequestId = pullRequestId
        )
        updateDeepLink(
            NotificationDeepLink(
                projectId = projectId,
                alertType = riskType,
                dashboardUrl = data["dashboard_url"],
                eventType = eventType
            )
        )
        return alertId
    }

    fun ingestActiveRisks(
        context: Context? = null,
        activeRisks: List<DashboardRiskDto>,
        defaultProjectId: String? = null
    ) {
        (context ?: appContext)?.let { init(it) }
        if (activeRisks.isEmpty()) return

        for (risk in activeRisks) {
            val alertId = risk.id
            val riskType = risk.type.ifBlank { "RISK_DETECTED" }
            val isPr = riskType.equals("STALE_PR", ignoreCase = true) ||
                risk.subjectType.equals("PULL_REQUEST", ignoreCase = true)

            val prIdVal = if (isPr) risk.subjectId.takeIf { it.isNotBlank() } else null
            if (removedIdsSet.contains(alertId.removePrefix("#")) ||
                (prIdVal != null && removedIdsSet.contains(prIdVal.removePrefix("#")))
            ) {
                continue
            }

            val title = when {
                isPr -> {
                    val displayNum =
                        risk.subjectId.takeIf { it.isNotBlank() } ?: alertId.takeLast(4)
                    "PR #$displayNum: Stale Pull Request"
                }
                riskType.equals("INCIDENT_SPIKE", ignoreCase = true) ->
                    "Incident Spike (${risk.subjectId})"
                else -> "Risk: ${riskType.replace("_", " ")}"
            }

            val body = "Active ${riskType.replace("_", " ")} on " +
                "${risk.subjectType.ifBlank { "Subject" }} ${risk.subjectId} (${risk.status})"

            saveAlert(
                context = context,
                alertId = alertId,
                title = title,
                body = body,
                severity = risk.severity.ifBlank { "CRITICAL" },
                serviceTag = "production",
                authorHandle = "@system",
                reviewerHandle = "@lead",
                pingPongCycles = 0,
                eventType = "risk.detected",
                riskType = riskType,
                sourcePlatform = if (isPr) "GitHub" else "System",
                projectId = defaultProjectId,
                tenantId = "",
                occurredAt = risk.createdAt.ifBlank { "Just now" },
                pullRequestId = prIdVal
            )
        }
    }

    fun ingestWebSocketFrame(context: Context? = null, frame: WebSocketIncomingFrame): String? {
        (context ?: appContext)?.let { init(it) }
        if (frame.type != "event") return null

        val d = frame.data

        val alertId = frame.eventId
            ?: d.str("event_id")
            ?: d.str("pull_request_id")
            ?: frame.seq
            ?: System.currentTimeMillis().toString()

        val eventType = frame.eventType ?: d.str("event_type") ?: "event"
        val riskType = d.str("risk_type") ?: d.str("alert_type")

        val subjectType = d.str("subject_type")
        val pullRequestId = d.str("pull_request_id")
            ?: d.str("subject_id")?.takeIf {
                subjectType.equals("pull_request", ignoreCase = true) ||
                    subjectType.equals("PULL_REQUEST", ignoreCase = true) ||
                    riskType.equals("STALE_PR", ignoreCase = true)
            }

        val summary = d.str("summary")
            ?: d.str("body")
            ?: d.str("environment")?.let { "Environment: $it" }
            ?: "Real-time alert (${frame.seq ?: "live"})"

        val title = d.str("title") ?: when {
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

        val severityStr = d.str("severity")
            ?: if (eventType == "deployment.failed") "CRITICAL" else "HIGH"

        val sourcePlatform = d.str("source_platform")
            ?: if (riskType.equals("STALE_PR", ignoreCase = true) ||
                eventType.startsWith("pull_request", ignoreCase = true) ||
                summary.contains("PR", ignoreCase = true)
            ) {
                "GitHub"
            } else {
                "System"
            }

        val serviceTag = d.str("service_tag") ?: "production"
        val authorHandle = d.str("author_handle") ?: "@system"
        val reviewerHandle = d.str("reviewer_handle") ?: "@lead"
        val pingPongCycles = d.intVal("ping_pong_cycles") ?: 0

        saveAlert(
            context = context,
            alertId = alertId,
            title = title,
            body = summary,
            severity = severityStr,
            serviceTag = serviceTag,
            authorHandle = authorHandle,
            reviewerHandle = reviewerHandle,
            pingPongCycles = pingPongCycles,
            eventType = eventType,
            riskType = riskType,
            sourcePlatform = sourcePlatform,
            projectId = frame.projectId ?: d.str("project_id"),
            tenantId = frame.tenantId ?: d.str("tenant_id") ?: "",
            occurredAt = frame.occurredAt ?: d.str("occurred_at") ?: "Just now",
            pullRequestId = pullRequestId
        )
        return alertId
    }

    private fun JsonObject?.str(key: String): String? {
        val element = this?.get(key) ?: return null
        if (element is JsonNull) return null
        return if (element is JsonPrimitive) {
            element.content.takeIf { it != "null" && it.isNotBlank() }
        } else {
            element.toString().removeSurrounding("\"").takeIf {
                it != "null" && it.isNotBlank()
            }
        }
    }

    private fun JsonObject?.intVal(key: String): Int? = when (val element = this?.get(key)) {
        is JsonPrimitive -> element.content.toIntOrNull()
        else -> element?.toString()?.removeSurrounding("\"")?.toIntOrNull()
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
        occurredAt: String = "Just now",
        pullRequestId: String? = null
    ) {
        (context ?: appContext)?.let { init(it) }

        val actionSeverity = when (severity.uppercase()) {
            "CRITICAL", "HIGH", "SEV-1", "DANGER" -> ActionSeverity.Danger
            "MEDIUM", "SEV-2", "ALERT" -> ActionSeverity.Alert
            else -> ActionSeverity.Info
        }

        val badgeText = when {
            riskType.equals("STALE_PR", ignoreCase = true) -> {
                "⚠ $severity SLA breach"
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
                "⚠ $severity"
            }
        }

        val calculatedTimeAgo = computeTimeAgo(occurredAt)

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
            eventId = alertId,
            pullRequestId = pullRequestId,
            description = body,
            serviceTag = serviceTag,
            badgeText = badgeText,
            sourcePlatform = sourcePlatform,
            timeAgo = calculatedTimeAgo,
            authorHandle = authorHandle,
            pingPongCycles = pingPongCycles,
            reviewerHandle = reviewerHandle,
            riskType = riskType
        )

        alertMap.remove(alertId)
        alertMap[alertId] = alertItem
        _alertsFlow.value = alertMap.values.sortedByDescending { it.occurredAt }

        persist(context ?: appContext)
    }

    private fun computeTimeAgo(occurredAt: String): String {
        val trimmed = occurredAt.trim()
        if (trimmed.isBlank() || trimmed.equals("Just now", ignoreCase = true)) {
            return "Just now"
        }

        return try {
            val instant = runCatching {
                java.time.Instant.parse(trimmed)
            }.getOrElse {
                val isoPadded = if (!trimmed.contains("Z") && !trimmed.contains("+")) {
                    "${trimmed}Z"
                } else {
                    trimmed
                }
                java.time.Instant.parse(isoPadded)
            }

            val now = java.time.Instant.now()
            val seconds = java.time.Duration.between(instant, now).seconds

            when {
                seconds < 0 -> "Just now"
                seconds < 60 -> "Just now"
                seconds < 3600 -> "${seconds / 60}m ago"
                seconds < 86400 -> "${seconds / 3600}h ago"
                else -> "${seconds / 86400}d ago"
            }
        } catch (_: Exception) {
            trimmed
        }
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
            val itemCleanPrId = item.pullRequestId?.trim()?.removePrefix("#")
            key.equals(raw, ignoreCase = true) ||
                key.equals(cleanId, ignoreCase = true) ||
                key.equals(prefixedId, ignoreCase = true) ||
                itemCleanId.equals(cleanId, ignoreCase = true) ||
                itemCleanEventId.equals(cleanId, ignoreCase = true) ||
                itemCleanPrId?.equals(cleanId, ignoreCase = true) == true
        }.keys.toList()

        if (keysToRemove.isNotEmpty()) {
            keysToRemove.forEach { key ->
                val item = alertMap[key]
                alertMap.remove(key)
                item?.id?.let { removedIdsSet.add(it.removePrefix("#")) }
                item?.pullRequestId?.let { removedIdsSet.add(it.removePrefix("#")) }
            }
            _alertsFlow.value = alertMap.values.toList()
            try {
                val prefs = effectiveContext?.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val removedJson = json.encodeToString(removedIdsSet)
                prefs?.edit { putString(KEY_REMOVED_IDS, removedJson) }
            } catch (_: Exception) {}
            persist(effectiveContext)
            Log.d(TAG, "Removed alert(s) $keysToRemove for id=$alertId")
        }
    }

    fun getAlert(alertId: String): AlertItem? = alertMap[alertId]
}
