package com.example.gallery

import android.content.Context
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.provider.Settings
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import androidx.work.WorkManager
import com.example.gallery.ui.theme.AppearancePalette
import com.example.gallery.ui.theme.AppearanceStyle
import com.example.gallery.ui.theme.ThemeMode
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.security.MessageDigest
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.TimeUnit

// Stream-copy buffer shared by the drive/update/media extension files.
internal const val DRIVE_DOWNLOAD_BUFFER_BYTES = 512 * 1024

class PasswordChangeRequiredException(message: String) : IllegalStateException(message)

/**
 * Core client state shared by every API domain: the encrypted settings store,
 * the OkHttp client with its device gate, and authentication / device
 * enrollment. Domain calls live in sibling files as extensions on this class:
 *
 * - GalleryRepositoryMedia.kt   — cloud media, favorites, share, originals
 * - GalleryRepositoryUploads.kt — local scan, auto-upload pipeline, low-res proxies
 * - GalleryRepositoryDrive.kt   — drive listing and chunked transfers
 * - GalleryRepositoryAlbums.kt  — shared albums (owner side)
 * - GalleryRepositoryUpdates.kt — in-app APK self-update
 */
class GalleryRepository(internal val context: Context) {
    internal val prefs = EncryptedSharedPreferences.create(
        context,
        "gallery_cloud_secure",
        MasterKey.Builder(context).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )
    internal val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(120, TimeUnit.SECONDS)
        .addInterceptor { chain -> gateUnapprovedDevice(chain) }
        .build()

    // Client-side device gate: before the first login, the only API traffic
    // this app sends is the device request and its status check. Once a token
    // exists the server decides — a 403 device rejection still records the
    // state, but never blocks requests on the client.
    private fun gateUnapprovedDevice(chain: Interceptor.Chain): okhttp3.Response {
        val request = chain.request()
        val path = request.url.encodedPath
        val gated = path.startsWith("/api/") && !path.startsWith("/api/device-requests")
        if (gated && !isDeviceApproved()) {
            throw IOException("Device is not approved yet. Request device access and wait for approval.")
        }
        val response = chain.proceed(request)
        if (gated && response.code == 403) {
            val preview = runCatching { response.peekBody(2048).string() }.getOrDefault("")
            if (preview.contains("Device is not allowed")) {
                setDeviceApproved(false)
            }
        }
        return response
    }

    fun isDeviceApproved(): Boolean {
        if (prefs.getBoolean("deviceApproved", false)) return true
        // A stored token means the server approved this device at login. Trust
        // it over a stale local flag so a single 403 cannot lock the app on the
        // client forever: requests keep reaching the server, which stays the
        // source of truth, and re-approval works without re-login.
        return (prefs.getString("token", "") ?: "").isNotBlank()
    }

    private fun setDeviceApproved(approved: Boolean) {
        prefs.edit().putBoolean("deviceApproved", approved).apply()
    }

