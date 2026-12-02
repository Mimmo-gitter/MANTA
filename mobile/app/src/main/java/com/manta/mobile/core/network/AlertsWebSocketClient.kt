package com.manta.mobile.core.network

import android.util.Log
import com.manta.mobile.BuildConfig
import com.manta.mobile.data.auth.JwtUtils
import com.manta.mobile.data.auth.PkceAuthManager
import com.manta.mobile.features.auth.AuthRepository
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

@Serializable
data class WebSocketIncomingFrame(
    val type: String,
    val seq: String? = null,
    @SerialName("event_id") val eventId: String? = null,
    @SerialName("event_type") val eventType: String? = null,
    @SerialName("schema_version") val schemaVersion: String? = null,
    @SerialName("tenant_id") val tenantId: String? = null,
    @SerialName("project_id") val projectId: String? = null,
    @SerialName("occurred_at") val occurredAt: String? = null,
    val data: JsonObject? = null,
    @SerialName("trace_id") val traceId: String? = null,
    val code: String? = null,
    val reason: String? = null,
    @SerialName("requested_last_seq") val requestedLastSeq: String? = null,
    @SerialName("earliest_available_seq") val earliestAvailableSeq: String? = null,
    @SerialName("latest_seq") val latestSeq: String? = null,
    @SerialName("buffer_size") val bufferSize: Int? = null,
    val action: String? = null,
    @SerialName("resync_endpoint") val resyncEndpoint: String? = null
)

sealed interface WebSocketConnectionState {
    data object Disconnected : WebSocketConnectionState
    data object Connecting : WebSocketConnectionState
    data object Connected : WebSocketConnectionState
    data object Reconnecting : WebSocketConnectionState
    data class AuthError(val reason: String) : WebSocketConnectionState
}

sealed interface WebSocketControlEvent {
    data class ReplayGap(val reason: String?, val action: String?) : WebSocketControlEvent
}

