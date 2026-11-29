package com.example.gallery

import android.content.ContentValues
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.io.OutputStream
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/* Cloud media: gallery sync, favorites, delete, full-res download, sharing. */

// The sync still ends up holding the whole library, but it asks for it a page
// at a time: one response for a 30k-item library is a ~12 MB JSON string, and
// `body.string()` materialises all of it before a single item is parsed. Paging
// caps that peak at one page instead of the library.
private const val CLOUD_PAGE_SIZE = 1000

/**
 * Walks /api/media newest-first, one keyset page at a time, handing each page's
 * response object to [onPage]. Both readers of the library go through here so
 * the cursor handling exists once.
 */
internal fun GalleryRepository.forEachMediaPage(settings: GallerySettings, onPage: (JSONObject) -> Unit) {
    // Empty on the first request, then the cursor of the last item of the page.
    var cursor = ""
    while (true) {
        val paging = if (cursor.isEmpty()) "" else "&before=${URLEncoder.encode(cursor, "UTF-8")}"
        val request = authenticatedRequest(settings, "/api/media?limit=$CLOUD_PAGE_SIZE$paging").get().build()
        cursor = client.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw IllegalStateException(errorFrom(body, "Cloud sync failed"))
            val root = jsonObjectFrom(body, "Cloud sync failed")
            onPage(root)
            // null once the server has no more rows. isNull, not optString:
            // org.json hands back the string "null" for a JSON null.
            if (root.isNull("nextCursor")) "" else root.optString("nextCursor")
        }
        if (cursor.isEmpty()) break
    }
}

suspend fun GalleryRepository.fetchCloudMedia(): CloudMedia = withContext(Dispatchers.IO) {
    val settings = settings()
    if (settings.token.isBlank()) return@withContext CloudMedia(emptyList(), 0L, 0L)
    val items = mutableListOf<GalleryItem>()
    var usedBytes = 0L
    var quotaBytes = 0L
    forEachMediaPage(settings) { root ->
        val itemsJson = root.getJSONArray("items")
        for (index in 0 until itemsJson.length()) {
            val item = itemsJson.getJSONObject(index)
            val takenAt = item.optString("takenAt").takeIf { it.isNotBlank() }
            val uploadedAt = item.optString("uploadedAt")
            val remoteId = item.getString("id")
            val lowRes = lowResFile(remoteId).takeIf { it.exists() }
            if (downloadedRemoteIds().contains(remoteId)) {
                continue
            }
            items.add(
                GalleryItem(
                    id = remoteId,
                    source = if (lowRes != null) MediaSource.LOW_RES else MediaSource.CLOUD,
                    displayName = item.optString("originalName", "Photo"),
                    thumbUri = lowRes?.let { Uri.fromFile(it).toString() }
                        ?: optionalUrl(item, "thumbUrl")?.let { absoluteUrl(settings, it) }.orEmpty(),
                    fullUri = lowRes?.let { Uri.fromFile(it).toString() } ?: absoluteUrl(settings, item.getString("fileUrl")),
                    cloudFullUri = absoluteUrl(settings, item.getString("fileUrl")),
                    previewUri = optionalUrl(item, "previewUrl")?.let { absoluteUrl(settings, it) },
                    remoteId = remoteId,
                    authToken = settings.token,
                    deviceId = settings.deviceId,
                    takenAtMillis = parseIsoMillis(takenAt ?: uploadedAt),
                    favorite = item.optBoolean("favorite"),
                    sizeBytes = item.optLong("sizeBytes"),
                    isVideo = item.optString("mediaType") == "video",
                ),
            )
        }
        // Usage is the same on every page; the last one wins.
        val usage = root.optJSONObject("usage")
        usedBytes = usage?.optLong("usedBytes") ?: 0L
        quotaBytes = usage?.optLong("quotaBytes") ?: 0L
    }
    CloudMedia(items = items, usedBytes = usedBytes, quotaBytes = quotaBytes)
}

/**
 * Remote ids of the photos the server matches for [query] — by what they show,
 * by a person's name, or by file name.
 *
 * Only ids come back, not items: the gallery already holds every cloud item it
 * needs, so a set of ids is enough to filter it and avoids a second copy of the
 * item-parsing above drifting out of step with the first.
 */
