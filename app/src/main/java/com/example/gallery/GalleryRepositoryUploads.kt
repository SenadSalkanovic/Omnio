package com.example.gallery

import android.content.ContentUris
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import androidx.activity.result.IntentSenderRequest
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import okio.source
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.Calendar
import java.util.Date
import java.util.concurrent.TimeUnit

/* Auto-upload pipeline: local MediaStore scan, batched uploads, watchers,
   low-res proxies and post-upload local cleanup. */

private const val LOCAL_LOW_RES_MAX_SIDE = 240
private const val LOCAL_LOW_RES_DECODE_MAX_SIDE = 320
private const val LOCAL_LOW_RES_JPEG_QUALITY = 30

suspend fun GalleryRepository.loadLocalPhotos(): List<GalleryItem> = withContext(Dispatchers.IO) {
    val canRead = hasReadPermission(context)
    val canReadVideo = hasVideoPermission(context)
    if (!canRead && !canReadVideo) return@withContext emptyList()
    val uploaded = uploadedUris()
    val items = mutableListOf<GalleryItem>()
    if (canRead) {
        queryLocalCollection(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, isVideo = false, uploaded = uploaded, into = items)
    }
    if (canReadVideo) {
        queryLocalCollection(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, isVideo = true, uploaded = uploaded, into = items)
    }
    items.sortByDescending { it.takenAtMillis }
    items
}

private fun GalleryRepository.queryLocalCollection(collection: Uri, isVideo: Boolean, uploaded: Set<String>, into: MutableList<GalleryItem>) {
    val projection = arrayOf(
        MediaStore.MediaColumns._ID,
        MediaStore.MediaColumns.DISPLAY_NAME,
        MediaStore.MediaColumns.DATE_TAKEN,
        MediaStore.MediaColumns.DATE_ADDED,
        MediaStore.MediaColumns.SIZE,
    )
    val sortOrder = "${MediaStore.MediaColumns.DATE_ADDED} DESC"
    context.contentResolver.query(collection, projection, null, null, sortOrder)?.use { cursor ->
        val idColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns._ID)
        val nameColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
        val takenColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_TAKEN)
        val addedColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED)
        val sizeColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
        while (cursor.moveToNext()) {
            val rawId = cursor.getLong(idColumn)
            val uri = ContentUris.withAppendedId(collection, rawId).toString()
            if (uploaded.contains(uri)) continue
            val taken = cursor.getLong(takenColumn).takeIf { it > 0 }
                ?: cursor.getLong(addedColumn).takeIf { it > 0 }?.times(1000)
                ?: 0L
            into.add(
                GalleryItem(
                    // Image and video _ID spaces overlap; namespace video ids
                    // so the two never collide as LazyGrid keys.
                    id = if (isVideo) "v$rawId" else rawId.toString(),
                    source = MediaSource.LOCAL,
                    displayName = cursor.getString(nameColumn) ?: if (isVideo) "Video" else "Photo",
                    thumbUri = uri,
                    fullUri = uri,
                    takenAtMillis = taken,
                    sizeBytes = cursor.getLong(sizeColumn),
                    isVideo = isVideo,
                ),
            )
        }
    }
}

fun GalleryRepository.enqueueUploads(items: List<GalleryItem>, force: Boolean) {
    if (items.isEmpty() && force) return
    if (items.isEmpty() && !settings().autoUpload) return
    enqueueUploadBatch(force = force, delaySeconds = if (force) 0 else autoUploadDelaySeconds())
    if (settings().autoUpload) scheduleMediaWatcher()
}

/**
 * Arms a one-shot content-URI trigger on MediaStore so the system launches
 * [MediaWatcherWorker] when a new photo or video appears — with or without
 * the app running. The worker re-arms it after every firing.
 */
fun GalleryRepository.scheduleMediaWatcher() {
    val constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
        .addContentUriTrigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true)
        .setTriggerContentUpdateDelay(10, TimeUnit.SECONDS)
        .setTriggerContentMaxDelay(2, TimeUnit.MINUTES)
        .build()
    val request = OneTimeWorkRequestBuilder<MediaWatcherWorker>()
        .setConstraints(constraints)
        .build()
    WorkManager.getInstance(context).enqueueUniqueWork(
        MEDIA_WATCHER_WORK_NAME,
        ExistingWorkPolicy.REPLACE,
        request,
    )
}

