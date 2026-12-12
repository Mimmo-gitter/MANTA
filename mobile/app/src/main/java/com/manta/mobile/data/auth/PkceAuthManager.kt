package com.manta.mobile.data.auth

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import androidx.core.net.toUri
import com.manta.mobile.BuildConfig
import com.manta.mobile.core.auth.PkceUtils
import com.manta.mobile.core.network.RetrofitClientFactory
import com.manta.mobile.features.auth.AuthRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.FormBody
import okhttp3.Request

sealed interface PkceFlowState {
    data object Idle : PkceFlowState
    data object Authorizing : PkceFlowState
    data object ExchangingCode : PkceFlowState
    data object Success : PkceFlowState
    data class Error(val message: String) : PkceFlowState
}

data class RefreshedTokens(val accessToken: String, val refreshToken: String?, val idToken: String?)

data class TokenEndpointResult(
    val tokens: RefreshedTokens? = null,
    val errorDescription: String? = null
)

object PkceAuthManager {

    private const val TAG = "PkceAuthManager"
    private const val CLIENT_ID = "manta-mobile"
    private const val REDIRECT_URI = "manta://auth/callback"
    private const val SCOPE = "openid profile email offline_access"

    private val json = Json { ignoreUnknownKeys = true }
    private val httpClient by lazy { RetrofitClientFactory.createOkHttpClient() }
    private var currentCodeVerifier: String? = null

    private val _flowState = MutableStateFlow<PkceFlowState>(PkceFlowState.Idle)
    val flowState: StateFlow<PkceFlowState> = _flowState.asStateFlow()

