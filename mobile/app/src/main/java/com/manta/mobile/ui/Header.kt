package com.manta.mobile.ui

import android.util.Log
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.manta.mobile.core.network.RetrofitClientFactory
import com.manta.mobile.core.network.api.services.ProjectApiService
import com.manta.mobile.core.network.api.services.ProjectItemResponse
import com.manta.mobile.core.theme.ui.AppBackground
import com.manta.mobile.core.theme.ui.DarkSurface
import com.manta.mobile.core.theme.ui.GrayText
import com.manta.mobile.core.theme.ui.Primary
import com.manta.mobile.core.theme.ui.Secondary
import com.manta.mobile.core.theme.ui.SecondaryLight
import com.manta.mobile.core.theme.ui.TextLight
import com.manta.mobile.data.auth.AuthState
import com.manta.mobile.data.auth.UserSession
import com.manta.mobile.features.auth.AuthRepository

@Composable
fun AppHeader(
    modifier: Modifier = Modifier,
    authRepository: AuthRepository? = null,
    selectedProjectName: String = "Select Project",
    onProjectSelected: (ProjectItemResponse) -> Unit = {},
    projectRiskCounts: Map<String, Int> = emptyMap(),
    notificationCount: Int = 0,
    onNotificationClick: () -> Unit = {}
) {
    val authState by (
        authRepository?.authState?.collectAsState()
            ?: remember { mutableStateOf(AuthState.Unauthenticated) }
        )
    val currentSession = when (val state = authState) {
        is AuthState.Authenticated -> state.session
        is AuthState.LockedRequiresBiometric -> UserSession(
            userId = "",
            email = state.userEmail ?: "",
            name = state.userName ?: "",
            tenantId = "",
            roles = listOfNotNull(state.primaryRole),
            accessToken = ""
        )
        else -> UserSession.DEFAULT
    }

    var projects by remember { mutableStateOf<List<ProjectItemResponse>>(emptyList()) }
    var dropdownExpanded by remember { mutableStateOf(false) }

    LaunchedEffect(authRepository) {
        Log.d("AppHeader", "Fetching projects list...")
        if (authRepository != null) {
            try {
                val service =
                    RetrofitClientFactory.createAuthenticatedService<ProjectApiService>(
                        authRepository
                    )
                val response = service.getProjects()
                Log.d(
                    "AppHeader",
                    "Projects API Response Code: ${response.code()}, Body: ${response.body()}"
                )
                if (response.isSuccessful && !response.body().isNullOrEmpty()) {
                    val fetchedProjects = response.body()!!
                    projects = fetchedProjects
                    if (selectedProjectName == "Select Project" ||
                        selectedProjectName == "Select your project" ||
                        selectedProjectName == "Core Platform Squad"
                    ) {
                        onProjectSelected(fetchedProjects.first())
                    }
                } else if (!response.isSuccessful) {
                    val errorStr = response.errorBody()?.string()
                    Log.e("AppHeader", "Projects API HTTP ${response.code()} Error: $errorStr")
                }
            } catch (e: Exception) {
                Log.e("AppHeader", "Failed to fetch projects exception", e)
            }
        } else {
            Log.w("AppHeader", "authRepository is null in AppHeader")
        }
    }

    val initials = currentSession.displayName
        .split(" ")
        .mapNotNull { it.firstOrNull()?.uppercase() }
        .take(2)
        .joinToString("")
        .ifEmpty { "AM" }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(AppBackground)
            .statusBarsPadding()
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Logo(modifier = Modifier.size(32.dp))
        Spacer(modifier = Modifier.width(12.dp))

        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = "M.A.N.T.A.",
                style = MaterialTheme.typography.titleMedium,
                color = TextLight,
                fontWeight = FontWeight.Bold
            )
            Box {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.clickable { dropdownExpanded = !dropdownExpanded }
                ) {
                    Text(
                        text = selectedProjectName,
                        style = MaterialTheme.typography.bodySmall,
                        color = GrayText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Icon(
                        imageVector = Icons.Default.ArrowDropDown,
                        contentDescription = "Select Project",
                        tint = GrayText,
                        modifier = Modifier.size(18.dp)
                    )
                }

                DropdownMenu(
                    expanded = dropdownExpanded,
                    onDismissRequest = { dropdownExpanded = false },
                    modifier = Modifier
                        .background(DarkSurface)
                        .widthIn(min = 260.dp, max = 340.dp)
                ) {
                    if (projects.isEmpty()) {
                        DropdownMenuItem(
                            text = {
                                Text(
                                    text = "No projects loaded",
                                    color = GrayText,
                                    style = MaterialTheme.typography.bodySmall
                                )
                            },
                            onClick = { dropdownExpanded = false }
                        )
                    } else {
                        projects.forEach { proj ->
                            val isSelected = proj.name == selectedProjectName
                            DropdownMenuItem(
                                modifier = Modifier
                                    .padding(horizontal = 4.dp, vertical = 2.dp)
                                    .then(
                                        if (isSelected) {
                                            Modifier
                                                .border(1.dp, Secondary, RoundedCornerShape(8.dp))
                                                .background(
                                                    Secondary.copy(alpha = 0.12f),
                                                    RoundedCornerShape(8.dp)
                                                )
                                        } else {
                                            Modifier
                                        }
                                    ),
                                text = {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        modifier = Modifier.fillMaxWidth()
                                    ) {
                                        Text(
                                            text = proj.name,
                                            color = TextLight,
                                            fontWeight = if (isSelected) {
                                                FontWeight.Bold
                                            } else {
                                                FontWeight.SemiBold
                                            },
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f)
                                        )
                                        Spacer(modifier = Modifier.width(12.dp))
                                        val riskCount =
                                            projectRiskCounts[proj.id] ?: proj.alertCount
                                        Box(
                                            modifier = Modifier
                                                .background(
                                                    Secondary,
                                                    shape = RoundedCornerShape(10.dp)
                                                )
                                                .padding(horizontal = 8.dp, vertical = 2.dp),
                                            contentAlignment = Alignment.Center
                                        ) {
                                            val builder = StringBuilder()
                                            builder.append("$riskCount ")
                                            builder.append(if (riskCount == 1) "risk" else "risks")
                                            Text(
                                                text = builder.toString(),
                                                style = MaterialTheme.typography.labelMedium,
                                                color = TextLight,
                                                fontSize = 10.sp,
                                                maxLines = 1,
                                                softWrap = false
                                            )
                                        }
                                    }
                                },
                                onClick = {
                                    dropdownExpanded = false
                                    onProjectSelected(proj)
                                }
                            )
                        }
                    }
                }
            }
        }
        Box(contentAlignment = Alignment.TopEnd) {
            IconButton(onClick = onNotificationClick) {
                Icon(
                    imageVector = Icons.Default.Notifications,
                    contentDescription = "Notifications",
                    tint = TextLight,
                    modifier = Modifier.size(24.dp)
                )
            }
            if (notificationCount > 0) {
                Box(
                    modifier = Modifier
                        .defaultMinSize(minWidth = 18.dp, minHeight = 18.dp)
                        .clip(CircleShape)
                        .background(Secondary)
                        .padding(horizontal = 4.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = if (notificationCount > 99) "99+" else "$notificationCount",
                        style = MaterialTheme.typography.labelMedium,
                        color = TextLight,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        softWrap = false
                    )
                }
            }
        }
        Spacer(modifier = Modifier.width(8.dp))
        Box(modifier = Modifier.size(40.dp)) {
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(CircleShape)
                    .background(Color(0xFF2D2447)),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = initials,
                    style = MaterialTheme.typography.titleSmall,
                    color = SecondaryLight,
                    fontWeight = FontWeight.Bold
                )
            }
            Box(
                modifier = Modifier
                    .size(10.dp)
                    .clip(CircleShape)
                    .background(Primary)
                    .border(1.5.dp, AppBackground, CircleShape)
                    .align(Alignment.BottomEnd)
            )
        }
    }
}