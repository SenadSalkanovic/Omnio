import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

// Release signing. Android refuses to install an update signed with a different
// key than the installed app, so this keystore has to outlive every clean, every
// reclone and every machine — which is why it lives in the user's config
// directory rather than here, and why it is never committed.
// scripts/package-release.mjs creates it on the first --apk run and tells you to
// back it up. Absent (a fresh clone, CI), release builds stay unsigned and
// everything else still works.
val releaseSigning = Properties().apply {
    val file = File(System.getProperty("user.home"), ".config/salko-oblak/release.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}

// APP_NAME / APP_ICON: real environment wins over .env, matching
// server/src/config.ts's convention. rootDir is the repo root (where
// settings.gradle.kts lives), one level up from app/.
val dotenv = Properties().apply {
    val file = File(rootDir, ".env")
    if (file.exists()) file.inputStream().use { load(it) }
}
val appDisplayName = System.getenv("APP_NAME") ?: dotenv.getProperty("APP_NAME") ?: "OblakNest"

val licenseAssets = tasks.register<Sync>("prepareLicenseAssets") {
    from(rootProject.file("LICENSE"), rootProject.file("COPYRIGHT"), rootProject.file("THIRD_PARTY_NOTICES.md"))
    from(rootProject.file("licenses")) { into("licenses") }
    into(layout.buildDirectory.dir("generated/licenseAssets"))
}

android {
    namespace = "com.example.gallery"
    sourceSets.getByName("main").assets.directories.add(layout.buildDirectory.dir("generated/licenseAssets").get().asFile.absolutePath)
    compileSdk {
        version = release(36) {
            minorApiLevel = 1
        }
    }

    defaultConfig {
        applicationId = "com.example.gallery"
        minSdk = 29
        targetSdk = 36
        versionCode = 8
        versionName = "1.0.7"
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        resValue("string", "app_name", appDisplayName)

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (releaseSigning.isNotEmpty()) {
            create("release") {
                storeFile = File(releaseSigning.getProperty("storeFile"))
                storePassword = releaseSigning.getProperty("storePassword")
                keyAlias = releaseSigning.getProperty("keyAlias")
                keyPassword = releaseSigning.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
        }
        release {
            manifestPlaceholders["usesCleartextTraffic"] = "false"
            // Null when no keystore is configured: an unsigned APK is a clearer
            // failure than a build that dies on a missing file.
            signingConfig = signingConfigs.findByName("release")
            // R8 off, deliberately. The first release build ever made crashed on
            // launch while the same code ran fine as a debug build, and R8 was
            // the difference. It had stripped the static initialisers out of
            // Tink's protobuf classes (see mapping/release/usage.txt) — Tink
            // sits behind EncryptedSharedPreferences, which is a field
            // initialiser on GalleryRepository and therefore runs at startup.
            // What it buys is ~6 MB on an APK installed by hand a handful of
            // times and updated over the owner's own network; what it costs is
            // a class of failure that only ever appears in the build you ship.
            // Turn it back on only with an APK actually launched on a phone,
            // not merely built.
            isMinifyEnabled = false
            isShrinkResources = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures {
        compose = true
        buildConfig = true
        resValues = true
    }
}

tasks.named("preBuild") { dependsOn(licenseAssets) }

dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.material.icons.extended)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.media3.ui)
    implementation(libs.androidx.security.crypto)
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.coil.compose)
    implementation(libs.coil.video)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.okhttp)
    testImplementation(libs.junit)
    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(libs.androidx.junit)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
    debugImplementation(libs.androidx.compose.ui.tooling)
}
