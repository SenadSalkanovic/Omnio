package com.example.gallery

import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.FileProvider
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/* Drive: folder listing, chunked resumable transfers, preview, background work. */

private const val DRIVE_DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024L
private const val DRIVE_PREVIEW_MAX_BYTES = 100 * 1024 * 1024L
private const val DOWNLOAD_PROGRESS_MIN_BYTES = 2 * 1024 * 1024L
private const val DOWNLOAD_PROGRESS_MIN_MS = 2_000L

suspend fun GalleryRepository.fetchDriveItems(parentId: String? = null): DriveListing = withContext(Dispatchers.IO) {
    val settings = settings()
    if (settings.token.isBlank()) return@withContext DriveListing(emptyList(), emptyList())
    val path = if (parentId.isNullOrBlank()) "/api/drive" else "/api/drive?parentId=$parentId"
    val request = authenticatedRequest(settings, path).get().build()
    client.newCall(request).execute().use { response ->
        val body = response.body?.string().orEmpty()
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(body, "Drive sync failed"))
        val root = jsonObjectFrom(body, "Drive sync failed")
        val itemsJson = root.getJSONArray("items")
        val pathJson = root.optJSONArray("path")
        val items = buildList {
            for (index in 0 until itemsJson.length()) {
                add(driveItemFromJson(settings, itemsJson.getJSONObject(index)))
            }
        }
        val drivePath = buildList {
            if (pathJson != null) {
                for (index in 0 until pathJson.length()) {
                    add(driveItemFromJson(settings, pathJson.getJSONObject(index)))
                }
            }
        }
        DriveListing(items, drivePath)
    }
}

private fun driveItemFromJson(settings: GallerySettings, item: JSONObject): DriveItem {
    val fileUrl = item.optString("fileUrl", "").takeIf { it.isNotBlank() }
    return DriveItem(
        id = item.getString("id"),
        parentId = item.optString("parentId", "").takeIf { it.isNotBlank() },
        isFolder = item.optBoolean("isFolder", false),
        originalName = item.optString("originalName", "File"),
        mimeType = item.optString("mimeType", "application/octet-stream"),
        sizeBytes = item.optLong("sizeBytes"),
        uploadedAtMillis = parseIsoMillis(item.optString("uploadedAt")),
        fileUrl = fileUrl?.let { absoluteUrl(settings, it) },
        authToken = settings.token,
        deviceId = settings.deviceId,
    )
}

suspend fun GalleryRepository.createDriveFolder(name: String, parentId: String?) = withContext(Dispatchers.IO) {
    val body = JSONObject()
        .put("name", name)
        .put("parentId", parentId)
        .toString()
        .toRequestBody("application/json".toMediaTypeOrNull())
    val request = authenticatedRequest(settings(), "/api/drive/folders").post(body).build()
    client.newCall(request).execute().use { response ->
        val text = response.body?.string().orEmpty()
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(text, "Folder failed"))
    }
}