fun GalleryRepository.enqueueUploadBatch(force: Boolean, delaySeconds: Long) {
    // Network is the only constraint — battery-not-low used to pause the
    // chain on low battery, which reads as "upload just stops".
    val constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .build()
    val request = OneTimeWorkRequestBuilder<PhotoUploadWorker>()
        .setConstraints(constraints)
        .setInitialDelay(delaySeconds, TimeUnit.SECONDS)
        .setBackoffCriteria(BackoffPolicy.LINEAR, 60, TimeUnit.SECONDS)
        .setInputData(
            workDataOf(
                "force" to force,
            ),
        )
        .build()
    // Manual and automatic runs keep separate work names, so a rescheduled auto
    // pass never cancels a queued manual one. What stops them overlapping is the
    // pass lock in PhotoUploadWorker, not WorkManager.
    WorkManager.getInstance(context).enqueueUniqueWork(
        if (force) "gallery-manual-upload" else AUTO_UPLOAD_WORK_NAME,
        when {
            delaySeconds > 0 -> ExistingWorkPolicy.REPLACE
            force -> ExistingWorkPolicy.REPLACE
            else -> ExistingWorkPolicy.KEEP
        },
        request,
    )
}

suspend fun GalleryRepository.uploadNextBatch(force: Boolean, maxItems: Int = 3): UploadBatchResult = withContext(Dispatchers.IO) {
    val settings = settings()
    if ((!settings.autoUpload && !force) || settings.token.isBlank()) {
        return@withContext UploadBatchResult(uploaded = 0, failed = 0, remaining = 0)
    }
    if (!force && !settings.shouldRunAutoUpload()) {
        return@withContext UploadBatchResult(
            uploaded = 0,
            failed = 0,
            remaining = loadLocalPhotos().size,
            nextDelaySeconds = autoUploadDelaySeconds(),
        )
    }
    val candidates = loadLocalPhotos().take(maxItems + 1)
    val batch = candidates.take(maxItems)
    var uploaded = 0
    var failed = 0
    for (item in batch) {
        val ok = uploadAndDelete(
            uriString = item.fullUri,
            displayName = item.displayName,
            takenAtMillis = item.takenAtMillis,
            force = force,
        )
        if (ok) {
            uploaded += 1
        } else {
            failed += 1
        }
    }
    UploadBatchResult(
        uploaded = uploaded,
        failed = failed,
        remaining = loadLocalPhotos().size,
        nextDelaySeconds = settings.autoUploadIntervalSeconds.toLong(),
    )
}

suspend fun GalleryRepository.uploadAndDelete(uriString: String, displayName: String, takenAtMillis: Long, force: Boolean): Boolean = withContext(Dispatchers.IO) {
    val settings = settings()
    if ((!settings.autoUpload && !force) || settings.token.isBlank()) return@withContext false
    if (!force && !settings.shouldRunAutoUpload()) return@withContext false
    if (uploadedUris().contains(uriString)) return@withContext true
    val uri = Uri.parse(uriString)
    val mimeType = context.contentResolver.getType(uri) ?: "application/octet-stream"
    val isVideo = mimeType.startsWith("video/")
    val checksum: String
    val fileBody: RequestBody
    // Videos can be gigabytes — stream them straight from the content URI
    // instead of reading the whole file into memory (which would OOM).
    // Photos keep the in-memory path so the low-res proxy still works.
    val proxyBytes: ByteArray?
    if (isVideo) {
        checksum = context.sha256OfUri(uri) ?: return@withContext false
        val length = fileSize(uri)
        fileBody = object : RequestBody() {
            override fun contentType() = mimeType.toMediaTypeOrNull()

            override fun contentLength() = length

            override fun writeTo(sink: BufferedSink) {
                context.contentResolver.openInputStream(uri)?.use { input ->
                    sink.writeAll(input.source())
                } ?: throw IOException("Cannot open $uri")
            }
        }
        proxyBytes = null
    } else {
        val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: return@withContext false
        checksum = sha256(bytes)
        fileBody = bytes.toRequestBody(mimeType.toMediaTypeOrNull())
        proxyBytes = bytes
    }
    val body = MultipartBody.Builder()
        .setType(MultipartBody.FORM)
        .addFormDataPart("mediaType", if (isVideo) "video" else "photo")
        .addFormDataPart("checksum", checksum)
        .addFormDataPart("takenAt", Date(takenAtMillis).toInstant().toString())
        .addFormDataPart("file", displayName, fileBody)
        .build()
    val request = authenticatedRequest(settings, "/api/media").post(body).build()
    client.newCall(request).execute().use { response ->
        val responseBody = response.body?.string().orEmpty()
        if (!response.isSuccessful) return@withContext false
        val uploadedItem = jsonObjectFrom(responseBody, "Upload failed").getJSONObject("item")
        val serverChecksum = uploadedItem.optString("checksum")
        if (serverChecksum != checksum) return@withContext false
        val remoteId = uploadedItem.getString("id")
        markUploadedRemote(uriString, remoteId)
        if (settings.keepLowResCopies && proxyBytes != null) {
            createLowResProxy(remoteId = remoteId, bytes = proxyBytes)
        }
        markUploaded(uriString)
        if (settings.deleteLocalAfterUpload) {
            val deleted = runCatching {
                context.contentResolver.delete(uri, null, null) > 0
            }.getOrDefault(false)
            if (!deleted) {
                markPendingDelete(uriString)
            }
        }
        true
    }
}

