package com.example.gallery

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.work.ForegroundInfo
import org.json.JSONObject
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

fun GalleryItem.selectionKey(): String = "$source:$id"

/** Already on the server — a full cloud copy or the low-res stand-in both count. */
val GalleryItem.isUploaded: Boolean get() = source != MediaSource.LOCAL

/** Short uppercase date for monospace meta lines: "27 JUL". */
fun shortDate(millis: Long): String = if (millis <= 0L) {
    "—"
} else {
    SimpleDateFormat("d MMM", Locale.getDefault()).format(Date(millis)).uppercase(Locale.getDefault())
}

/** Type tag for a drive row: the extension, else the mime's top-level type. */
fun driveTypeLabel(item: DriveItem): String {
    val ext = item.originalName.substringAfterLast('.', "")
    if (ext.isNotBlank() && ext.length <= 4) return ext.uppercase(Locale.getDefault())
    return item.mimeType.substringBefore('/').uppercase(Locale.getDefault()).ifBlank { "FILE" }
}

/** Host of the configured server, for the header eyebrow: "gallery.example.com". */
fun serverHost(url: String): String = url
    .substringAfter("://")
    .substringBefore('/')
    .substringBefore(':')
    .removePrefix("www.")
    .ifBlank { url }

// Below Tiramisu a single READ_EXTERNAL_STORAGE covers both images and video.
private val tiramisu get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU

fun readPermissions(): Array<String> = if (tiramisu) {
    arrayOf(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO)
} else {
    arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
}

private fun granted(context: Context, permission: String) = ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

fun hasReadPermission(context: Context): Boolean = granted(context, if (tiramisu) Manifest.permission.READ_MEDIA_IMAGES else Manifest.permission.READ_EXTERNAL_STORAGE)

fun hasVideoPermission(context: Context): Boolean = granted(context, if (tiramisu) Manifest.permission.READ_MEDIA_VIDEO else Manifest.permission.READ_EXTERNAL_STORAGE)

fun dateLabel(context: Context, millis: Long): String {
    if (millis <= 0L) return context.getString(R.string.date_unknown)
    val now = System.currentTimeMillis()
    val day = 24L * 60L * 60L * 1000L
    val diff = ((startOfDay(now) - startOfDay(millis)) / day).toInt()
    return when (diff) {
        0 -> context.getString(R.string.date_today)
        1 -> context.getString(R.string.date_yesterday)
        // The year, unless it is this one. Dragging the scrollbar back through
        // ten years of photos has to say which one it landed on.
        else -> SimpleDateFormat(if (yearOf(millis) == yearOf(now)) "d MMMM" else "d MMMM yyyy", Locale.getDefault()).format(Date(millis))
    }
}

private fun yearOf(millis: Long): Int = java.time.Instant.ofEpochMilli(millis).atZone(java.time.ZoneId.systemDefault()).year

fun startOfDay(millis: Long): Long {
    val zone = java.time.ZoneId.systemDefault()
    return java.time.Instant.ofEpochMilli(millis).atZone(zone).toLocalDate().atStartOfDay(zone).toInstant().toEpochMilli()
}

fun parseIsoMillis(value: String): Long = runCatching { java.time.Instant.parse(value).toEpochMilli() }.getOrDefault(System.currentTimeMillis())

fun formatBytes(value: Long): String {
    if (value <= 0L) return "0 B"
    val units = arrayOf("B", "KB", "MB", "GB", "TB")
    var size = value.toDouble()
    var unit = 0
    while (size >= 1024 && unit < units.lastIndex) {
        size /= 1024.0
        unit += 1
    }
    return String.format(Locale.US, if (unit == 0) "%.0f %s" else "%.1f %s", size, units[unit])
}

fun uploadIntervalLabel(context: Context, seconds: Int): String = when (seconds) {
    15 -> context.getString(R.string.interval_15_sec)
    60 -> context.getString(R.string.interval_1_min)
    3600 -> context.getString(R.string.interval_1_hour)
    else -> "${seconds}s"
}

fun errorFrom(body: String, fallback: String): String {
    val trimmed = body.trim()
    if (!trimmed.startsWith("{")) return fallback
    return runCatching { JSONObject(trimmed).optString("error", fallback) }.getOrDefault(fallback)
}

fun jsonObjectFrom(body: String, fallback: String): JSONObject {
    val trimmed = body.trim()
    if (!trimmed.startsWith("{")) throw IllegalStateException(fallback)
    return runCatching { JSONObject(trimmed) }.getOrElse { throw IllegalStateException(fallback) }
}