    fun launchOidcFlow(context: Context) {
        val verifier = PkceUtils.generateCodeVerifier()
        currentCodeVerifier = verifier

        val challenge = PkceUtils.generateCodeChallenge(verifier)
        val authUrl = "${BuildConfig.KEYCLOAK_URL}/realms/manta/protocol/openid-connect/auth"
            .toUri()
            .buildUpon()
            .appendQueryParameter("response_type", "code")
            .appendQueryParameter("client_id", CLIENT_ID)
            .appendQueryParameter("redirect_uri", REDIRECT_URI)
            .appendQueryParameter("code_challenge", challenge)
            .appendQueryParameter("code_challenge_method", "S256")
            .appendQueryParameter("scope", SCOPE)
            .build()

        _flowState.value = PkceFlowState.Authorizing

        val intent = Intent(Intent.ACTION_VIEW, authUrl).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    suspend fun handleAuthorizationResponse(uri: Uri, authRepository: AuthRepository): Boolean =
        withContext(Dispatchers.IO) {
            val error = uri.getQueryParameter("error")
            if (error != null) {
                val description = uri.getQueryParameter("error_description") ?: error
                _flowState.value = PkceFlowState.Error("Authorization failed: $description")
                return@withContext false
            }

            val code = uri.getQueryParameter("code")
            if (code == null) {
                _flowState.value = PkceFlowState.Error("No authorization code received in callback")
                return@withContext false
            }

            val verifier = currentCodeVerifier
            if (verifier == null) {
                _flowState.value = PkceFlowState.Error("Session error: Code verifier missing")
                return@withContext false
            }

            _flowState.value = PkceFlowState.ExchangingCode

            try {
                val formBody = FormBody.Builder()
                    .add("grant_type", "authorization_code")
                    .add("client_id", CLIENT_ID)
                    .add("code", code)
                    .add("redirect_uri", REDIRECT_URI)
                    .add("code_verifier", verifier)
                    .build()

                val result = executeTokenEndpointRequest(formBody)
                val tokens = result.tokens
                if (tokens == null) {
                    _flowState.value = PkceFlowState.Error(
                        result.errorDescription ?: "Token exchange failed."
                    )
                    return@withContext false
                }

                authRepository.saveTokens(
                    accessToken = tokens.accessToken,
                    refreshToken = tokens.refreshToken,
                    idToken = tokens.idToken
                )

                currentCodeVerifier = null
                _flowState.value = PkceFlowState.Success
                return@withContext true
            } catch (e: Exception) {
                Log.e(TAG, "Exception during token exchange: ${e.message}", e)
                _flowState.value =
                    PkceFlowState.Error("Network error: ${e.localizedMessage ?: "Unknown error"}")
                return@withContext false
            }
        }

    suspend fun loginWithCredentials(
        username: String,
        password: String,
        authRepository: AuthRepository
    ): Boolean = withContext(Dispatchers.IO) {
        if (username.isBlank() || password.isBlank()) {
            _flowState.value = PkceFlowState.Error("Email and password are required.")
            return@withContext false
        }

        _flowState.value = PkceFlowState.ExchangingCode

        try {
            val normalizedUsername = username.trim().lowercase()
            val formBody = FormBody.Builder()
                .add("grant_type", "password")
                .add("client_id", CLIENT_ID)
                .add("username", normalizedUsername)
                .add("password", password)
                .add("scope", SCOPE)
                .build()

            val result = executeTokenEndpointRequest(formBody)
            val tokens = result.tokens
            if (tokens == null) {
                _flowState.value = PkceFlowState.Error(
                    result.errorDescription ?: "Invalid credentials or authentication failed."
                )
                return@withContext false
            }

            authRepository.saveTokens(
                accessToken = tokens.accessToken,
                refreshToken = tokens.refreshToken,
                idToken = tokens.idToken
            )

            _flowState.value = PkceFlowState.Success
            return@withContext true
        } catch (e: Exception) {
            Log.e(TAG, "Exception during credential sign-in: ${e.message}", e)
            _flowState.value =
                PkceFlowState.Error("Network error: ${e.localizedMessage ?: "Unknown error"}")
            return@withContext false
        }
    }

    fun refreshTokens(refreshToken: String): RefreshedTokens? {
        val formBody = FormBody.Builder()
            .add("grant_type", "refresh_token")
            .add("client_id", CLIENT_ID)
            .add("refresh_token", refreshToken)
            .build()

        return executeTokenEndpointRequest(formBody).tokens
    }

    private fun executeTokenEndpointRequest(formBody: FormBody): TokenEndpointResult {
        val tokenUrl = "${BuildConfig.KEYCLOAK_URL}/realms/manta/protocol/openid-connect/token"
        val request = Request.Builder()
            .url(tokenUrl)
            .post(formBody)
            .build()

        return try {
            httpClient.newCall(request).execute().use { response ->
                val responseBody = response.body?.string()
                if (!response.isSuccessful || responseBody.isNullOrBlank()) {
                    Log.e(
                        TAG,
                        "Token endpoint error (${response.code}): $responseBody"
                    )
                    val errorDesc = runCatching {
                        val jsonObject = json.parseToJsonElement(responseBody ?: "").jsonObject
                        jsonObject["error_description"]?.jsonPrimitive?.content
                            ?: jsonObject["error"]?.jsonPrimitive?.content
                    }.getOrNull()
                    return TokenEndpointResult(
                        tokens = null,
                        errorDescription = errorDesc ?: "Authentication failed (${response.code})."
                    )
                }

                val jsonObject = json.parseToJsonElement(responseBody).jsonObject
                val newAccessToken = jsonObject["access_token"]?.jsonPrimitive?.content
                    ?: return TokenEndpointResult(
                        tokens = null,
                        errorDescription = "Missing access_token in response"
                    )
                val newRefreshToken = jsonObject["refresh_token"]?.jsonPrimitive?.content
                val newIdToken = jsonObject["id_token"]?.jsonPrimitive?.content

                TokenEndpointResult(
                    tokens = RefreshedTokens(newAccessToken, newRefreshToken, newIdToken)
                )
            }
        } catch (e: Exception) {
            Log.e(TAG, "Exception executing token request: ${e.message}", e)
            TokenEndpointResult(
                tokens = null,
                errorDescription = "Network error: ${e.localizedMessage ?: "Unknown error"}"
            )
        }
    }

    fun resetState() {
        _flowState.value = PkceFlowState.Idle
    }
}
