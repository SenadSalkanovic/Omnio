plugins {
    alias(libs.plugins.android.application)
}

val runtime = rootProject.file("build/android-server-runtime")
val stageAndroidServer by tasks.registering(Exec::class) {
    workingDir(rootProject.projectDir)
    commandLine("bash", "android-server/tools/stage.sh")
    inputs.files(fileTree("tools"))
    inputs.files(
        rootProject.fileTree("server/src"),
        rootProject.fileTree("admin"),
        rootProject.fileTree("web/public"),
        rootProject.fileTree("scripts") { include("*.mjs") },
        rootProject.fileTree("licenses"),
        rootProject.file("branding/appearance.json"),
        rootProject.file("branding/omnio.svg"),
        rootProject.file("LICENSE"),
        rootProject.file("COPYRIGHT"),
        rootProject.file("THIRD_PARTY_NOTICES.md"),
        rootProject.file("package.json"),
        rootProject.file("package-lock.json"),
    )
    outputs.dir(runtime)
}

android {
    namespace = "org.oblaknest.server"
    compileSdk {
        version = release(36) {
            minorApiLevel = 1
        }
    }

    defaultConfig {
        applicationId = "org.oblaknest.server"
        minSdk = 29
        targetSdk = 36
        versionCode = 2
        versionName = "1.1"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    sourceSets["main"].assets.directories.add(runtime.resolve("assets").path)
    sourceSets["main"].jniLibs.directories.add(runtime.resolve("jniLibs").path)
    packaging.jniLibs.useLegacyPackaging = true
    packaging.jniLibs.keepDebugSymbols += "**/*.so"
}

tasks.named("preBuild") {
    dependsOn(stageAndroidServer)
}
