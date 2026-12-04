package com.example.gallery

import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceInputStream
import androidx.media3.datasource.DataSpec
import androidx.media3.extractor.text.DefaultSubtitleParserFactory
import androidx.media3.extractor.text.Subtitle
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.nio.ByteBuffer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONObject

private const val subtitleLimit = 2L * 1024 * 1024
internal data class EmbeddedSubtitle(val id: Int, val title: String, val language: String)

@OptIn(UnstableApi::class)
internal data class VideoSubtitle(val name: String, val timeline: Subtitle)

internal fun videoApiBase(url: String?): String? = url?.takeIf {
    val uri = Uri.parse(it)
    uri.scheme in listOf("https", "http") && it.endsWith("/file") &&
        uri.path.orEmpty().matches(Regex("/api/(media|drive)/[^/]+/file"))
}?.removeSuffix("/file")

@OptIn(UnstableApi::class)
internal suspend fun readVideoResource(factory: DataSource.Factory, url: String, post: Boolean = false): ByteArray =
    withContext(Dispatchers.IO) {
        val spec = DataSpec.Builder().setUri(url).setHttpMethod(if (post) DataSpec.HTTP_METHOD_POST else DataSpec.HTTP_METHOD_GET)
        if (post) spec.setHttpBody(byteArrayOf())
        DataSourceInputStream(factory.createDataSource(), spec.build()).use { it.readSubtitleBytes() }
    }

internal suspend fun InputStream.readSubtitleBytes(): ByteArray =
    ByteArrayOutputStream().also { copyDrivePreview(this, it, subtitleLimit) }.toByteArray()

@OptIn(UnstableApi::class)
internal suspend fun embeddedSubtitles(factory: DataSource.Factory, base: String): List<EmbeddedSubtitle> {
    val json = JSONObject(readVideoResource(factory, "$base/subtitles").toString(Charsets.UTF_8)).getJSONArray("tracks")
    return List(json.length()) { index ->
        val track = json.getJSONObject(index)
        EmbeddedSubtitle(track.getInt("id"), track.optString("title"), track.optString("language"))
    }
}

@OptIn(UnstableApi::class)
internal suspend fun drivePlaybackPreview(factory: DataSource.Factory, url: String): String {
    var status = JSONObject(readVideoResource(factory, url, post = true).toString(Charsets.UTF_8)).getString("status")
    while (status == "preparing") {
        delay(2000)
        status = JSONObject(readVideoResource(factory, url).toString(Charsets.UTF_8)).getString("status")
    }
    check(status == "ready")
    return "$url/file"
}

@OptIn(UnstableApi::class)
internal fun parseVideoSubtitle(name: String, bytes: ByteArray): VideoSubtitle {
    val mime = when (name.substringAfterLast('.').lowercase()) {
        "srt" -> MimeTypes.APPLICATION_SUBRIP
        "vtt" -> MimeTypes.TEXT_VTT
        else -> error("Unsupported subtitle format")
    }
    Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes))
    val parser = DefaultSubtitleParserFactory().create(Format.Builder().setSampleMimeType(mime).build())
    val timeline = parser.parseToLegacySubtitle(bytes, 0, bytes.size)
    check(timeline.eventTimeCount > 0)
    return VideoSubtitle(name, timeline)
}
