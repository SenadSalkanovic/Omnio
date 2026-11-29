package com.example.gallery

import java.io.InputStream
import java.io.OutputStream
import java.util.Locale
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal enum class DrivePreviewKind { IMAGE, VIDEO, AUDIO, PDF, TEXT, OTHER }

internal fun drivePreviewKind(item: DriveItem): DrivePreviewKind {
    if (item.isFolder) return DrivePreviewKind.OTHER
    val mime = item.mimeType.substringBefore(';').trim().lowercase(Locale.ROOT)
    val extension = item.originalName.substringAfterLast('.', "").lowercase(Locale.ROOT)
    return when {
        mime.startsWith("image/") && mime != "image/svg+xml" -> DrivePreviewKind.IMAGE
        mime.startsWith("video/") -> DrivePreviewKind.VIDEO
        mime.startsWith("audio/") -> DrivePreviewKind.AUDIO
        mime == "application/pdf" -> DrivePreviewKind.PDF
        mime.startsWith("text/") || mime in setOf("application/json", "application/xml", "application/javascript") -> DrivePreviewKind.TEXT
        mime.isBlank() || mime == "application/octet-stream" -> when (extension) {
            "jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif", "avif" -> DrivePreviewKind.IMAGE
            "mp4", "webm", "mkv", "mov", "3gp" -> DrivePreviewKind.VIDEO
            "mp3", "m4a", "ogg", "wav", "flac", "aac" -> DrivePreviewKind.AUDIO
            "pdf" -> DrivePreviewKind.PDF
            "txt", "md", "csv", "log", "json", "xml", "html", "css", "js", "kt", "java", "py", "yaml", "yml" -> DrivePreviewKind.TEXT
            else -> DrivePreviewKind.OTHER
        }
        else -> DrivePreviewKind.OTHER
    }
}

internal suspend fun copyDrivePreview(input: InputStream, output: OutputStream, maxBytes: Long) {
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var total = 0L
    while (true) {
        currentCoroutineContext().ensureActive()
        val read = input.read(buffer)
        if (read < 0) break
        total += read
        require(total <= maxBytes) { "Preview is too large" }
        output.write(buffer, 0, read)
    }
}
