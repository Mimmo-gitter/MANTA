package com.manta.mobile.features.alerts

import com.manta.mobile.core.network.RetrofitClientFactory
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

interface AlertWebSocketConnection {
    fun send(text: String): Boolean

    fun close()
}

interface AlertWebSocketConnector {
    fun connect(
        url: String,
        accessToken: String,
        onOpen: () -> Unit,
        onMessage: (String) -> Unit,
        onFailure: (Throwable) -> Unit
    ): AlertWebSocketConnection
}

fun interface DashboardStateFetcher {
    suspend fun fetchDashboardState(projectId: String): DashboardStateSnapshot
}

class OkHttpAlertWebSocketConnector(
    private val client: OkHttpClient = RetrofitClientFactory.createOkHttpClient()
) : AlertWebSocketConnector {
    override fun connect(
        url: String,
        accessToken: String,
        onOpen: () -> Unit,
        onMessage: (String) -> Unit,
        onFailure: (Throwable) -> Unit
    ): AlertWebSocketConnection {
        val request = Request.Builder()
            .url(url)
            .addHeader("Authorization", "Bearer $accessToken")
            .build()

        val ws = client.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    onOpen()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    onMessage(text)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    onFailure(t)
                }
            }
        )

        return object : AlertWebSocketConnection {
            override fun send(text: String): Boolean = ws.send(text)

            override fun close() {
                ws.close(1000, "client closed")
            }
        }
    }
}