class AlertsWebSocketClient(
    val authRepository: AuthRepository,
    private val tokenProvider: suspend () -> String?,
    private val tenantIdProvider: suspend () -> String?,
    private val lastSeqProvider: suspend (String) -> String?,
    private val okHttpClientProvider: () -> OkHttpClient = {
        RetrofitClientFactory.createAuthenticatedOkHttpClient(authRepository)
    }
) {
    private val okHttpClient: OkHttpClient by lazy { okHttpClientProvider() }
    private val json = Json { ignoreUnknownKeys = true }
    private var webSocket: WebSocket? = null
    private val scope = CoroutineScope(Dispatchers.IO + Job())
    private var reconnectJob: Job? = null
    private var pingJob: Job? = null
    private var reconnectAttempt = 0
    private var isExplicitClose = false
    private var hasRetriedRefresh = false

    private val _incomingFrames = MutableSharedFlow<WebSocketIncomingFrame>()
    val incomingFrames: SharedFlow<WebSocketIncomingFrame> =
        _incomingFrames.asSharedFlow()

    private val _connectionState = MutableSharedFlow<WebSocketConnectionState>()
    val connectionState: SharedFlow<WebSocketConnectionState> =
        _connectionState.asSharedFlow()

    private val _controlEvents = MutableSharedFlow<WebSocketControlEvent>(
        extraBufferCapacity = 1,
        onBufferOverflow = kotlinx.coroutines.channels.BufferOverflow.DROP_OLDEST
    )
    val controlEvents: SharedFlow<WebSocketControlEvent> =
        _controlEvents.asSharedFlow()

    fun connect() {
        isExplicitClose = false
        reconnectAttempt = 0
        hasRetriedRefresh = false
        initiateConnection()
    }

    fun reconnectWithLastSeq(overrideLastSeq: String) {
        disconnect()
        isExplicitClose = false
        reconnectAttempt = 0
        hasRetriedRefresh = false
        initiateConnection(overrideLastSeq)
    }

    private fun initiateConnection(overrideLastSeq: String? = null) {
        scope.launch {
            _connectionState.emit(WebSocketConnectionState.Connecting)
            val token = tokenProvider()
            var tenantId = tenantIdProvider()

            if (token.isNullOrBlank()) {
                Log.w(TAG, "Missing token. Aborting.")
                _connectionState.emit(
                    WebSocketConnectionState.AuthError("Missing token")
                )
                return@launch
            }

            if (tenantId.isNullOrBlank()) {
                tenantId = JwtUtils.parseClaims(token)?.tenantId
            }

            if (tenantId.isNullOrBlank()) {
                Log.w(TAG, "Missing tenantId. Aborting.")
                _connectionState.emit(
                    WebSocketConnectionState.AuthError("Missing tenant ID")
                )
                return@launch
            }

            val lastSeq = overrideLastSeq ?: lastSeqProvider(tenantId)
            val wsBaseUrl = BuildConfig.API_URL
                .replace("http://", "ws://")
                .replace("https://", "wss://")
                .removeSuffix("/")

            val queryParams = mutableListOf<String>()
            queryParams.add("token=$token")
            queryParams.add("access_token=$token")
            if (!lastSeq.isNullOrBlank()) {
                queryParams.add("last_seq=$lastSeq")
            }

            val fullWsUrl =
                "$wsBaseUrl/ws/tenants/$tenantId/stream?" + queryParams.joinToString("&")
            val originUrl = BuildConfig.API_URL.removeSuffix("/")

            val request = Request.Builder()
                .url(fullWsUrl)
                .header("Authorization", "Bearer $token")
                .header("Origin", originUrl)
                .build()

            Log.d(TAG, "Connecting to WebSocket: ${request.url}")
            webSocket = okHttpClient.newWebSocket(request, createListener())
        }
    }

    private suspend fun attemptTokenRefresh(): Boolean {
        if (hasRetriedRefresh) return false
        hasRetriedRefresh = true

        val refreshToken = authRepository.getRefreshToken() ?: return false
        Log.d(TAG, "Attempting token refresh after WebSocket auth failure...")
        val refreshed = PkceAuthManager.refreshTokens(refreshToken)
        return if (refreshed != null) {
            Log.d(TAG, "Token refresh succeeded. Updating session...")
            authRepository.saveTokens(
                accessToken = refreshed.accessToken,
                refreshToken = refreshed.refreshToken,
                idToken = refreshed.idToken
            )
            true
        } else {
            Log.e(TAG, "Token refresh failed. Purging session.")
            authRepository.purgeLocalSession("WebSocket authentication rejected")
            false
        }
    }

    private fun createListener(): WebSocketListener {
        object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                Log.d(TAG, "WebSocket connected successfully.")
                reconnectAttempt = 0
                hasRetriedRefresh = false
                startPingLoop()
                scope.launch {
                    _connectionState.emit(WebSocketConnectionState.Connected)
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                Log.d(TAG, "Received WebSocket message: $text")
                try {
                    val frame = json.decodeFromString<WebSocketIncomingFrame>(text)
                    if (frame.type == "REPLAY_GAP") {
                        scope.launch {
                            _controlEvents.emit(
                                WebSocketControlEvent.ReplayGap(frame.reason, frame.action)
                            )
                        }
                    }
                    scope.launch { _incomingFrames.emit(frame) }
                } catch (e: Exception) {
                    Log.e(TAG, "Failed to parse frame: ${e.message}", e)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                Log.d(TAG, "WebSocket closed: code=$code, reason=$reason")
                stopPingLoop()
                scope.launch {
                    _connectionState.emit(WebSocketConnectionState.Disconnected)
                }
                if (code == 1008 || code == 401 || code == 403) {
                    scope.launch {
                        if (attemptTokenRefresh()) {
                            Log.d(TAG, "Retrying WebSocket connection after token refresh...")
                            initiateConnection()
                            return@launch
                        }
                        _connectionState.emit(
                            WebSocketConnectionState.AuthError("Rejected ($code): $reason")
                        )
                    }
                    isExplicitClose = true
                } else if (!isExplicitClose && code != 1000) {
                    scheduleReconnect()
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.e(TAG, "WebSocket failure: ${t.message}", t)
                stopPingLoop()
                val responseCode = response?.code ?: 0
                if (responseCode == 401 || responseCode == 403) {
                    scope.launch {
                        if (attemptTokenRefresh()) {
                            Log.d(TAG, "Retrying WebSocket connection after token refresh...")
                            initiateConnection()
                            return@launch
                        }
                        _connectionState.emit(
                            WebSocketConnectionState.AuthError("Unauthorized ($responseCode)")
                        )
                    }
                    isExplicitClose = true
                    return
                }

                if (!isExplicitClose) {
                    scheduleReconnect()
                }
            }
        }.also { return it }
    }

    private fun startPingLoop() {
        pingJob?.cancel()
        pingJob = scope.launch {
            while (isActive) {
                delay(30000L.milliseconds)
                sendPing()
            }
        }
    }

    private fun stopPingLoop() {
        pingJob?.cancel()
        pingJob = null
    }

    private fun scheduleReconnect() {
        if (isExplicitClose) return
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            _connectionState.emit(WebSocketConnectionState.Reconnecting)
            reconnectAttempt++
            val multiplier = 1 shl (reconnectAttempt - 1).coerceAtMost(5)
            val delayMs = (2000L * multiplier).coerceAtMost(30000L)
            Log.d(TAG, "Reconnecting attempt #$reconnectAttempt in ${delayMs}ms")
            delay(delayMs.milliseconds)
            if (!isExplicitClose) {
                initiateConnection()
            }
        }
    }

    fun sendPing() {
        webSocket?.send("{\"type\":\"ping\"}")
    }

    fun disconnect() {
        isExplicitClose = true
        stopPingLoop()
        reconnectJob?.cancel()
        webSocket?.close(1000, "Client disconnect")
        webSocket = null
        scope.launch {
            _connectionState.emit(WebSocketConnectionState.Disconnected)
        }
    }

    companion object {
        private const val TAG = "AlertsWebSocketClient"
    }
}
