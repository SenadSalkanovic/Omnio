package com.example.gallery

import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

/* In-app APK self-update: version check, verified download, PackageInstaller session. */

suspend fun GalleryRepository.checkForUpdate(): AppUpdate? = withContext(Dispatchers.IO) {
    val settings = settings()
    if (settings.token.isBlank()) return@withContext null
    val request = authenticatedRequest(settings, "/api/app/update").get().build()
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IllegalStateException("Update check failed (${response.code})")
        val json = JSONObject(response.body?.string().orEmpty())
        if (!json.optBoolean("available")) return@withContext null
        val versionCode = json.optInt("versionCode")
        val versionName = json.optString("versionName")
        // Anything other than "exactly what is installed" is offered: the build on
        // the server is the one to run, whether its number is higher or not.
        // ponytail: Android still refuses a strictly lower versionCode
        // (INSTALL_FAILED_VERSION_DOWNGRADE) — republish with the same or a higher
        // code if that shows up.
        if (versionCode == BuildConfig.VERSION_CODE && versionName == BuildConfig.VERSION_NAME) {
            return@withContext null
        }
        AppUpdate(
            versionCode = versionCode,
            versionName = versionName,
            notes = json.optString("notes"),
            sizeBytes = json.optLong("sizeBytes"),
            checksum = json.optString("checksum"),
            downloadPath = json.optString("downloadUrl", "/api/app/update/download"),
        )
    }
}

suspend fun GalleryRepository.downloadUpdateApk(update: AppUpdate, onProgress: (Int) -> Unit): File = withContext(Dispatchers.IO) {
    val settings = settings()
    val dir = File(context.cacheDir, "updates").apply { mkdirs() }
    dir.listFiles()?.forEach { it.delete() }
    val outFile = File(dir, "gallery-${update.versionCode}.apk")
    val request = authenticatedRequest(settings, update.downloadPath).get().build()
    val digest = MessageDigest.getInstance("SHA-256")
    var downloaded = 0L
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IllegalStateException("Update download failed (${response.code})")
        val body = response.body ?: throw IllegalStateException("Update download failed")
        val total = if (update.sizeBytes > 0) update.sizeBytes else body.contentLength()
        body.byteStream().use { input ->
            outFile.outputStream().use { output ->
                val buffer = ByteArray(DRIVE_DOWNLOAD_BUFFER_BYTES)
                var read: Int
                while (input.read(buffer).also { read = it } >= 0) {
                    output.write(buffer, 0, read)
                    digest.update(buffer, 0, read)
                    downloaded += read
                    if (total > 0) onProgress(((downloaded * 100) / total).toInt().coerceIn(0, 100))
                }
            }
        }
    }
    // A truncated download or an error page served in place of the APK would
    // otherwise fail silently in the installer — catch it here instead.
    if (update.sizeBytes > 0 && downloaded != update.sizeBytes) {
        throw IllegalStateException("Downloaded $downloaded of ${update.sizeBytes} bytes")
    }
    if (update.checksum.isNotBlank()) {
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        if (!actual.equals(update.checksum, ignoreCase = true)) {
            outFile.delete()
            throw IllegalStateException("Downloaded update is corrupt (checksum mismatch)")
        }
    }
    outFile
}

// Android 8+ gates sideloading behind a per-app "install unknown apps"
// toggle; without it the install intent is silently blocked.
fun GalleryRepository.canInstallPackages(): Boolean = context.packageManager.canRequestPackageInstalls()

fun GalleryRepository.requestInstallPermission() {
    val intent = Intent(
        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.parse("package:${context.packageName}"),
    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    runCatching { context.startActivity(intent) }
}

// PackageInstaller (not ACTION_VIEW) so the session reports success/failure
// back to InstallReceiver — a rejected update no longer fails silently.
suspend fun GalleryRepository.installApk(file: File) = withContext(Dispatchers.IO) {
    val installer = context.packageManager.packageInstaller
    val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
    params.setAppPackageName(context.packageName)
    val sessionId = installer.createSession(params)
    try {
        installer.openSession(sessionId).use { session ->
            session.openWrite("update.apk", 0, file.length()).use { output ->
                file.inputStream().use { input -> input.copyTo(output) }
                session.fsync(output)
            }
            val intent = Intent(context, InstallReceiver::class.java).setPackage(context.packageName)
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
            val pending = PendingIntent.getBroadcast(context, sessionId, intent, flags)
            session.commit(pending.intentSender)
        }
    } catch (error: Throwable) {
        // A session left behind keeps its copy of the APK on /data forever.
        runCatching { installer.abandonSession(sessionId) }
        throw error
    }
}
