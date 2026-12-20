package com.manta.mobile.ui.cards

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.manta.mobile.core.network.DoraMetricsResponseDto
import com.manta.mobile.core.theme.ui.BorderDivider
import com.manta.mobile.core.theme.ui.CyanText
import com.manta.mobile.core.theme.ui.Danger
import com.manta.mobile.core.theme.ui.DarkSurface
import com.manta.mobile.core.theme.ui.GrayText
import com.manta.mobile.core.theme.ui.Primary
import com.manta.mobile.core.theme.ui.SecondaryContainer
import com.manta.mobile.core.theme.ui.TextLight
import com.patrykandpatrick.vico.compose.cartesian.CartesianChartHost
import com.patrykandpatrick.vico.compose.cartesian.data.CartesianChartModelProducer
import com.patrykandpatrick.vico.compose.cartesian.data.lineModel
import com.patrykandpatrick.vico.compose.cartesian.layer.rememberLineCartesianLayer
import com.patrykandpatrick.vico.compose.cartesian.rememberCartesianChart
import kotlin.math.abs

@Composable
fun DoraMetricsGrid(modifier: Modifier = Modifier, dora: DoraMetricsResponseDto) {
    val agg = dora.aggregates
    val freqValues = dora.trend.mapNotNull { it.deploymentFrequencyPerDay }
    val leadValues = dora.trend.mapNotNull { it.leadTimeHours }

    val freqDelta = if (freqValues.size >= 2) {
        val latest = freqValues.last()
        val prev = freqValues[freqValues.size - 2]
        if (prev > 0.0) {
            val pct = ((latest - prev) / prev) * 100.0
            val prefix = if (pct >= 0) "↑" else "↓"
            "$prefix${"%.0f".format(abs(pct))}%"
        } else if (latest > 0.0) {
            "↑100%"
        } else {
            null
        }
    } else {
        null
    }

    val leadDelta = if (leadValues.size >= 2) {
        val diff = leadValues.last() - leadValues[leadValues.size - 2]
        if (diff >= 0) "+%.1fh".format(diff) else "%.1fh".format(diff)
    } else {
        null
    }

    val lineProducer = remember { CartesianChartModelProducer() }

    LaunchedEffect(leadValues) {
        if (leadValues.isNotEmpty()) {
            lineProducer.runTransaction {
                lineModel { series(leadValues) }
            }
        }
    }

    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(IntrinsicSize.Min),
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            val freqNum = agg.deploymentFrequencyPerDay
            val hasFreq = freqNum != null
            val freqVal = if (hasFreq) "%.1f".format(freqNum) else "No data"
            val freqUnit = if (hasFreq) "/ day" else ""
            val freqTier = if (hasFreq) {
                if (freqNum >= 1.0) {
                    "Elite Velocity"
                } else if (freqNum >= 0.5) {
                    "High Velocity"
                } else {
                    "Standard"
                }
            } else {
                null
            }

            DoraMetricCardItem(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight(),
                title = "Deployment Frequency",
                value = freqVal,
                unit = freqUnit,
                tier = freqTier,
                trendIndicator = if (hasFreq) freqDelta else null,
                description = if (hasFreq) {
                    "Rolling average of successful deployments."
                } else {
                    "No telemetry data available yet"
                },
                chartContent = {
                    if (hasFreq && freqValues.isNotEmpty()) {
                        DeployFrequencyBarChart(trendPoints = freqValues)
                    }
                }
            )

            val leadHours = agg.leadTimeHours
            val hasLead = leadHours != null
            val leadVal = if (hasLead) "%.1f".format(leadHours) else "No data"
            val leadUnit = if (hasLead) "hrs" else ""
            val leadTier = if (hasLead) {
                if (leadHours <= 24.0) "Optimal Pace" else "Moderate Pace"
            } else {
                null
            }

            DoraMetricCardItem(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight(),
                title = "Lead Time\n(Commit-to-Prod)",
                value = leadVal,
                unit = leadUnit,
                tier = leadTier,
                trendIndicator = if (hasLead) leadDelta else null,
                description = if (hasLead) {
                    "Median time from first commit to production."
                } else {
                    "No telemetry data available yet"
                },
                chartContent = {
                    if (hasLead && leadValues.isNotEmpty()) {
                        CartesianChartHost(
                            chart = rememberCartesianChart(rememberLineCartesianLayer()),
                            modelProducer = lineProducer,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp)
                        )
                    }
                }
            )
        }

        Spacer(modifier = Modifier.height(12.dp))

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(IntrinsicSize.Min),
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            val cfrPct = agg.changeFailureRatePct
            val hasCfr = cfrPct != null
            val cfrVal = if (hasCfr) "%.1f".format(cfrPct) else "No data"
            val cfrUnit = if (hasCfr) "%" else ""
            val cfrTier = if (hasCfr) {
                if (cfrPct <= 15.0) "Low Risk (<15%)" else "Moderate Risk"
            } else {
                null
            }

            DoraMetricCardItem(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight(),
                title = "Change Failure",
                value = cfrVal,
                unit = cfrUnit,
                tier = cfrTier,
                trendIndicator = null,
                description = if (hasCfr) {
                    "Percentage of production failures."
                } else {
                    "No telemetry data available yet"
                },
                chartContent = {
                    if (hasCfr) {
                        LinearProgressIndicator(
                            progress = { (cfrPct / 100.0).toFloat().coerceIn(0f, 1f) },
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(6.dp)
                                .clip(RoundedCornerShape(3.dp)),
                            color = Primary,
                            trackColor = BorderDivider
                        )
                    }
                }
            )

            val mttrH = agg.mttrHours
            val hasMttr = mttrH != null
            val mttrMin = if (hasMttr) (mttrH * 60.0).toInt() else 0
            val mttrVal = if (hasMttr) {
                if (mttrMin >= 60) "%.1f".format(mttrH) else "$mttrMin"
            } else {
                "No data"
            }
            val mttrUnit = if (hasMttr) {
                if (mttrMin >= 60) "hrs" else "min"
            } else {
                ""
            }
            val mttrTier = if (hasMttr) {
                if (mttrH <= 1.0) "Elite Target" else "Standard Target"
            } else {
                null
            }

            DoraMetricCardItem(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight(),
                title = "MTTR Recovery",
                value = mttrVal,
                unit = mttrUnit,
                tier = mttrTier,
                description = if (hasMttr) null else "No telemetry data available yet",
                footerContent = {
                    if (hasMttr) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(Primary)
                                )
                                Spacer(modifier = Modifier.width(6.dp))
                                Text(
                                    text = "99.98% Running",
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        color = TextLight,
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                )
                            }
                            Icon(
                                imageVector = Icons.Default.CheckCircle,
                                contentDescription = "Healthy",
                                tint = Primary,
                                modifier = Modifier.size(16.dp)
                            )
                        }
                    }
                }
            )
        }
    }
}

