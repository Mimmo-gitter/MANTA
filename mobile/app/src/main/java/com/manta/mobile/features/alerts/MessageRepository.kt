package com.manta.mobile.features.alerts

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

data class NotificationDeepLink(
    val projectId: String? = null,
    val alertType: String? = null,
    val dashboardUrl: String? = null,
    val eventType: String? = null
)

public object MessageRepository {
    private val _latestMessage = MutableStateFlow("Waiting for Firebase message...")
    val latestMessage: StateFlow<String> = _latestMessage

    private val _latestDeepLink = MutableStateFlow<NotificationDeepLink?>(null)
    val latestDeepLink: StateFlow<NotificationDeepLink?> = _latestDeepLink

    fun updateMessage(newMessageTitle: String, newMessageBody: String) {
        _latestMessage.value = "Title: $newMessageTitle, Body: $newMessageBody"
    }

    fun updateDeepLink(deepLink: NotificationDeepLink?) {
        _latestDeepLink.value = deepLink
    }
}
