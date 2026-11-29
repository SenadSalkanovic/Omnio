package com.example.gallery

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

/* Shared albums, owner side: listing, detail, contributor decisions, join window. */

private fun albumFromJson(settings: GallerySettings, item: JSONObject): Album {
    val sharePath = item.optString("sharePath")
    return Album(
        id = item.getString("id"),
        name = item.optString("name", "Album"),
        shareLink = if (sharePath.isNotBlank()) "${settings.serverUrl.trimEnd('/')}$sharePath" else "",
        joinOpen = item.optBoolean("joinOpen"),
        itemCount = item.optInt("itemCount"),
        contributorCount = item.optInt("contributorCount"),
        pendingCount = item.optInt("pendingCount"),
    )
}

suspend fun GalleryRepository.fetchAlbums(): List<Album> = withContext(Dispatchers.IO) {
    val settings = settings()
    if (settings.token.isBlank()) return@withContext emptyList()
    val request = authenticatedRequest(settings, "/api/albums").get().build()
    client.newCall(request).execute().use { response ->
        val body = response.body?.string().orEmpty()
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(body, "Albums failed"))
        val arr = jsonObjectFrom(body, "Albums failed").getJSONArray("albums")
        buildList { for (i in 0 until arr.length()) add(albumFromJson(settings, arr.getJSONObject(i))) }
    }
}

suspend fun GalleryRepository.fetchAlbumDetail(id: String): AlbumDetail = withContext(Dispatchers.IO) {
    val settings = settings()
    val request = authenticatedRequest(settings, "/api/albums/$id").get().build()
    client.newCall(request).execute().use { response ->
        val body = response.body?.string().orEmpty()
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(body, "Album failed"))
        val root = jsonObjectFrom(body, "Album failed")
        val album = albumFromJson(settings, root.getJSONObject("album"))
        val cArr = root.getJSONArray("contributors")
        val contributors = buildList {
            for (i in 0 until cArr.length()) {
                val c = cArr.getJSONObject(i)
                add(AlbumContributor(c.getString("id"), c.optString("name", "Guest"), c.optString("status", "pending"), c.optString("deviceInfo", "")))
            }
        }
        val iArr = root.getJSONArray("items")
        val items = buildList {
            for (i in 0 until iArr.length()) {
                val obj = iArr.getJSONObject(i)
                val itemId = obj.getString("id")
                val hasThumb = optionalUrl(obj, "thumbUrl") != null
                add(
                    AlbumItem(
                        id = itemId,
                        uploaderName = obj.optString("uploaderName", ""),
                        mediaType = obj.optString("mediaType", "photo"),
                        originalName = obj.optString("originalName", "Photo"),
                        // Owner-scoped media routes (contributor routes need a share token).
                        thumbUri = if (hasThumb) absoluteUrl(settings, "/api/albums/$id/items/$itemId/thumb") else null,
                        fullUri = absoluteUrl(settings, "/api/albums/$id/items/$itemId/file"),
                        previewUri = optionalUrl(obj, "previewUrl")
                            ?.let { absoluteUrl(settings, "/api/albums/$id/items/$itemId/preview") },
                        authToken = settings.token,
                        deviceId = settings.deviceId,
                    ),
                )
            }
        }
        AlbumDetail(album, contributors, items)
    }
}

suspend fun GalleryRepository.createAlbum(name: String) = withContext(Dispatchers.IO) {
    val body = JSONObject().put("name", name).toString().toRequestBody("application/json".toMediaTypeOrNull())
    val request = authenticatedRequest(settings(), "/api/albums").post(body).build()
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(response.body?.string().orEmpty(), "Create failed"))
    }
}

suspend fun GalleryRepository.decideContributor(albumId: String, contributorId: String, action: String) = withContext(Dispatchers.IO) {
    val request = authenticatedRequest(settings(), "/api/albums/$albumId/contributors/$contributorId/$action")
        .post(ByteArray(0).toRequestBody(null)).build()
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(response.body?.string().orEmpty(), "Action failed"))
    }
}

suspend fun GalleryRepository.setAlbumJoining(albumId: String, open: Boolean) = withContext(Dispatchers.IO) {
    val body = JSONObject().put("open", open).toString().toRequestBody("application/json".toMediaTypeOrNull())
    val request = authenticatedRequest(settings(), "/api/albums/$albumId/joining").post(body).build()
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(response.body?.string().orEmpty(), "Joining failed"))
    }
}

suspend fun GalleryRepository.deleteAlbum(albumId: String) = withContext(Dispatchers.IO) {
    val request = authenticatedRequest(settings(), "/api/albums/$albumId").delete().build()
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw IllegalStateException(errorFrom(response.body?.string().orEmpty(), "Delete failed"))
    }
}