    suspend fun checkDeviceStatus(serverUrl: String? = null): String = withContext(Dispatchers.IO) {
        val base = (serverUrl ?: settings().serverUrl).trim().trimEnd('/')
        if (!isDebugBuild() && !base.startsWith("https://")) {
            throw IllegalStateException("HTTPS server URL is required")
        }
        val request = Request.Builder()
            .url("$base/api/device-requests/status")
            .header("X-Device-Id", deviceId())
            .get()
            .build()
        client.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw IllegalStateException(errorFrom(body, "Device status check failed"))
            val status = jsonObjectFrom(body, "Device status check failed").optString("status", "unknown")
            setDeviceApproved(status == "approved")
            status
        }
    }

    fun settings() = GallerySettings(
        serverUrl = prefs.getString("serverUrl", "").orEmpty(),
        username = prefs.getString("username", "") ?: "",
        token = prefs.getString("token", "") ?: "",
        deviceId = deviceId(),
        themeMode = readThemeMode(),
        appearancePalette = AppearancePalette.entries.find { it.id == prefs.getString("appearancePalette", null) } ?: AppearancePalette.FOREST,
        appearanceStyle = AppearanceStyle.entries.find { it.name == prefs.getString("appearanceStyle", null) } ?: AppearanceStyle.CLASSIC,
        autoUpload = prefs.getBoolean("autoUpload", false),
        autoUploadIntervalSeconds = prefs.getInt("autoUploadIntervalSeconds", 60),
        autoUploadUseWindow = prefs.getBoolean("autoUploadUseWindow", true),
        keepLowResCopies = prefs.getBoolean("keepLowResCopies", true),
        deleteLocalAfterUpload = prefs.getBoolean("deleteLocalAfterUpload", false),
        autoUploadStartHour = prefs.getInt("autoUploadStartHour", 0),
        autoUploadEndHour = prefs.getInt("autoUploadEndHour", 6),
    )

    suspend fun login(
        serverUrl: String,
        username: String,
        password: String,
        newPassword: String,
    ): GallerySettings = withContext(Dispatchers.IO) {
        val normalized = serverUrl.trim().trimEnd('/')
        if (!isDebugBuild() && !normalized.startsWith("https://")) {
            throw IllegalStateException("HTTPS server URL is required")
        }
        val status = checkDeviceStatus(normalized)
        if (status != "approved") {
            throw IllegalStateException(
                if (status == "pending") {
                    "Device is waiting for admin approval. Try again after it is approved."
                } else {
                    "Device is not approved. Request device access first."
                },
            )
        }
        val json = JSONObject()
            .put("username", username.trim())
            .put("password", password)
            .put("newPassword", newPassword)
            .toString()
            .toRequestBody("application/json".toMediaTypeOrNull())
        val request = Request.Builder()
            .url("$normalized/api/auth/login")
            .header("X-Device-Id", deviceId())
            .post(json)
            .build()
        client.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val error = errorFrom(body, "Login failed")
                if (runCatching { JSONObject(body).optBoolean("passwordChangeRequired") }.getOrDefault(false)) {
                    throw PasswordChangeRequiredException(error)
                }
                throw IllegalStateException(error)
            }
            val token = jsonObjectFrom(body, "Login failed").getString("token")
            prefs.edit()
                .putString("serverUrl", normalized)
                .putString("username", username.trim())
                .putString("token", token)
                .apply()
            settings()
        }
    }

    suspend fun requestDeviceAccess(serverUrl: String, username: String): String = withContext(Dispatchers.IO) {
        val normalized = serverUrl.trim().trimEnd('/')
        if (!isDebugBuild() && !normalized.startsWith("https://")) {
            throw IllegalStateException("HTTPS server URL is required")
        }
        val label = "Android - ${username.trim().ifBlank { deviceId().take(8) }}"
        val json = JSONObject()
            .put("label", label)
            .put("deviceName", deviceDisplayName())
            .put("platform", androidPlatformDescription())
            .put("userAgent", androidDeviceDescription())
            .put("locale", Locale.getDefault().toLanguageTag())
            .put("timeZone", TimeZone.getDefault().id)
            .put("screenSize", screenSize())
            .toString()
            .toRequestBody("application/json".toMediaTypeOrNull())
        val request = Request.Builder()
            .url("$normalized/api/device-requests")
            .header("X-Device-Id", deviceId())
            .post(json)
            .build()
        client.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw IllegalStateException(errorFrom(body, "Device request failed"))
            prefs.edit()
                .putString("serverUrl", normalized)
                .putString("username", username.trim())
                .apply()
            val status = jsonObjectFrom(body, "Device request failed").optString("status", "pending")
            setDeviceApproved(status == "approved")
            status
        }
    }

    fun setAppearance(palette: AppearancePalette, style: AppearanceStyle) {
        prefs.edit().putString("appearancePalette", palette.id).putString("appearanceStyle", style.name).apply()
    }

    fun setThemeMode(mode: ThemeMode) {
        prefs.edit().putString("themeMode", mode.name).apply()
    }

    private fun readThemeMode(): ThemeMode = when (prefs.getString("themeMode", ThemeMode.SYSTEM.name)) {
        ThemeMode.LIGHT.name -> ThemeMode.LIGHT
        ThemeMode.DARK.name -> ThemeMode.DARK
        else -> ThemeMode.SYSTEM
    }

    fun setAutoUpload(enabled: Boolean) {
        prefs.edit().putBoolean("autoUpload", enabled).apply()
        if (!enabled) {
            WorkManager.getInstance(context).cancelUniqueWork(AUTO_UPLOAD_WORK_NAME)
            WorkManager.getInstance(context).cancelUniqueWork(MEDIA_WATCHER_WORK_NAME)
        }
    }

    fun setAutoUploadInterval(seconds: Int) {
        prefs.edit().putInt("autoUploadIntervalSeconds", seconds.coerceIn(60, 24 * 60 * 60)).apply()
    }

    fun setAutoUploadUseWindow(enabled: Boolean) {
        prefs.edit().putBoolean("autoUploadUseWindow", enabled).apply()
    }

    fun setKeepLowResCopies(enabled: Boolean) {
        prefs.edit().putBoolean("keepLowResCopies", enabled).apply()
    }

    fun setDeleteLocalAfterUpload(enabled: Boolean) {
        prefs.edit().putBoolean("deleteLocalAfterUpload", enabled).apply()
    }

    fun setAutoUploadWindow(startHour: Int, endHour: Int) {
        prefs.edit()
            .putInt("autoUploadStartHour", startHour.coerceIn(0, 23))
            .putInt("autoUploadEndHour", endHour.coerceIn(0, 23))
            .apply()
    }

    fun logout() {
        prefs.edit().remove("token").apply()
    }

    fun fileSize(uri: Uri): Long {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                return cursor.getLong(0)
            }
        }
        return -1L
    }

    internal fun displayName(uri: Uri): String {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                return cursor.getString(0)?.takeIf { it.isNotBlank() } ?: "file"
            }
        }
        return uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "file"
    }

    // Derived from ANDROID_ID, not minted at random, so a reinstall — or an
    // EncryptedSharedPreferences store the keystore can no longer decrypt —
    // re-derives the same id and stays approved instead of queueing a fresh
    // admin request. It is stable per app signing key since Android 8 and only
    // resets on factory reset. Hashed like the desktop client does, so the raw
    // value never leaves the phone. A device that reports nothing falls back to
    // a random id, which is persisted either way.
    private fun deviceId(): String {
        val existing = prefs.getString("deviceId", "")?.takeIf { it.isNotBlank() }
        if (existing != null) return existing
        val androidId = runCatching {
            Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
        }.getOrNull()?.takeIf { it.isNotBlank() }
        val next = androidId?.let {
            MessageDigest.getInstance("SHA-256")
                .digest("salko-oblak:$it".toByteArray())
                .joinToString("") { byte -> "%02x".format(byte) }
        } ?: UUID.randomUUID().toString()
        prefs.edit().putString("deviceId", next).apply()
        return next
    }

    private fun deviceDisplayName(): String {
        val configuredName = runCatching {
            Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)
        }.getOrNull()?.trim().orEmpty()
        return configuredName.ifBlank { androidDeviceDescription() }
    }

    private fun androidDeviceDescription(): String = listOf(Build.MANUFACTURER, Build.MODEL)
        .map { it.trim() }
        .filter { it.isNotBlank() }
        .joinToString(" ")
        .ifBlank { Build.DEVICE }

    private fun androidPlatformDescription(): String = "Android ${Build.VERSION.RELEASE} (SDK ${Build.VERSION.SDK_INT})"

    private fun screenSize(): String {
        val metrics = context.resources.displayMetrics
        return "${metrics.widthPixels}x${metrics.heightPixels}"
    }

    private fun isDebugBuild(): Boolean = (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
}

/* ---------- request plumbing shared by the domain extension files ---------- */

internal fun authenticatedRequest(settings: GallerySettings, path: String): Request.Builder = Request.Builder()
    .url("${settings.serverUrl.trimEnd('/')}$path")
    .header("Authorization", "Bearer ${settings.token}")
    .header("X-Device-Id", settings.deviceId)

internal fun absoluteUrl(settings: GallerySettings, path: String): String = "${settings.serverUrl.trimEnd('/')}$path"

// The server sends thumbUrl: null for items without a thumbnail; org.json
// getString would turn that into the literal string "null".
internal fun optionalUrl(item: JSONObject, key: String): String? = item.optString(key).takeIf { it.isNotBlank() && it != "null" }

internal fun safeDriveFileName(name: String): String = name.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "drive_file" }