@Composable
fun DeployFrequencyBarChart(trendPoints: List<Double>) {
    val recent = trendPoints.takeLast(6).let { list ->
        if (list.size < 6) List(6 - list.size) { 0.0 } + list else list
    }
    val maxVal = recent.maxOrNull()?.coerceAtLeast(1.0) ?: 1.0

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(44.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.Bottom
    ) {
        recent.forEachIndexed { index, value ->
            val fraction = (value / maxVal).toFloat().coerceIn(0.2f, 1.0f)
            val isLatest = index == recent.size - 1
            val barColor = if (isLatest) {
                Color(0xFFC4B5FD) // Light glowing lavender
            } else {
                Color(0xFF7C3AED) // Solid rich purple
            }

            Box(
                modifier = Modifier
                    .width(14.dp)
                    .height((fraction * 40).dp)
                    .clip(RoundedCornerShape(topStart = 4.dp, topEnd = 4.dp))
                    .background(barColor)
            )
        }
    }
}

@Composable
fun DoraMetricCardItem(
    modifier: Modifier = Modifier,
    title: String,
    value: String,
    unit: String,
    tier: String?,
    trendIndicator: String? = null,
    description: String? = null,
    chartContent: @Composable (() -> Unit)? = null,
    footerContent: @Composable (() -> Unit)? = null
) {
    val tierColor = when (tier?.uppercase()) {
        "ELITE VELOCITY", "ELITE TARGET", "OPTIMAL PACE", "LOW RISK (<15%)" -> Primary
        "HIGH VELOCITY", "HIGH TARGET" -> CyanText
        "MEDIUM" -> SecondaryContainer
        "LOW" -> Danger
        else -> Primary
    }

    val isNoData = value == "No data"

    Card(
        modifier = modifier
            .border(1.dp, BorderDivider, RoundedCornerShape(12.dp)),
        colors = CardDefaults.cardColors(containerColor = DarkSurface),
        shape = RoundedCornerShape(12.dp)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight()
                .padding(12.dp),
            verticalArrangement = Arrangement.SpaceBetween
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.Top
                ) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.titleMedium.copy(
                            fontWeight = FontWeight.SemiBold,
                            color = TextLight,
                            fontSize = 12.sp
                        ),
                        maxLines = 2,
                        modifier = Modifier.weight(1f)
                    )

                    if (!trendIndicator.isNullOrBlank()) {
                        Spacer(modifier = Modifier.width(4.dp))
                        Text(
                            text = trendIndicator,
                            style = MaterialTheme.typography.labelSmall.copy(
                                fontWeight = FontWeight.Bold,
                                color = Primary,
                                fontSize = 11.sp
                            ),
                            maxLines = 1,
                            softWrap = false
                        )
                    }
                }

                Spacer(modifier = Modifier.height(6.dp))

                Row(
                    verticalAlignment = Alignment.Bottom,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Text(
                        text = value,
                        style = if (isNoData) {
                            MaterialTheme.typography.titleMedium.copy(
                                fontWeight = FontWeight.Bold,
                                color = GrayText,
                                fontSize = 15.sp
                            )
                        } else {
                            MaterialTheme.typography.headlineLarge.copy(
                                fontWeight = FontWeight.Bold,
                                color = TextLight,
                                fontSize = 24.sp
                            )
                        }
                    )
                    if (unit.isNotBlank()) {
                        Text(
                            text = unit,
                            style = MaterialTheme.typography.bodyMedium.copy(
                                color = GrayText,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium
                            ),
                            modifier = Modifier.padding(bottom = 3.dp)
                        )
                    }
                }

                if (!tier.isNullOrBlank()) {
                    Spacer(modifier = Modifier.height(6.dp))
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(4.dp))
                            .background(tierColor.copy(alpha = 0.15f))
                            .padding(horizontal = 6.dp, vertical = 2.dp)
                    ) {
                        Text(
                            text = tier,
                            style = MaterialTheme.typography.labelSmall.copy(
                                fontWeight = FontWeight.Bold,
                                color = tierColor,
                                fontSize = 10.sp
                            )
                        )
                    }
                }

                if (chartContent != null) {
                    Spacer(modifier = Modifier.height(8.dp))
                    chartContent()
                }
            }

            Column(modifier = Modifier.fillMaxWidth()) {
                if (footerContent != null) {
                    Spacer(modifier = Modifier.height(6.dp))
                    footerContent()
                } else if (!description.isNullOrBlank()) {
                    Spacer(modifier = Modifier.height(6.dp))
                    Text(
                        text = description,
                        style = MaterialTheme.typography.bodySmall.copy(
                            color = GrayText,
                            fontSize = 11.sp
                        ),
                        maxLines = 2
                    )
                }
            }
        }
    }
}
