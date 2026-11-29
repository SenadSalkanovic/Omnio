package com.example.gallery

import java.net.URI

data class TemporaryShareRef(val kind: String, val id: String)

data class TemporaryShare(
    val id: String,
    val state: String,
    val url: String? = null,
    val expiresAtMillis: Long? = null,
    val error: String? = null,
)

data class TemporaryShareDialogState(
    val items: List<TemporaryShareRef>,
    val share: TemporaryShare? = null,
    val busy: Boolean = false,
    val revoking: Boolean = false,
    val error: String? = null,
    val visible: Boolean = true,
)

fun validTemporarySharePassword(password: String): Boolean =
    password.codePointCount(0, password.length) >= 12 && password.toByteArray(Charsets.UTF_8).size <= 72

fun temporaryShareMediaRefs(items: List<GalleryItem>): List<TemporaryShareRef>? {
    if (items.any { it.source == MediaSource.LOCAL }) return null
    return items.map { TemporaryShareRef("media", it.remoteId ?: it.id) }.distinct()
}

fun temporaryShareDriveRefs(items: List<DriveItem>): List<TemporaryShareRef>? {
    if (items.any { it.isFolder }) return null
    return items.map { TemporaryShareRef("drive", it.id) }.distinct()
}

fun validTemporaryShareUrl(value: String, allowHttp: Boolean = false): Boolean = runCatching {
    val uri = URI(value)
    (uri.scheme == "https" || allowHttp && uri.scheme == "http") &&
        !uri.host.isNullOrBlank() && uri.userInfo == null && uri.rawQuery == null &&
        uri.path in listOf("", "/") && uri.fragment?.matches(Regex("[A-Za-z0-9_-]{43}")) == true
}.getOrDefault(false)
