package com.manta.mobile.core.network

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Test

class AlertsWebSocketClientTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun parseFrame_validJson_parsesCorrectly() {
        val jsonText = """
            {
                "type": "event",
                "seq": "101",
                "event_id": "evt_123",
                "event_type": "risk.detected",
                "tenant_id": "tenant_1"
            }
        """.trimIndent()

        val frame = json.decodeFromString<WebSocketIncomingFrame>(jsonText)

        assertEquals("event", frame.type)
        assertEquals("101", frame.seq)
        assertEquals("evt_123", frame.eventId)
        assertEquals("risk.detected", frame.eventType)
        assertEquals("tenant_1", frame.tenantId)
    }

    @Test
    fun parseFrame_nestedRawPayload_parsesCorrectly() {
        val jsonText = """
            {
                "type":"event",
                "seq":"1796162376297-0",
                "event_id":"test-alert-001",
                "event_type":"risk.detected",
                "schema_version":"1.0",
                "tenant_id":"11111111-1111-1111-1111-111111111111",
                "project_id":null,
                "occurred_at":"2026-12-01T21:00:00Z",
                "data":{
                    "raw":"{\"project_id\":\"11111111-1111-4111-8111-111111111101\",\"data\":{\"risk_type\":\"STALE_PR\",\"severity\":\"HIGH\",\"title\":\"PR Auth JWT refresh token\"}}"
                },
                "trace_id":"7b7b10b77f2b1db1f233cc9ae75b1dd1"
            }
        """.trimIndent()

        val frame = json.decodeFromString<WebSocketIncomingFrame>(jsonText)

        assertEquals("event", frame.type)
        assertEquals("test-alert-001", frame.eventId)
        assertEquals("1796162376297-0", frame.seq)
        assertEquals("risk.detected", frame.eventType)
    }

    @Test
    fun connectionState_authError_holdsReason() {
        val state = WebSocketConnectionState.AuthError("403 Forbidden")
        assertEquals("403 Forbidden", state.reason)
    }
}
