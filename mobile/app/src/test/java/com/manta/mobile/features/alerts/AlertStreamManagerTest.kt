package com.manta.mobile.features.alerts

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakeWebSocketConnector : AlertWebSocketConnector {
    val connectedUrls = mutableListOf<String>()
    val sentMessages = mutableListOf<String>()
    private var messageHandler: ((String) -> Unit)? = null
    private var openHandler: (() -> Unit)? = null

    override fun connect(
        url: String,
        accessToken: String,
        onOpen: () -> Unit,
        onMessage: (String) -> Unit,
        onFailure: (Throwable) -> Unit
    ): AlertWebSocketConnection {
        connectedUrls.add(url)
        openHandler = onOpen
        messageHandler = onMessage
        onOpen()
        return object : AlertWebSocketConnection {
            override fun send(text: String): Boolean {
                sentMessages.add(text)
                return true
            }

            override fun close() = Unit
        }
    }

    fun emit(rawJson: String) {
        messageHandler?.invoke(rawJson)
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class AlertStreamManagerTest {
    private val tenantA = "11111111-1111-1111-1111-111111111111"
    private val tenantB = "22222222-2222-2222-2222-222222222222"
    private val projectId = "33333333-3333-3333-3333-333333333333"

    private fun eventJson(
        seq: String,
        eventId: String,
        tenantId: String = tenantA,
        eventType: String = "deployment.failed",
        summary: String = "Deployment failure $seq"
    ): String = """
        {
          "type": "event",
          "seq": "$seq",
          "event_id": "$eventId",
          "event_type": "$eventType",
          "tenant_id": "$tenantId",
          "project_id": "$projectId",
          "occurred_at": "2026-12-03T12:00:00Z",
          "data": {
            "severity": "CRITICAL",
            "summary": "$summary"
          }
        }
    """.trimIndent()

    @Test
    fun liveWsEvents_appendInOrder_andAdvanceLastSeq() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = TestScope(dispatcher)
        val connector = FakeWebSocketConnector()
        val manager = AlertStreamManager(
            tenantId = tenantA,
            projectIds = listOf(projectId),
            accessTokenProvider = { "token-a" },
            apiBaseUrl = "https://api.manta.local/api/v1",
            connector = connector,
            dashboardStateFetcher = { DashboardStateSnapshot(projectId, "0-0") },
            scope = scope
        )

        manager.start()
        assertEquals(
            "wss://api.manta.local/api/v1/ws/tenants/$tenantA/stream",
            connector.connectedUrls.single()
        )
        assertEquals(StreamConnectionStatus.Connected, manager.uiState.value.connectionStatus)

        connector.emit(eventJson(seq = "1764700001000-0", eventId = "evt-1"))
        connector.emit(eventJson(seq = "1764700002000-0", eventId = "evt-2"))
        scope.advanceUntilIdle()

        val state = manager.uiState.value
        assertEquals("1764700002000-0", state.lastSeq)
        assertEquals(listOf("evt-2", "evt-1"), state.alerts.map { it.id })
    }

    @Test
    fun reconnect_passesLastSeqQueryParam_replaysMissedEventsInOrder_andDeduplicates() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = TestScope(dispatcher)
        val connector = FakeWebSocketConnector()
        val manager = AlertStreamManager(
            tenantId = tenantA,
            projectIds = listOf(projectId),
            accessTokenProvider = { "token-a" },
            apiBaseUrl = "http://localhost:8000/api/v1/",
            connector = connector,
            dashboardStateFetcher = { DashboardStateSnapshot(projectId, "0-0") },
            scope = scope
        )

        manager.start()
        val s1 = "1764700001000-0"
        val s2 = "1764700002000-0"
        val s3 = "1764700003000-0"

        connector.emit(eventJson(seq = s1, eventId = "evt-1"))
        scope.advanceUntilIdle()

        // Simulate disconnect + reconnect
        manager.reconnect()
        assertEquals(
            "ws://localhost:8000/api/v1/ws/tenants/$tenantA/stream?last_seq=$s1",
            connector.connectedUrls[1]
        )

        // Replay duplicate S1 plus missed S2, S3
        connector.emit(eventJson(seq = s1, eventId = "evt-1"))
        connector.emit(eventJson(seq = s2, eventId = "evt-2"))
        connector.emit(eventJson(seq = s3, eventId = "evt-3"))
        scope.advanceUntilIdle()

        val state = manager.uiState.value
        assertEquals(s3, state.lastSeq)
        assertEquals(listOf("evt-3", "evt-2", "evt-1"), state.alerts.map { it.id })
    }

    @Test
    fun replayGap_fetchesDashboardState_replacesStaleAlerts_andSendsResumeCursor() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = TestScope(dispatcher)
        val connector = FakeWebSocketConnector()
        val fetchedProjects = mutableListOf<String>()
        val snapshotSeq = "1764700005000-0"

        val manager = AlertStreamManager(
            tenantId = tenantA,
            projectIds = listOf(projectId),
            accessTokenProvider = { "token-a" },
            apiBaseUrl = "https://api.manta.local/api/v1",
            connector = connector,
            dashboardStateFetcher = { pid ->
                fetchedProjects.add(pid)
                DashboardStateSnapshot(
                    projectId = pid,
                    lastSeq = snapshotSeq,
                    activeRisks = listOf(
                        DashboardRiskDto(
                            id = "risk-authoritative-1",
                            type = "INCIDENT_SPIKE",
                            severity = "CRITICAL",
                            status = "OPEN",
                            subjectType = "deployment",
                            subjectId = "dep-99",
                            createdAt = "2026-12-03T12:05:00Z"
                        )
                    )
                )
            },
            scope = scope
        )

        manager.start()
        connector.emit(
            eventJson(
                seq = "1764700000100-0",
                eventId = "stale-evt-1",
                summary = "Old Stale Alert"
            )
        )
        scope.advanceUntilIdle()
        assertEquals(listOf("stale-evt-1"), manager.uiState.value.alerts.map { it.id })

        // Backend reports REPLAY_GAP -> client fetches /dashboard-state and replaces stale state
        connector.emit(
            """{"type":"REPLAY_GAP","code":"REPLAY_GAP","action":"RESYNC_DASHBOARD_STATE"}"""
        )
        scope.advanceUntilIdle()

        val state = manager.uiState.value
        assertEquals(listOf(projectId), fetchedProjects)
        assertEquals(1, state.resyncCount)
        assertEquals(snapshotSeq, state.lastSeq)
        assertEquals(listOf("risk-authoritative-1"), state.alerts.map { it.id })
        assertFalse(state.alerts.any { it.id == "stale-evt-1" })

        val resumeFrame = Json.parseToJsonElement(connector.sentMessages.single()).jsonObject
        assertEquals("resume", resumeFrame["type"]?.jsonPrimitive?.content)
        assertEquals(snapshotSeq, resumeFrame["last_seq"]?.jsonPrimitive?.content)
    }

    @Test
    fun foreignTenantAlert_isFilteredOut_andDoesNotAdvanceLastSeq() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = TestScope(dispatcher)
        val connector = FakeWebSocketConnector()
        val manager = AlertStreamManager(
            tenantId = tenantA,
            projectIds = listOf(projectId),
            accessTokenProvider = { "token-a" },
            apiBaseUrl = "https://api.manta.local/api/v1",
            connector = connector,
            dashboardStateFetcher = { DashboardStateSnapshot(projectId, "0-0") },
            scope = scope
        )

        manager.start(initialLastSeq = "1764700001000-0")
        connector.emit(
            eventJson(
                seq = "1764700009999-0",
                eventId = "foreign-evt",
                tenantId = tenantB,
                summary = "Foreign tenant secret"
            )
        )
        scope.advanceUntilIdle()

        val state = manager.uiState.value
        assertTrue(state.alerts.isEmpty())
        assertEquals("1764700001000-0", state.lastSeq)
    }
}
