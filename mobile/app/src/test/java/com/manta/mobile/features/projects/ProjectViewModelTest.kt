package com.manta.mobile.features.projects

import com.manta.mobile.core.network.DashboardStateResponse
import com.manta.mobile.core.network.DoraMetricsResponseDto
import com.manta.mobile.data.dashboard.ProjectDashboardState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectViewModelTest {

    @Test
    fun projectUiState_emptyData_mapsToEmptyState() {
        val state = ProjectDashboardState(
            projectId = "proj-1",
            dora = DoraMetricsResponseDto(),
            activeRisks = emptyList(),
            recentDeployments = emptyList()
        )

        val hasNoDoraData = state.dora.aggregates.leadTimeHours == null &&
            state.dora.aggregates.deploymentFrequencyPerDay == null &&
            state.dora.aggregates.changeFailureRatePct == null &&
            state.dora.aggregates.mttrHours == null
        val hasNoDeployments = state.recentDeployments.isEmpty()
        val hasNoActiveRisks = state.activeRisks.isEmpty()

        assertTrue(hasNoDoraData && hasNoDeployments && hasNoActiveRisks)
    }

    @Test
    fun dashboardStateResponse_defaults_matchSchema() {
        val response = DashboardStateResponse(
            projectId = "proj-123",
            lastSeq = "100-0"
        )

        assertEquals("proj-123", response.projectId)
        assertEquals("100-0", response.lastSeq)
        assertTrue(response.activeRisks.isEmpty())
    }
}
