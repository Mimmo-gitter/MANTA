# ProGuard rules for M.A.N.T.A. Android Client

# Retrofit & OkHttp
-dontwarn retrofit2.**
-keep class retrofit2.** { *; }
-keepattributes Signature, Exceptions, Annotation
-keepclassmembers class * {
    @retrofit2.http.* <methods>;
}

# Kotlinx Serialization
-keepattributes *Annotation*, Signature, InnerClasses, EnclosingMethod
-keepclassmembers @kotlinx.serialization.Serializable class * { *; }
-keep class kotlinx.serialization.** { *; }
-dontwarn kotlinx.serialization.**

# Google Tink & Encrypted Storage
-keep class com.google.crypto.tink.** { *; }
-dontwarn com.google.crypto.tink.**

# Firebase Messaging
-keep class com.google.firebase.** { *; }
-dontwarn com.google.firebase.**

# WorkManager, Room Database & App Startup
-keep class * extends androidx.room.RoomDatabase { *; }
-keep class androidx.work.impl.** { *; }
-keep class androidx.startup.** { *; }
-dontwarn androidx.work.impl.**
-dontwarn androidx.room.**

# Biometric & Fragment
-keep class androidx.biometric.** { *; }
-keep class androidx.fragment.** { *; }
-dontwarn androidx.biometric.**

# Jetpack Compose UI Semantics & State
-keepclassmembers class * {
    @androidx.compose.runtime.Composable <methods>;
}
-keep class androidx.compose.ui.semantics.** { *; }
-keep class androidx.compose.runtime.** { *; }