suspend fun GalleryRepository.searchCloudMedia(query: String): Set<String> = withContext(Dispatchers.IO) {
    val settings = settings()
    if (settings.token.isBlank() || query.isBlank()) return@withContext emptySet()
    val encoded = URLEncoder.encode(query, "UTF-8")
    val request = authenticatedRequest(settings, "/api/media/search?q=$encoded").get().build()
    client.newCall(request).execute().use { response ->
        val body = response.body?.string().orEmpty()
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(body, "Search failed"))
        val itemsJson = jsonObjectFrom(body, "Search failed").getJSONArray("items")
        buildSet {
            for (index in 0 until itemsJson.length()) {
                add(itemsJson.getJSONObject(index).getString("id"))
            }
        }
    }
}

suspend fun GalleryRepository.toggleFavorite(id: String, favorite: Boolean): GalleryItem = withContext(Dispatchers.IO) {
    val settings = settings()
    val body = JSONObject().put("favorite", favorite).toString().toRequestBody("application/json".toMediaTypeOrNull())
    val request = authenticatedRequest(settings, "/api/media/$id").patch(body).build()
    client.newCall(request).execute().use { response ->
        val text = response.body?.string().orEmpty()
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(text, "Favorite update failed"))
        val item = jsonObjectFrom(text, "Favorite update failed").getJSONObject("item")
        GalleryItem(
            id = item.getString("id"),
            source = MediaSource.CLOUD,
            displayName = item.optString("originalName", "Photo"),
            thumbUri = optionalUrl(item, "thumbUrl")?.let { absoluteUrl(settings, it) }.orEmpty(),
            fullUri = absoluteUrl(settings, item.getString("fileUrl")),
            cloudFullUri = absoluteUrl(settings, item.getString("fileUrl")),
            previewUri = optionalUrl(item, "previewUrl")?.let { absoluteUrl(settings, it) },
            remoteId = item.getString("id"),
            authToken = settings.token,
            deviceId = settings.deviceId,
            takenAtMillis = parseIsoMillis(item.optString("takenAt").ifBlank { item.optString("uploadedAt") }),
            favorite = item.optBoolean("favorite"),
            sizeBytes = item.optLong("sizeBytes"),
            isVideo = item.optString("mediaType") == "video",
        )
    }
}

suspend fun GalleryRepository.deleteCloud(id: String) = withContext(Dispatchers.IO) {
    val settings = settings()
    val request = authenticatedRequest(settings, "/api/media/$id").delete().build()
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IllegalStateException("Cloud delete failed")
    }
}

suspend fun GalleryRepository.deleteLocal(uri: String) = withContext(Dispatchers.IO) {
    context.contentResolver.delete(Uri.parse(uri), null, null)
}

suspend fun GalleryRepository.downloadFullResolution(item: GalleryItem) = withContext(Dispatchers.IO) {
    val url = item.cloudFullUri ?: throw IllegalStateException("Original URL unavailable")
    val request = mediaRequest(item, url)
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IllegalStateException("Original download failed")
        val body = response.body ?: throw IllegalStateException("Original download failed")
        val mimeType = response.header("Content-Type")?.substringBefore(";") ?: "image/jpeg"
        saveDownloadedPhoto(item.displayName, mimeType) { output ->
            body.byteStream().use { input -> input.copyTo(output, DRIVE_DOWNLOAD_BUFFER_BYTES) }
        }
    }
    deleteLowResProxy(item.remoteId ?: item.id)
    markDownloadedRemote(item.remoteId ?: item.id)
}

suspend fun GalleryRepository.prepareShareFile(item: GalleryItem): Uri = withContext(Dispatchers.IO) {
    clearOldShareCache()
    val shareDir = File(context.cacheDir, "shared").apply { mkdirs() }
    prepareShareFile(item, shareDir, safeShareName(item.displayName))
}

