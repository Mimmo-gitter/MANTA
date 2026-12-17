package com.manta.mobile.ui.sheets

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.FlashOn
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SheetState
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.manta.mobile.core.theme.ui.AppBackground
import com.manta.mobile.core.theme.ui.BorderDivider
import com.manta.mobile.core.theme.ui.CyanText
import com.manta.mobile.core.theme.ui.Danger
import com.manta.mobile.core.theme.ui.DangerContainer
import com.manta.mobile.core.theme.ui.DarkSurface
import com.manta.mobile.core.theme.ui.GrayText
import com.manta.mobile.core.theme.ui.Primary
import com.manta.mobile.core.theme.ui.SecondaryLight
import com.manta.mobile.core.theme.ui.SecondaryTransparent
import com.manta.mobile.core.theme.ui.TextLight
import com.manta.mobile.ui.buttons.PrimaryButton

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AlertDetailSheet(
    onDismissRequest: () -> Unit,
    onNudgeClick: () -> Unit,
    onReassignClick: () -> Unit,
    modifier: Modifier = Modifier,
    sheetState: SheetState = rememberModalBottomSheetState(),
    idNumber: String = "#1402",
    title: String = "PR: Auth JWT refresh token",
    badgeText: String = "⚠ 54h stuck (Critical SLA breach)",
    serviceTag: String = "auth-service",
    sourcePlatform: String = "GitHub",
    authorHandle: String = "@alex_k",
    reviewerHandle: String = "@thijn_lead",
    pingPongCycles: Int = 6,
    descriptionBody: String =
        "Deadlock risk in token invalidation handler during Redis failover. " +
            "Security review hasn't progressed in 48 hours.",
    isPullRequest: Boolean = true,
    isActionable: Boolean = true
) {
    val cleanIdNumber = "#" + idNumber.removePrefix("#").substringBefore("-")
    val cleanTitle = if (title.contains("PR #") && title.contains("-")) {
        val beforeDash = title.substringBefore("-")
        val afterColon = title.substringAfter(":", "")
        if (afterColon.isNotBlank()) "$beforeDash:$afterColon" else beforeDash
    } else {
        title
    }

    ModalBottomSheet(
        onDismissRequest = onDismissRequest,
        sheetState = sheetState,
        containerColor = DarkSurface,
        scrimColor = Color.Black.copy(alpha = 0.6f)
    ) {
        Column(
            modifier = modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 12.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    imageVector = Icons.Default.Shield,
                    contentDescription = null,
                    tint = Primary,
                    modifier = Modifier.size(16.dp)
                )
                Spacer(modifier = Modifier.width(6.dp))
                Text(
                    text = cleanIdNumber,
                    style = MaterialTheme.typography.titleMedium,
                    color = TextLight,
                    fontWeight = FontWeight.Bold
                )
                Spacer(modifier = Modifier.weight(1f))
                IconButton(onClick = onDismissRequest) {
                    Icon(
                        imageVector = Icons.Default.Close,
                        contentDescription = "Close",
                        tint = GrayText
                    )
                }
            }

            Spacer(modifier = Modifier.height(8.dp))

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(AppBackground, shape = RoundedCornerShape(16.dp))
                    .padding(16.dp)
            ) {
                Column {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        Box(
                            modifier = Modifier
                                .background(
                                    DangerContainer,
                                    shape = RoundedCornerShape(6.dp)
                                )
                                .padding(horizontal = 8.dp, vertical = 4.dp)
                        ) {
                            Text(
                                text = badgeText,
                                style = MaterialTheme.typography.labelMedium,
                                color = Danger,
                                fontWeight = FontWeight.Bold,
                                fontSize = 11.sp
                            )
                        }

                        Box(
                            modifier = Modifier
                                .background(
                                    SecondaryTransparent,
                                    shape = RoundedCornerShape(6.dp)
                                )
                                .padding(horizontal = 8.dp, vertical = 4.dp)
                        ) {
                            Text(
                                text = serviceTag,
                                style = MaterialTheme.typography.labelMedium,
                                color = CyanText,
                                fontWeight = FontWeight.Bold,
                                fontSize = 11.sp
                            )
                        }
                    }

                    Spacer(modifier = Modifier.height(12.dp))

                    Text(
                        text = cleanTitle,
                        style = MaterialTheme.typography.titleLarge,
                        color = TextLight,
                        fontWeight = FontWeight.Bold
                    )

                    Spacer(modifier = Modifier.height(6.dp))

                    Text(
                        text = "🌐 $sourcePlatform",
                        style = MaterialTheme.typography.bodySmall,
                        color = GrayText
                    )

                    Spacer(modifier = Modifier.height(6.dp))

                    Text(
                        text = "Author: $authorHandle • $pingPongCycles ping-pong cycles",
                        style = MaterialTheme.typography.bodyMedium,
                        color = GrayText
                    )

                    Text(
                        text = "Reviewer: $reviewerHandle",
                        style = MaterialTheme.typography.bodyMedium,
                        color = SecondaryLight,
                        fontWeight = FontWeight.Medium
                    )

                    Spacer(modifier = Modifier.height(12.dp))

                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(DarkSurface, shape = RoundedCornerShape(12.dp))
                            .border(1.dp, BorderDivider, shape = RoundedCornerShape(12.dp))
                            .padding(14.dp)
                    ) {
                        Column {
                            Text(
                                text = descriptionBody,
                                style = MaterialTheme.typography.bodyMedium,
                                color = TextLight
                            )
                            if (pingPongCycles > 0) {
                                Spacer(modifier = Modifier.height(8.dp))
                                Text(
                                    text = "$pingPongCycles ping-pong cycles detected",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Danger,
                                    fontWeight = FontWeight.Bold
                                )
                            }
                        }
                    }
                }
            }

            if (isPullRequest) {
                val nudgeLabel = if (reviewerHandle.isBlank() || reviewerHandle == "@lead") {
                    "Nudge Reviewer"
                } else {
                    "Nudge ${reviewerHandle.substringBefore(" ")}"
                }

                Spacer(modifier = Modifier.height(20.dp))
                Text(
                    text = "POSSIBLE ACTIONS",
                    style = MaterialTheme.typography.labelMedium,
                    color = GrayText,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold
                )
                Spacer(modifier = Modifier.height(10.dp))
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(IntrinsicSize.Min),
                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    PrimaryButton(
                        text = nudgeLabel,
                        onClick = onNudgeClick,
                        enabled = isActionable,
                        icon = Icons.Default.FlashOn,
                        modifier = Modifier.weight(1f).fillMaxHeight()
                    )
                    OutlinedButton(
                        onClick = onReassignClick,
                        enabled = isActionable,
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, if (isActionable) SecondaryLight else GrayText),
                        colors = ButtonDefaults.outlinedButtonColors(
                            contentColor = if (isActionable) TextLight else GrayText,
                            disabledContentColor = GrayText
                        )
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.Center,
                            modifier = Modifier.padding(vertical = 4.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Default.Refresh,
                                contentDescription = null,
                                tint = if (isActionable) TextLight else GrayText,
                                modifier = Modifier.size(16.dp)
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                "Reassign",
                                color = if (isActionable) TextLight else GrayText,
                                fontWeight = FontWeight.Bold
                            )
                        }
                    }
                }
            }

            Spacer(modifier = Modifier.height(16.dp))
        }
    }
}