suspend fun GalleryRepository.uploadDriveFileChunked(
    uri: Uri,
    parentId: String?,
    onProgress: (DriveUploadProgress) -> Unit,
    shouldPause: () -> Boolean,
    isCanceled: () -> Boolean,
) = withContext(Dispatchers.IO) {
    val settings = settings()
    val name = displayName(uri)
    val mimeType = context.contentResolver.getType(uri) ?: "application/octet-stream"
    val size = fileSize(uri)
    if (size <= 0L) throw IllegalStateException("Could not read file size")
    onProgress(DriveUploadProgress(name, 0L, size))
    val sessionBody = JSONObject()
        .put("originalName", name)
        .put("mimeType", mimeType)
        .put("sizeBytes", size)
        .put("parentId", parentId)
        .toString()
        .toRequestBody("application/json".toMediaTypeOrNull())
    val sessionRequest = authenticatedRequest(settings, "/api/drive/uploads").post(sessionBody).build()
    val session = client.newCall(sessionRequest).execute().use { response ->
        val text = response.body?.string().orEmpty()
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(text, "Drive upload failed"))
        jsonObjectFrom(text, "Drive upload failed")
    }
    val uploadId = session.getString("uploadId")
    val chunkSize = session.optInt("chunkSize", 4 * 1024 * 1024).coerceAtLeast(256 * 1024)
    val digest = MessageDigest.getInstance("SHA-256")
    var uploaded = 0L
    try {
        context.contentResolver.openInputStream(uri)?.use { input ->
            val buffer = ByteArray(chunkSize)
            while (uploaded < size) {
                while (shouldPause()) {
                    if (isCanceled()) throw IllegalStateException("Upload canceled")
                    onProgress(DriveUploadProgress(name, uploaded, size))
                    delay(500)
                }
                if (isCanceled()) throw IllegalStateException("Upload canceled")
                val read = input.read(buffer)
                if (read <= 0) break
                digest.update(buffer, 0, read)
                val chunkRequest = authenticatedRequest(settings, "/api/drive/uploads/$uploadId/chunk")
                    .header("X-Chunk-Offset", uploaded.toString())
                    .put(buffer.copyOf(read).toRequestBody("application/octet-stream".toMediaTypeOrNull()))
                    .build()
                client.newCall(chunkRequest).execute().use { response ->
                    val text = response.body?.string().orEmpty()
                    if (response.code == 409) {
                        val expectedOffset = jsonObjectFrom(text, "Drive upload failed").optLong("expectedOffset", -1L)
                        if (expectedOffset == uploaded + read) {
                            uploaded = expectedOffset
                        } else {
                            throw IllegalStateException(errorFrom(text, "Drive upload failed"))
                        }
                    } else {
                        if (!response.isSuccessful) throw IllegalStateException(errorFrom(text, "Drive upload failed"))
                        val uploadedBytes = jsonObjectFrom(text, "Drive upload failed").optLong("uploadedBytes", uploaded + read)
                        uploaded = uploadedBytes.coerceAtLeast(uploaded + read)
                    }
                }
                // Pacing happens on the server (shared transfer budget); TCP
                // backpressure slows this loop when the server throttles.
                onProgress(DriveUploadProgress(name, uploaded, size))
            }
        } ?: throw IllegalStateException("Could not read file")
        if (uploaded != size) throw IllegalStateException("Drive upload failed")
        val checksum = digest.digest().joinToString("") { "%02x".format(it) }
        val completeBody = JSONObject()
            .put("checksum", checksum)
            .toString()
            .toRequestBody("application/json".toMediaTypeOrNull())
        val completeRequest = authenticatedRequest(settings, "/api/drive/uploads/$uploadId/complete").post(completeBody).build()
        client.newCall(completeRequest).execute().use { response ->
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw IllegalStateException(errorFrom(text, "Drive upload failed"))
        }
    } catch (error: Throwable) {
        val cancelRequest = authenticatedRequest(settings, "/api/drive/uploads/$uploadId").delete().build()
        runCatching { client.newCall(cancelRequest).execute().close() }
        throw error
    }
}

suspend fun GalleryRepository.downloadDriveItemChunked(
    item: DriveItem,
    onProgress: (DriveUploadProgress) -> Unit,
    isCanceled: () -> Boolean,
) = withContext(Dispatchers.IO) {
    val fileUrl = item.fileUrl ?: throw IllegalStateException("File URL unavailable")
    val size = item.sizeBytes
    if (size <= 0L) throw IllegalStateException("Could not read file size")
    val outputUri = createPendingDownloadFile(item.originalName, item.mimeType)
    var downloaded = 0L
    var lastProgressBytes = 0L
    var lastProgressAt = 0L
    try {
        context.contentResolver.openOutputStream(outputUri)?.use { output ->
            val buffer = ByteArray(DRIVE_DOWNLOAD_BUFFER_BYTES)
            while (downloaded < size) {
                if (isCanceled()) throw IllegalStateException("Download canceled")
                val end = (downloaded + DRIVE_DOWNLOAD_CHUNK_BYTES - 1L).coerceAtMost(size - 1L)
                val request = Request.Builder()
                    .url(fileUrl)
                    .header("Authorization", "Bearer ${item.authToken}")
                    .header("X-Device-Id", item.deviceId)
                    .header("Range", "bytes=$downloaded-$end")
                    .get()
                    .build()
                client.newCall(request).execute().use { response ->
                    if (response.code != 206 && !(downloaded == 0L && response.isSuccessful)) {
                        throw IllegalStateException("Drive download failed")
                    }
                    val input = response.body?.byteStream() ?: throw IllegalStateException("Drive download failed")
                    while (true) {
                        if (isCanceled()) throw IllegalStateException("Download canceled")
                        val read = input.read(buffer)
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                        downloaded += read
                        val now = System.currentTimeMillis()
                        if (
                            downloaded >= size ||
                            (
                                downloaded - lastProgressBytes >= DOWNLOAD_PROGRESS_MIN_BYTES &&
                                    now - lastProgressAt >= DOWNLOAD_PROGRESS_MIN_MS
                                )
                        ) {
                            lastProgressBytes = downloaded
                            lastProgressAt = now
                            onProgress(DriveUploadProgress(item.originalName, downloaded.coerceAtMost(size), size))
                        }
                    }
                }
            }
        } ?: throw IllegalStateException("Could not save file")
        if (downloaded < size) throw IllegalStateException("Drive download failed")
        finishPendingDownloadFile(outputUri)
    } catch (error: Throwable) {
        deletePendingDownloadFile(outputUri)
        throw error
    }
}