fun GalleryRepository.autoUploadDelaySeconds(): Long {
    val settings = settings()
    if (!settings.autoUploadUseWindow || settings.isWithinAutoUploadWindow()) {
        return settings.autoUploadIntervalSeconds.toLong()
    }
    val now = Calendar.getInstance()
    val target = Calendar.getInstance().apply {
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
        set(Calendar.HOUR_OF_DAY, settings.autoUploadStartHour)
        if (timeInMillis <= now.timeInMillis) {
            add(Calendar.DAY_OF_YEAR, 1)
        }
    }
    return ((target.timeInMillis - now.timeInMillis) / 1000L).coerceAtLeast(15L)
}

/* ---------- pending local deletes (after upload) ---------- */

fun GalleryRepository.pendingDeleteCount(): Int = pendingDeleteUris().size

fun GalleryRepository.pendingDeleteRequest(): IntentSenderRequest? {
    prepareLowResForPendingDeletes()
    val uris = pendingDeleteUris().map { Uri.parse(it) }
    if (uris.isEmpty() || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        return null
    }
    val pendingIntent = MediaStore.createDeleteRequest(context.contentResolver, uris)
    return IntentSenderRequest.Builder(pendingIntent.intentSender).build()
}

fun GalleryRepository.clearPendingDeleteTracking() {
    prefs.edit().remove("pendingDeleteUris").apply()
}

private fun GalleryRepository.uploadedUris(): Set<String> = prefs.getStringSet("uploadedUris", emptySet()) ?: emptySet()

private fun GalleryRepository.markUploaded(uri: String) {
    val next = uploadedUris().toMutableSet()
    next.add(uri)
    prefs.edit().putStringSet("uploadedUris", next).apply()
}

private fun GalleryRepository.markUploadedRemote(uri: String, remoteId: String) {
    val json = JSONObject(prefs.getString("uploadedRemoteIds", "{}") ?: "{}")
    json.put(uri, remoteId)
    prefs.edit().putString("uploadedRemoteIds", json.toString()).apply()
}

private fun GalleryRepository.uploadedRemoteId(uri: String): String? {
    val json = JSONObject(prefs.getString("uploadedRemoteIds", "{}") ?: "{}")
    return json.optString(uri).takeIf { it.isNotBlank() }
}

private fun GalleryRepository.pendingDeleteUris(): Set<String> {
    val explicit = prefs.getStringSet("pendingDeleteUris", emptySet()) ?: emptySet()
    return (uploadedUris() + explicit).filter { uriExists(it) }.toSet()
}

private fun GalleryRepository.markPendingDelete(uri: String) {
    val next = (prefs.getStringSet("pendingDeleteUris", emptySet()) ?: emptySet()).toMutableSet()
    next.add(uri)
    prefs.edit().putStringSet("pendingDeleteUris", next).apply()
}

