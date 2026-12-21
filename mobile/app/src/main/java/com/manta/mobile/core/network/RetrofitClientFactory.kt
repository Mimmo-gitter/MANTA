package com.manta.mobile.core.network

import android.annotation.SuppressLint
import android.util.Log
import com.manta.mobile.BuildConfig
import com.manta.mobile.features.auth.AuthRepository
import java.net.InetAddress
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import okhttp3.Authenticator
import okhttp3.Dns
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory

object LocalhostFirstDns : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        val originalAddresses = Dns.SYSTEM.lookup(hostname)
        if (hostname.equals("localhost", ignoreCase = true)) {
            return originalAddresses.sortedBy { addr ->
                if (addr.hostAddress == "127.0.0.1") 0 else 1
            }
        }
        return originalAddresses
    }
}

class RawResponseLoggingInterceptor : Interceptor {
    override fun intercept(chain: Interceptor.Chain): okhttp3.Response {
        val request = chain.request()
        val response = chain.proceed(request)
        if (request.url.encodedPath.contains("dashboard-state")) {
            try {
                val responseBody = response.body
                val source = responseBody?.source()
                source?.request(Long.MAX_VALUE)
                val buffer = source?.buffer
                val bodyString = buffer?.clone()?.readString(Charsets.UTF_8) ?: ""

                val maxChunkSize = 3500
                Log.d("DashboardRawResponse", "=== RAW JSON RESPONSE START ===")
                bodyString.chunked(maxChunkSize).forEach { chunk ->
                    Log.d("DashboardRawResponse", chunk)
                }
                Log.d("DashboardRawResponse", "=== RAW JSON RESPONSE END ===")
            } catch (e: Exception) {
                Log.e("DashboardRawResponse", "Failed to log raw response: ${e.message}", e)
            }
        }
        return response
    }
}

object RetrofitClientFactory {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
        encodeDefaults = true
    }

    private fun configureSslSocketFactory(builder: OkHttpClient.Builder) {
        try {
            val trustAllCerts = arrayOf<TrustManager>(
                @SuppressLint("CustomX509TrustManager")
                object : X509TrustManager {
                    @SuppressLint("TrustAllX509TrustManager")
                    override fun checkClientTrusted(
                        chain: Array<out X509Certificate>?,
                        authType: String?
                    ) {}

                    @SuppressLint("TrustAllX509TrustManager")
                    override fun checkServerTrusted(
                        chain: Array<out X509Certificate>?,
                        authType: String?
                    ) {}

                    override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
                }
            )

            val sslContext = SSLContext.getInstance("SSL")
            sslContext.init(null, trustAllCerts, SecureRandom())
            val sslSocketFactory = sslContext.socketFactory

            builder.sslSocketFactory(sslSocketFactory, trustAllCerts[0] as X509TrustManager)
            builder.hostnameVerifier { _, _ -> true }
        } catch (e: Exception) {
            Log.e(
                "RetrofitClientFactory",
                "Failed to configure SSL socket factory: ${e.message}",
                e
            )
        }
    }

    fun createOkHttpClient(
        authInterceptor: Interceptor? = null,
        authenticator: Authenticator? = null
    ): OkHttpClient {
        val loggingInterceptor = HttpLoggingInterceptor().apply {
            level = if (BuildConfig.DEBUG) {
                HttpLoggingInterceptor.Level.BODY
            } else {
                HttpLoggingInterceptor.Level.NONE
            }
        }

        val builder = OkHttpClient.Builder()
            .dns(LocalhostFirstDns)
            .addInterceptor(loggingInterceptor)
            .addInterceptor(RawResponseLoggingInterceptor())
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)

        if (BuildConfig.DEBUG) {
            configureSslSocketFactory(builder)
        }

        if (authInterceptor != null) {
            builder.addInterceptor(authInterceptor)
        }
        if (authenticator != null) {
            builder.authenticator(authenticator)
        }

        return builder.build()
    }

    fun createAuthenticatedOkHttpClient(authRepository: AuthRepository): OkHttpClient {
        val authInterceptor = AuthHeaderInterceptor {
            runBlocking { authRepository.getAccessToken() }
        }
        val authenticator = TokenAuthenticator(
            tokenProvider = { runBlocking { authRepository.getAccessToken() } },
            refreshTokenProvider = { runBlocking { authRepository.getRefreshToken() } },
            onTokenRefreshed = { accessToken, refreshToken, idToken ->
                runBlocking { authRepository.saveTokens(accessToken, refreshToken, idToken) }
            },
            onRefreshFailed = { reason ->
                runBlocking { authRepository.purgeLocalSession(reason) }
            }
        )
        return createOkHttpClient(
            authInterceptor = authInterceptor,
            authenticator = authenticator
        )
    }

    fun createRetrofit(
        baseUrl: String = BuildConfig.API_URL,
        okHttpClient: OkHttpClient = createOkHttpClient()
    ): Retrofit {
        val normalizedBaseUrl = if (baseUrl.endsWith("/")) baseUrl else "$baseUrl/"
        val contentType = "application/json".toMediaType()
        return Retrofit.Builder()
            .baseUrl(normalizedBaseUrl)
            .client(okHttpClient)
            .addConverterFactory(json.asConverterFactory(contentType))
            .build()
    }

    inline fun <reified T> createService(
        baseUrl: String = BuildConfig.API_URL,
        okHttpClient: OkHttpClient = createOkHttpClient()
    ): T = createRetrofit(baseUrl, okHttpClient).create(T::class.java)

    inline fun <reified T> createAuthenticatedService(
        authRepository: AuthRepository,
        baseUrl: String = BuildConfig.API_URL
    ): T {
        val okHttpClient = createAuthenticatedOkHttpClient(authRepository)
        return createRetrofit(baseUrl, okHttpClient).create(T::class.java)
    }
}