suspend fun GalleryRepository.prepareDrivePreview(item: DriveItem): File = withContext(Dispatchers.IO) {
    val fileUrl = item.fileUrl ?: throw IllegalStateException("Preview unavailable")
    require(item.sizeBytes <= DRIVE_PREVIEW_MAX_BYTES) { context.getString(R.string.preview_too_large) }
    val previewDir = File(context.cacheDir, "preview").apply { mkdirs() }
    previewDir.listFiles()?.forEach { file ->
        if (System.currentTimeMillis() - file.lastModified() > TimeUnit.HOURS.toMillis(6)) file.delete()
    }
    val outFile = File.createTempFile("drive-", "-" + safeDriveFileName(item.originalName).takeLast(100), previewDir)
    try {
        val request = Request.Builder()
            .url(fileUrl)
            .header("Authorization", "Bearer ${item.authToken}")
            .header("X-Device-Id", item.deviceId)
            .get()
            .build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw IllegalStateException("Preview failed")
            val body = response.body ?: throw IllegalStateException("Preview failed")
            require(body.contentLength() <= DRIVE_PREVIEW_MAX_BYTES) { context.getString(R.string.preview_too_large) }
            body.byteStream().use { input ->
                outFile.outputStream().use { output -> copyDrivePreview(input, output, DRIVE_PREVIEW_MAX_BYTES) }
            }
        }
        outFile
    } catch (error: Throwable) {
        outFile.delete()
        throw error
    }
}

suspend fun GalleryRepository.openDrivePreview(item: DriveItem) {
    val outFile = prepareDrivePreview(item)
    withContext(Dispatchers.Main) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", outFile)
        val mime = item.mimeType.takeUnless { it.isBlank() || it == "application/octet-stream" }
            ?: android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(item.originalName.substringAfterLast('.', "").lowercase())
            ?: "application/octet-stream"
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, mime)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(intent) }
            .getOrElse { throw IllegalStateException("No preview app installed") }
    }
}

suspend fun GalleryRepository.deleteDriveItem(id: String) = withContext(Dispatchers.IO) {
    val settings = settings()
    val request = authenticatedRequest(settings, "/api/drive/$id").delete().build()
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IllegalStateException("Drive delete failed")
    }
}

fun GalleryRepository.enqueueDriveUploads(uris: List<Uri>, parentId: String?) {
    val constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .build()
    uris.forEach { uri ->
        val request = OneTimeWorkRequestBuilder<DriveUploadWorker>()
            .setConstraints(constraints)
            .setInputData(workDataOf("uri" to uri.toString(), "parentId" to (parentId ?: "")))
            .addTag(DRIVE_UPLOAD_WORK_TAG)
            .build()
        WorkManager.getInstance(context).enqueue(request)
    }
}

fun GalleryRepository.enqueueDriveDownload(item: DriveItem) {
    val fileUrl = item.fileUrl ?: return
    val constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .setRequiresBatteryNotLow(true)
        .setRequiresStorageNotLow(true)
        .build()
    val request = OneTimeWorkRequestBuilder<DriveDownloadWorker>()
        .setConstraints(constraints)
        .setInputData(
            workDataOf(
                "id" to item.id,
                "name" to item.originalName,
                "mimeType" to item.mimeType,
                "sizeBytes" to item.sizeBytes,
                "fileUrl" to fileUrl,
            ),
        )
        .addTag(DRIVE_DOWNLOAD_WORK_TAG)
        .build()
    WorkManager.getInstance(context).enqueueUniqueWork(
        DRIVE_DOWNLOAD_UNIQUE_WORK_NAME,
        ExistingWorkPolicy.KEEP,
        request,
    )
}

private fun GalleryRepository.createPendingDownloadFile(displayName: String, mimeType: String): Uri {
    val resolver = context.contentResolver
    val name = displayName.ifBlank { "Gallery_${System.currentTimeMillis()}" }
    val values = ContentValues().apply {
        put(MediaStore.Downloads.DISPLAY_NAME, name)
        put(MediaStore.Downloads.MIME_TYPE, mimeType)
        put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/Gallery Drive")
        put(MediaStore.Downloads.IS_PENDING, 1)
    }
    return resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: throw IllegalStateException("Could not save file")
}

private fun GalleryRepository.finishPendingDownloadFile(uri: Uri) {
    val values = ContentValues()
    values.put(MediaStore.Downloads.IS_PENDING, 0)
    context.contentResolver.update(uri, values, null, null)
}

private fun GalleryRepository.deletePendingDownloadFile(uri: Uri) {
    context.contentResolver.delete(uri, null, null)
}