private fun GalleryRepository.uriExists(uri: String): Boolean = runCatching {
    context.contentResolver.query(Uri.parse(uri), arrayOf(MediaStore.Images.Media._ID), null, null, null)
        ?.use { cursor -> cursor.moveToFirst() } ?: false
}.getOrDefault(false)

private fun GalleryRepository.prepareLowResForPendingDeletes() {
    if (!settings().keepLowResCopies) return
    var cloudByChecksum: Map<String, String>? = null
    pendingDeleteUris().forEach { uriString ->
        val bytes = context.contentResolver.openInputStream(Uri.parse(uriString))?.use { it.readBytes() } ?: return@forEach
        val remoteId = uploadedRemoteId(uriString)
            ?: run {
                val checksum = sha256(bytes)
                val map = cloudByChecksum ?: cloudChecksumMap().also { cloudByChecksum = it }
                map[checksum]?.also { markUploadedRemote(uriString, it) }
            }
            ?: return@forEach
        if (lowResFile(remoteId).exists()) return@forEach
        createLowResProxy(remoteId, bytes)
    }
}

private fun GalleryRepository.cloudChecksumMap(): Map<String, String> {
    val settings = settings()
    if (settings.token.isBlank()) return emptyMap()
    // Only two fields per item are wanted, but the map has to cover the whole
    // library — so it pages like the sync does rather than asking for all of it
    // in one response. A throw part-way through still yields an empty map.
    return runCatching {
        buildMap {
            forEachMediaPage(settings) { root ->
                val items = root.getJSONArray("items")
                for (index in 0 until items.length()) {
                    val item = items.getJSONObject(index)
                    val checksum = item.optString("checksum")
                    val id = item.optString("id")
                    if (checksum.isNotBlank() && id.isNotBlank()) {
                        put(checksum, id)
                    }
                }
            }
        }
    }.getOrDefault(emptyMap())
}

/* ---------- low-res local proxies for uploaded photos ---------- */

fun GalleryRepository.removeMissingLowResTracking() {
    val existing = lowResRemoteIds().filter { lowResFile(it).exists() }.toSet()
    prefs.edit().putStringSet("lowResRemoteIds", existing).apply()
}

fun GalleryRepository.deleteLowResProxy(remoteId: String) {
    lowResFile(remoteId).delete()
    val remaining = lowResRemoteIds().toMutableSet()
    remaining.remove(remoteId)
    prefs.edit().putStringSet("lowResRemoteIds", remaining).apply()
}

internal fun GalleryRepository.lowResFile(remoteId: String): File = File(File(context.filesDir, "low_res"), "${safeDriveFileName(remoteId)}.jpg")

private fun GalleryRepository.lowResRemoteIds(): Set<String> = prefs.getStringSet("lowResRemoteIds", emptySet()) ?: emptySet()

private fun GalleryRepository.createLowResProxy(remoteId: String, bytes: ByteArray) {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return
    val maxSide = maxOf(bounds.outWidth, bounds.outHeight)
    var sampleSize = 1
    while (maxSide / sampleSize > LOCAL_LOW_RES_DECODE_MAX_SIDE) {
        sampleSize *= 2
    }
    val bitmap = BitmapFactory.decodeByteArray(
        bytes,
        0,
        bytes.size,
        BitmapFactory.Options().apply { inSampleSize = sampleSize },
    ) ?: return
    val scale = LOCAL_LOW_RES_MAX_SIDE.toFloat() / maxOf(bitmap.width, bitmap.height).coerceAtLeast(1)
    val outputBitmap = if (scale < 1f) {
        Bitmap.createScaledBitmap(
            bitmap,
            (bitmap.width * scale).toInt().coerceAtLeast(1),
            (bitmap.height * scale).toInt().coerceAtLeast(1),
            true,
        )
    } else {
        bitmap
    }
    val file = lowResFile(remoteId)
    file.parentFile?.mkdirs()
    file.outputStream().use { output ->
        outputBitmap.compress(Bitmap.CompressFormat.JPEG, LOCAL_LOW_RES_JPEG_QUALITY, output)
    }
    if (outputBitmap !== bitmap) outputBitmap.recycle()
    bitmap.recycle()
    val ids = lowResRemoteIds().toMutableSet()
    ids.add(remoteId)
    prefs.edit().putStringSet("lowResRemoteIds", ids).apply()
}