fun sha256(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256")
    .digest(bytes)
    .joinToString("") { "%02x".format(it) }

// Streams the content URI so large files (videos) never sit fully in memory.
fun Context.sha256OfUri(uri: Uri): String? {
    val digest = MessageDigest.getInstance("SHA-256")
    contentResolver.openInputStream(uri)?.use { input ->
        val buffer = ByteArray(1 shl 20)
        var read: Int
        while (input.read(buffer).also { read = it } >= 0) {
            digest.update(buffer, 0, read)
        }
    } ?: return null
    return digest.digest().joinToString("") { "%02x".format(it) }
}

// ACTION_SEND carries a single EXTRA_STREAM, ACTION_SEND_MULTIPLE a list —
// receivers reject the wrong pairing, so the count picks the action.
fun sharePreparedUris(context: Context, uris: List<Uri>, title: String) {
    if (uris.isEmpty()) return
    val single = uris.size == 1
    val intent = Intent(if (single) Intent.ACTION_SEND else Intent.ACTION_SEND_MULTIPLE).apply {
        type = "image/*"
        if (single) {
            putExtra(Intent.EXTRA_STREAM, uris.first())
        } else {
            putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
        }
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    context.startActivity(Intent.createChooser(intent, title))
}

fun isIgnoringBatteryOptimizations(context: Context): Boolean {
    val powerManager = context.getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
    return powerManager.isIgnoringBatteryOptimizations(context.packageName)
}

fun requestIgnoreBatteryOptimizations(context: Context) {
    val intent = Intent(
        android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
        Uri.parse("package:${context.packageName}"),
    )
    runCatching { context.startActivity(intent) }
}

private fun transferAction(context: Context, requestCode: Int, action: String) = PendingIntent.getBroadcast(
    context,
    requestCode,
    Intent(context, DriveUploadActionReceiver::class.java).setAction(action),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
)

/**
 * One builder behind every transfer notification: ensures the shared channel
 * exists, then applies the progress chain the three callers all repeat.
 */
private fun transferNotification(
    context: Context,
    icon: Int,
    title: String,
    text: String?,
    percent: Int,
    indeterminate: Boolean,
    ongoing: Boolean,
    actions: NotificationCompat.Builder.() -> Unit = {},
): Notification {
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    manager.createNotificationChannel(
        NotificationChannel(DRIVE_UPLOAD_CHANNEL, AppLocale.wrap(context).getString(R.string.notif_channel_drive), NotificationManager.IMPORTANCE_LOW),
    )
    return NotificationCompat.Builder(context, DRIVE_UPLOAD_CHANNEL)
        .setSmallIcon(icon)
        .setContentTitle(title)
        .apply { if (text != null) setContentText(text) }
        .setOngoing(ongoing)
        .setOnlyAlertOnce(true)
        .setProgress(if (indeterminate) 0 else 100, percent, indeterminate)
        .apply(actions)
        .build()
}

// FOREGROUND_SERVICE_TYPE_DATA_SYNC is required from Q on and unsupported before.
private fun foregroundInfo(id: Int, notification: Notification) = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
    ForegroundInfo(id, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
} else {
    ForegroundInfo(id, notification)
}

fun photoUploadForegroundInfo(context: Context): ForegroundInfo {
    val notification = transferNotification(
        context,
        icon = android.R.drawable.stat_sys_upload,
        title = AppLocale.wrap(context).getString(R.string.notif_uploading_photos),
        text = null,
        percent = 0,
        indeterminate = true,
        ongoing = true,
    )
    return ForegroundInfo(PHOTO_UPLOAD_NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
}

fun driveUploadNotification(context: Context, name: String, uploadedBytes: Long, totalBytes: Long): Notification {
    val localized = AppLocale.wrap(context)
    val percent = if (totalBytes > 0L) ((uploadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100) else 0
    val paused = DriveUploadControl.paused
    return transferNotification(
        context,
        icon = android.R.drawable.stat_sys_upload,
        title = localized.getString(if (paused) R.string.notif_upload_paused else R.string.notif_uploading),
        text = "$name - $percent%",
        percent = percent,
        indeterminate = totalBytes <= 0L,
        ongoing = !paused,
    ) {
        addAction(
            if (paused) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
            localized.getString(if (paused) R.string.action_resume else R.string.action_pause),
            transferAction(context, 1, ACTION_PAUSE_DRIVE_UPLOAD),
        )
        addAction(
            android.R.drawable.ic_menu_close_clear_cancel,
            localized.getString(R.string.action_cancel),
            transferAction(context, 2, ACTION_CANCEL_DRIVE_UPLOAD),
        )
    }
}

fun driveUploadForegroundInfo(context: Context, name: String, uploadedBytes: Long, totalBytes: Long): ForegroundInfo = foregroundInfo(DRIVE_UPLOAD_NOTIFICATION_ID, driveUploadNotification(context, name, uploadedBytes, totalBytes))

fun driveDownloadNotification(context: Context, name: String, downloadedBytes: Long, totalBytes: Long): Notification {
    val localized = AppLocale.wrap(context)
    val percent = if (totalBytes > 0L) ((downloadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100) else 0
    return transferNotification(
        context,
        icon = android.R.drawable.stat_sys_download,
        title = localized.getString(R.string.notif_downloading),
        text = "$name - $percent%",
        percent = percent,
        indeterminate = totalBytes <= 0L,
        ongoing = true,
    ) {
        addAction(
            android.R.drawable.ic_menu_close_clear_cancel,
            localized.getString(R.string.action_cancel),
            transferAction(context, 3, ACTION_CANCEL_DRIVE_DOWNLOAD),
        )
    }
}

fun driveDownloadForegroundInfo(context: Context, name: String, downloadedBytes: Long, totalBytes: Long): ForegroundInfo = foregroundInfo(DRIVE_DOWNLOAD_NOTIFICATION_ID, driveDownloadNotification(context, name, downloadedBytes, totalBytes))
