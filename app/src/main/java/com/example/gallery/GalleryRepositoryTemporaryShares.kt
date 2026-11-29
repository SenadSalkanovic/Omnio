package com.example.gallery

import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

suspend fun GalleryRepository.createTemporaryShare(items: List<TemporaryShareRef>, password: String): TemporaryShare {
    require(validTemporarySharePassword(password)) { context.getString(R.string.temp_share_password_hint) }
    require(items.size in 1..500 && items.distinct().size == items.size && items.all {
        it.kind in listOf("media", "drive") && it.id.isNotBlank() && it.id.length <= 100
    }) { context.getString(R.string.temp_share_selection_error) }
    val body = JSONObject().put("password", password).put("items", JSONArray().apply {
        items.forEach { put(JSONObject().put("kind", it.kind).put("id", it.id)) }
    }).toString().toRequestBody("application/json".toMediaType())
    val response = temporaryShareResponse(authenticatedRequest(settings(), "/api/temporary-shares").post(body).build())
    return temporaryShareFromJson(response.getJSONObject("share"))
}

suspend fun GalleryRepository.fetchTemporaryShare(id: String): TemporaryShare {
    require(id.matches(Regex("[a-f0-9]{64}")))
    val response = temporaryShareResponse(authenticatedRequest(settings(), "/api/temporary-shares/$id").get().build())
    return temporaryShareFromJson(response.getJSONObject("share")).also { require(it.id == id) }
}

suspend fun GalleryRepository.revokeTemporaryShare(id: String) {
    require(id.matches(Regex("[a-f0-9]{64}")))
    temporaryShareResponse(authenticatedRequest(settings(), "/api/temporary-shares/$id").delete().build())
}

private fun temporaryShareFromJson(item: JSONObject): TemporaryShare {
    val id = item.getString("id")
    val state = item.getString("state")
    val url = optionalUrl(item, "url")
    val expires = if (item.isNull("expiresAt")) null else item.getLong("expiresAt")
    require(id.matches(Regex("[a-f0-9]{64}")))
    require(state in listOf("preparing", "ready", "failed", "revoked", "expired"))
    if (state == "ready") require(url != null && validTemporaryShareUrl(url, BuildConfig.DEBUG) && expires != null && expires > 0)
    return TemporaryShare(id, state, if (state == "ready") url else null, expires, optionalUrl(item, "error"))
}

private suspend fun GalleryRepository.temporaryShareResponse(request: Request): JSONObject = suspendCancellableCoroutine { continuation ->
    // No redirects with account headers, and no automatic retries of a creation POST.
    val call = client.newBuilder().followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
        .build().newCall(request)
    continuation.invokeOnCancellation { call.cancel() }
    call.enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) {
            if (continuation.isActive) continuation.resumeWithException(e)
        }

        override fun onResponse(call: Call, response: Response) {
            val result = runCatching {
                response.use {
                    val body = it.body?.string().orEmpty()
                    val fallback = context.getString(R.string.temp_share_failed)
                    check(it.isSuccessful) { errorFrom(body, fallback) }
                    jsonObjectFrom(body, fallback)
                }
            }
            if (continuation.isActive) result.fold(continuation::resume, continuation::resumeWithException)
        }
    })
}
