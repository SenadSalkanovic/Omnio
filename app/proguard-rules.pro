# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# Keep readable stack traces in release crash reports.
-keepattributes SourceFile,LineNumberTable

# androidx.security-crypto uses Tink, which relies on reflection.
-keep class com.google.crypto.tink.** { *; }
-dontwarn com.google.errorprone.annotations.**
-dontwarn javax.annotation.**

# Tink's KeysDownloader fetches remote keysets over the Google HTTP client, and
# dates them with Joda-Time. Neither is a dependency here — nothing in this app
# downloads a keyset — but R8 refuses to finish while the references are
# unexplained. This is what tells it they are genuinely unreachable.
-dontwarn com.google.api.client.http.**
-dontwarn org.joda.time.**

# OkHttp platform warnings.
-dontwarn okhttp3.internal.platform.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**