class AlertStreamManager(
    private val tenantId: String,
    private val projectIds: List<String>,
    private val accessTokenProvider: () -> String,
    private val apiBaseUrl: String,
    private val connector: AlertWebSocketConnector = OkHttpAlertWebSocketConnector(),
    private val dashboardStateFetcher: DashboardStateFetcher,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
) {
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }
    private val _uiState = MutableStateFlow(AlertFeedUiState())
    val uiState: StateFlow<AlertFeedUiState> = _uiState.asStateFlow()

    private val processedSeqs = LinkedHashSet<String>()
    private var activeConnection: AlertWebSocketConnection? = null
    private var isResyncing = false

    fun buildStreamUrl(lastSeq: String? = _uiState.value.lastSeq): String {
        val wsBase = apiBaseUrl
            .trimEnd('/')
            .replaceFirst("^https://".toRegex(), "wss://")
            .replaceFirst("^http://".toRegex(), "ws://")
        val base = "$wsBase/ws/tenants/$tenantId/stream"
        return if (!lastSeq.isNullOrBlank()) {
            val encoded = URLEncoder.encode(lastSeq, StandardCharsets.UTF_8.toString())
            "$base?last_seq=$encoded"
        } else {
            base
        }
    }

    fun start(initialLastSeq: String? = null) {
        if (!initialLastSeq.isNullOrBlank() && _uiState.value.lastSeq == null) {
            _uiState.update { it.copy(lastSeq = initialLastSeq) }
        }
        openSocket(isReconnect = false)
    }

    fun reconnect() {
        activeConnection?.close()
        activeConnection = null
        openSocket(isReconnect = true)
    }

    fun stop() {
        activeConnection?.close()
        activeConnection = null
        _uiState.update { it.copy(connectionStatus = StreamConnectionStatus.Disconnected) }
    }

    private fun openSocket(isReconnect: Boolean) {
        val targetStatus = if (isReconnect) {
            StreamConnectionStatus.Reconnecting
        } else {
            StreamConnectionStatus.Connecting
        }
        _uiState.update { it.copy(connectionStatus = targetStatus, errorMessage = null) }

        val url = buildStreamUrl(_uiState.value.lastSeq)
        activeConnection = connector.connect(
            url = url,
            accessToken = accessTokenProvider(),
            onOpen = {
                _uiState.update { it.copy(connectionStatus = StreamConnectionStatus.Connected) }
            },
            onMessage = { raw ->
                scope.launch { handleIncomingMessage(raw) }
            },
            onFailure = { err ->
                _uiState.update {
                    it.copy(
                        connectionStatus = StreamConnectionStatus.Error,
                        errorMessage = err.message ?: "WebSocket connection failed"
                    )
                }
            }
        )
    }

    suspend fun handleIncomingMessage(rawJson: String) {
        val root = runCatching { json.parseToJsonElement(rawJson).jsonObject }.getOrNull() ?: return
        val type = root["type"]?.jsonPrimitive?.contentOrNull ?: return

        when (type) {
            "REPLAY_GAP" -> handleReplayGap()
            "event" -> handleEventFrame(root)
        }
    }

    private fun handleEventFrame(root: JsonObject) {
        val eventTenantId = root["tenant_id"]?.jsonPrimitive?.contentOrNull
        if (eventTenantId != tenantId) {
            // Foreign-tenant alert filtering: never display or advance cursor.
            return
        }

        val seq = root["seq"]?.jsonPrimitive?.contentOrNull ?: return
        val currentLastSeq = _uiState.value.lastSeq
        if (currentLastSeq == null || compareStreamIds(seq, currentLastSeq) > 0) {
            _uiState.update { it.copy(lastSeq = seq) }
        }

        if (!processedSeqs.add(seq)) {
            return
        }

        val eventType = root["event_type"]?.jsonPrimitive?.contentOrNull ?: "alert"
        val eventId = root["event_id"]?.jsonPrimitive?.contentOrNull ?: seq
        val projectId = root["project_id"]?.jsonPrimitive?.contentOrNull
        val occurredAt = root["occurred_at"]?.jsonPrimitive?.contentOrNull ?: ""
        val dataObj = root["data"] as? JsonObject

        val severity = dataObj?.get("severity")?.jsonPrimitive?.contentOrNull
            ?: if (eventType == "deployment.failed") "CRITICAL" else "HIGH"
        val riskType = dataObj?.get("risk_type")?.jsonPrimitive?.contentOrNull
        val title = when {
            eventType == "deployment.failed" -> "Deployment Failed"
            riskType == "STALE_PR" -> "Stale Pull Request"
            riskType == "INCIDENT_SPIKE" -> "Incident Spike"
            else -> eventType
        }
        val summary = dataObj?.get("summary")?.jsonPrimitive?.contentOrNull
            ?: dataObj?.get("environment")?.jsonPrimitive?.contentOrNull?.let { "Environment: $it" }
            ?: "Real-time alert ($seq)"

        val item = AlertItem(
            id = eventId,
            seq = seq,
            eventType = eventType,
            title = title,
            summary = summary,
            severity = severity.uppercase(),
            projectId = projectId,
            tenantId = eventTenantId,
            occurredAt = occurredAt
        )

        _uiState.update { state ->
            state.copy(
                connectionStatus = StreamConnectionStatus.Connected,
                alerts = listOf(item) + state.alerts
            )
        }
    }

    private suspend fun handleReplayGap() {
        if (isResyncing) return
        isResyncing = true
        _uiState.update { it.copy(connectionStatus = StreamConnectionStatus.Resyncing) }

        try {
            val snapshots = projectIds.map { projectId ->
                dashboardStateFetcher.fetchDashboardState(projectId)
            }
            val recoveredAlerts = snapshots.flatMap { snapshot ->
                snapshot.activeRisks.map { risk ->
                    AlertItem(
                        id = risk.id,
                        seq = snapshot.lastSeq,
                        eventType = "risk.detected",
                        title = risk.type.replace("_", " "),
                        summary = "${risk.subjectType}: ${risk.subjectId} (${risk.status})",
                        severity = risk.severity.uppercase(),
                        projectId = snapshot.projectId,
                        tenantId = tenantId,
                        occurredAt = risk.createdAt
                    )
                }
            }
            val earliestCursor = snapshots
                .map { it.lastSeq }
                .minWithOrNull(::compareStreamIds)

            processedSeqs.clear()
            _uiState.update { state ->
                state.copy(
                    alerts = recoveredAlerts,
                    lastSeq = earliestCursor ?: state.lastSeq,
                    connectionStatus = StreamConnectionStatus.Connected,
                    resyncCount = state.resyncCount + 1,
                    errorMessage = null
                )
            }

            if (earliestCursor != null) {
                val resumeJson = json.encodeToString(
                    StreamResumePayload.serializer(),
                    StreamResumePayload(lastSeq = earliestCursor)
                )
                activeConnection?.send(resumeJson)
            }
        } catch (exc: Exception) {
            _uiState.update {
                it.copy(
                    connectionStatus = StreamConnectionStatus.Error,
                    errorMessage = exc.message ?: "Failed to resync dashboard state"
                )
            }
        } finally {
            isResyncing = false
        }
    }

    companion object {
        fun compareStreamIds(a: String, b: String): Int {
            val partsA = a.split("-", limit = 2)
            val partsB = b.split("-", limit = 2)
            val msA = partsA.getOrNull(0)?.toLongOrNull() ?: 0L
            val msB = partsB.getOrNull(0)?.toLongOrNull() ?: 0L
            if (msA != msB) return msA.compareTo(msB)
            val seqA = partsA.getOrNull(1)?.toLongOrNull() ?: 0L
            val seqB = partsB.getOrNull(1)?.toLongOrNull() ?: 0L
            return seqA.compareTo(seqB)
        }
    }
}