suspend fun GalleryRepository.prepareShareFiles(items: List<GalleryItem>): List<Uri> = withContext(Dispatchers.IO) {
    clearOldShareCache()
    val shareDir = File(context.cacheDir, "shared").apply { mkdirs() }
    val usedNames = mutableSetOf<String>()
    items.mapIndexed { index, item ->
        prepareShareFile(item, shareDir, uniqueShareName(item.displayName, index, usedNames))
    }
}

private fun GalleryRepository.prepareShareFile(item: GalleryItem, shareDir: File, fileName: String): Uri {
    val outFile = File(shareDir, fileName)
    when (item.source) {
        MediaSource.LOCAL -> {
            context.contentResolver.openInputStream(Uri.parse(item.fullUri))?.use { input ->
                outFile.outputStream().use { output -> input.copyTo(output) }
            } ?: throw IllegalStateException("Could not prepare local share")
        }
        MediaSource.CLOUD,
        MediaSource.LOW_RES,
        -> {
            val url = item.cloudFullUri ?: throw IllegalStateException("Original URL unavailable")
            val request = mediaRequest(item, url)
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) throw IllegalStateException("Share download failed")
                val input = response.body?.byteStream() ?: throw IllegalStateException("Share download failed")
                outFile.outputStream().use { output -> input.use { it.copyTo(output, DRIVE_DOWNLOAD_BUFFER_BYTES) } }
            }
            markShareCache(outFile.absolutePath)
        }
    }
    return FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", outFile)
}

internal fun GalleryRepository.markDownloadedRemote(remoteId: String) {
    val ids = downloadedRemoteIds().toMutableSet()
    ids.add(remoteId)
    prefs.edit().putStringSet("downloadedRemoteIds", ids).apply()
}

internal fun GalleryRepository.downloadedRemoteIds(): Set<String> = prefs.getStringSet("downloadedRemoteIds", emptySet()) ?: emptySet()

private fun mediaRequest(item: GalleryItem, url: String): Request = Request.Builder()
    .url(url)
    .header("Authorization", "Bearer ${item.authToken}")
    .header("X-Device-Id", item.deviceId)
    .get()
    .build()

private fun GalleryRepository.saveDownloadedPhoto(displayName: String, mimeType: String, writeContent: (OutputStream) -> Unit) {
    val resolver = context.contentResolver
    val name = displayName.ifBlank { "Gallery_${System.currentTimeMillis()}.jpg" }
    val values = ContentValues().apply {
        put(MediaStore.Images.Media.DISPLAY_NAME, name)
        put(MediaStore.Images.Media.MIME_TYPE, mimeType)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/${context.getString(R.string.app_name)}")
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }
    }
    val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
        ?: throw IllegalStateException("Could not save original")
    try {
        resolver.openOutputStream(uri)?.use { output ->
            writeContent(output)
        } ?: throw IllegalStateException("Could not save original")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            values.clear()
            values.put(MediaStore.Images.Media.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
        }
    } catch (error: Throwable) {
        resolver.delete(uri, null, null)
        throw error
    }
}

private fun GalleryRepository.clearOldShareCache() {
    File(context.cacheDir, "shared").listFiles()?.forEach { file ->
        if (System.currentTimeMillis() - file.lastModified() > TimeUnit.HOURS.toMillis(6)) {
            file.delete()
        }
    }
}

private fun GalleryRepository.markShareCache(path: String) {
    val next = prefs.getStringSet("shareCachePaths", emptySet())?.toMutableSet() ?: mutableSetOf()
    next.add(path)
    prefs.edit().putStringSet("shareCachePaths", next).apply()
}

private fun safeShareName(name: String): String {
    val cleaned = name.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "shared_photo.jpg" }
    return if (cleaned.contains(".")) cleaned else "$cleaned.jpg"
}

private fun uniqueShareName(name: String, index: Int, usedNames: MutableSet<String>): String {
    val safeName = safeShareName(name)
    val dotIndex = safeName.lastIndexOf('.')
    val base = if (dotIndex > 0) safeName.substring(0, dotIndex) else safeName
    val extension = if (dotIndex > 0) safeName.substring(dotIndex) else ""
    var candidate = safeName
    var suffix = index + 1
    while (!usedNames.add(candidate)) {
        candidate = "${base}_$suffix$extension"
        suffix += 1
    }
    return candidate
}
