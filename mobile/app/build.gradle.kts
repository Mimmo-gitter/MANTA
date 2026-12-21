import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.google.services)
    alias(libs.plugins.ktlint)
}

val robolectricAndroidAll: Configuration = configurations.create("robolectricAndroidAll")

android {
    namespace = "com.manta.mobile"
    compileSdk {
        version = release(37)
    }

    defaultConfig {
        applicationId = "com.manta.mobile"
        minSdk = 27
        targetSdk = 37
        versionCode = 4
        versionName = "1.0.2"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        create("release") {
            val localProps = Properties()
            val localFile = rootProject.file("local.properties")
            if (localFile.exists()) {
                localProps.load(localFile.inputStream())
            }

            val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
                ?: localProps.getProperty("RELEASE_STORE_FILE")

            if (!keystorePath.isNullOrBlank() && file(keystorePath).exists()) {
                storeFile = file(keystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                    ?: localProps.getProperty("RELEASE_STORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                    ?: localProps.getProperty("RELEASE_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
                    ?: localProps.getProperty("RELEASE_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            val releaseConfig = signingConfigs.getByName("release")
            signingConfig = if (releaseConfig.storeFile != null) {
                releaseConfig
            } else {
                signingConfigs.getByName("debug")
            }
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            optimization {
                enable = true
                packageScope = setOf("androidx.**", "kotlin.**", "kotlinx.**")
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures {
        buildConfig = true
        compose = true
    }
    flavorDimensions += listOf("environment")
    productFlavors {
        create("dev") {
            dimension = "environment"
            applicationIdSuffix = ".dev"
            versionNameSuffix = "-dev"
            buildConfigField("String", "API_URL", "\"http://localhost:8000/api/v1/\"")
            buildConfigField("String", "WS_URL", "\"ws://localhost:8000/api/v1/ws/\"")
            buildConfigField("String", "KEYCLOAK_URL", "\"http://localhost:8080\"")
        }
        create("stage") {
            dimension = "environment"
            applicationIdSuffix = ".stage"
            versionNameSuffix = "-stage"
            buildConfigField("String", "API_URL", "\"https://api.manta.mantasolutions.me/api/v1/\"")
            buildConfigField("String", "WS_URL", "\"wss://api.manta.mantasolutions.me/api/v1/ws/\"")
            buildConfigField("String", "KEYCLOAK_URL", "\"https://auth.manta.mantasolutions.me\"")
        }
        create("prod") {
            dimension = "environment"
            buildConfigField("String", "API_URL", "\"https://api.manta.mantasolutions.me/api/v1/\"")
            buildConfigField("String", "WS_URL", "\"wss://api.manta.mantasolutions.me/api/v1/ws/\"")
            buildConfigField("String", "KEYCLOAK_URL", "\"https://auth.manta.mantasolutions.me\"")
        }
    }
    testOptions {
        unitTests {
            isIncludeAndroidResources = true
            all { test ->
                test.systemProperty(
                    "robolectric.dependency.dir",
                    robolectricAndroidAll.singleFile.parentFile.absolutePath
                )
            }
        }
    }
}

tasks.withType<Test>().configureEach {
    if (System.getProperty("os.name").contains("Windows", ignoreCase = true)) {
        jvmArgs("-Djavax.net.ssl.trustStoreType=WINDOWS-ROOT")
    }
}

ktlint {
    ignoreFailures.set(false)
    reporters {
        reporter(org.jlleitschuh.gradle.ktlint.reporter.ReporterType.PLAIN)
        reporter(org.jlleitschuh.gradle.ktlint.reporter.ReporterType.CHECKSTYLE)
        reporter(org.jlleitschuh.gradle.ktlint.reporter.ReporterType.SARIF)
    }
}

dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(platform(libs.firebase.bom))

    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.extended)
    implementation(libs.androidx.compose.ui.text.google.fonts)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)

    // Networking (Retrofit + OkHttp + Serialization)
    implementation(libs.retrofit)
    implementation(libs.retrofit.converter.kotlinx.serialization)
    implementation(libs.okhttp)
    implementation(libs.okhttp.logging.interceptor)
    implementation(libs.kotlinx.serialization.json)
    // Encrypted DataStore + Tink
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.tink.android)
    // Biometrics & Fragment
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.fragment.ktx)
    // Firebase
    implementation(libs.firebase.messaging)
    // Vico
    implementation(libs.vico.compose)
    implementation(libs.vico.compose.m2)
    implementation(libs.vico.compose.m3)
    implementation(libs.vico.compose.glance)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(platform(libs.androidx.compose.bom))
    testImplementation(libs.androidx.compose.ui.test.junit4)
    testImplementation(libs.robolectric)
    robolectricAndroidAll(libs.robolectric.androidall)
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(libs.androidx.junit)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
    debugImplementation(libs.androidx.compose.ui.tooling)
}
