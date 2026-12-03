package com.manta.mobile.features.alerts

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.manta.mobile.core.theme.ui.AppBackground
import com.manta.mobile.core.theme.ui.MutedText
import com.manta.mobile.core.theme.ui.TextLight

@Composable
fun AlertsScreen(feedState: AlertFeedUiState = AlertFeedUiState()) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(AppBackground)
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(16.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = "Alerts Screen",
                    style = MaterialTheme.typography.headlineMedium,
                    color = TextLight
                )
                Text(
                    text = feedState.connectionStatus.label,
                    style = MaterialTheme.typography.labelMedium,
                    color = if (feedState.connectionStatus == StreamConnectionStatus.Connected) {
                        Color(0xFF00E599)
                    } else {
                        MutedText
                    }
                )
            }

            if (!feedState.lastSeq.isNullOrBlank()) {
                Spacer(modifier = Modifier.height(4.dp))
                Text(
                    text = "Cursor: ${feedState.lastSeq}",
                    style = MaterialTheme.typography.bodySmall,
                    color = MutedText
                )
            }

            val message by MessageRepository.latestMessage.collectAsState()
            Spacer(modifier = Modifier.height(12.dp))
            Text(
                text = "Latest FCM Message: $message",
                style = MaterialTheme.typography.bodyMedium,
                color = MutedText
            )

            Spacer(modifier = Modifier.height(16.dp))

            if (feedState.alerts.isEmpty()) {
                Text(
                    text = "No active alerts",
                    style = MaterialTheme.typography.bodyLarge,
                    color = MutedText
                )
            } else {
                LazyColumn(
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.fillMaxSize()
                ) {
                    items(feedState.alerts, key = { "${it.seq}-${it.id}" }) { alert ->
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .border(
                                    width = 1.dp,
                                    color = Color(0xFF252D3D),
                                    shape = RoundedCornerShape(8.dp)
                                )
                                .background(Color(0xFF191E2A), RoundedCornerShape(8.dp))
                                .padding(12.dp)
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text(
                                    text = alert.title,
                                    style = MaterialTheme.typography.titleSmall,
                                    color = TextLight
                                )
                                Text(
                                    text = alert.severity,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (alert.severity == "CRITICAL") {
                                        Color(0xFFF87171)
                                    } else {
                                        Color(0xFFF59E0B)
                                    }
                                )
                            }
                            Spacer(modifier = Modifier.height(4.dp))
                            Text(
                                text = alert.summary,
                                style = MaterialTheme.typography.bodySmall,
                                color = MutedText
                            )
                        }
                    }
                }
            }
        }
    }
}
