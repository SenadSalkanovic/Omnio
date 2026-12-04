package com.example.gallery

import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val TEXT_PREVIEW_BYTES = 256 * 1024

@GalleryPreview
@Composable
private fun DriveFilePreview() = GalleryPreviewSurface {
    DrivePreviewDialog(
        item = DriveItem("preview", null, false, "backup.zip", "application/zip", 92_000_000L, 0L, null, "", ""),
        viewModel = previewViewModel(),
        onDismiss = {},
    )
}

@Composable
fun DrivePreviewDialog(item: DriveItem, viewModel: GalleryViewModel, onDismiss: () -> Unit) {
    val kind = remember(item) { drivePreviewKind(item) }
    var retry by remember { mutableStateOf(0) }
    var mediaFailed by remember(item.id, retry) { mutableStateOf(false) }
    val document = kind == DrivePreviewKind.PDF || kind == DrivePreviewKind.TEXT
    val loaded by produceState<Result<File>?>(null, item.id, retry) {
        value = null
        if (document) {
            value = try {
                Result.success(viewModel.prepareDrivePreview(item))
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                Result.failure(error)
            }
        }
    }
    val file = loaded?.getOrNull()
    DisposableEffect(file) { onDispose { file?.delete() } }
    val media = remember(item) {
        GalleryItem(
            id = item.id, source = MediaSource.CLOUD, displayName = item.originalName,
            thumbUri = item.fileUrl.orEmpty(), fullUri = item.fileUrl.orEmpty(),
            cloudFullUri = item.fileUrl, authToken = item.authToken, deviceId = item.deviceId,
            takenAtMillis = item.uploadedAtMillis, isVideo = kind == DrivePreviewKind.VIDEO,
        )
    }
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).systemBarsPadding()) {
            ScreenHeader(
                eyebrow = stringResource(R.string.preview_title),
                title = item.originalName,
                onBack = onDismiss,
            )
            Box(Modifier.weight(1f).fillMaxWidth().clipToBounds(), contentAlignment = Alignment.Center) {
                when {
                    mediaFailed || loaded?.isFailure == true -> Column(Modifier.padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(stringResource(R.string.preview_failed))
                        GhostButton(stringResource(R.string.preview_retry), { retry++ })
                    }
                    kind == DrivePreviewKind.IMAGE -> ZoomableImage(media, Modifier.fillMaxSize(), onError = { mediaFailed = true })
                    kind == DrivePreviewKind.VIDEO || kind == DrivePreviewKind.AUDIO -> VideoPlayer(media, playing = true, modifier = Modifier.fillMaxSize(), onError = { mediaFailed = true })
                    document && loaded == null -> Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        CircularProgressIndicator(Modifier.size(32.dp))
                        Text(stringResource(R.string.preview_loading))
                    }
                    kind == DrivePreviewKind.PDF && file != null -> PdfPreview(file, item.id)
                    kind == DrivePreviewKind.TEXT && file != null -> TextPreview(file)
                    else -> Text(stringResource(R.string.preview_unavailable), modifier = Modifier.padding(24.dp))
                }
            }
            Hairline()
            Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SolidButton(stringResource(R.string.action_get), { viewModel.downloadDriveFile(item) }, Modifier.fillMaxWidth())
                GhostButton(stringResource(R.string.preview_open_with), { viewModel.previewDriveFile(item) }, Modifier.fillMaxWidth())
            }
        }
    }
}

@Composable
private fun PdfPreview(file: File, itemId: String) {
    var page by rememberSaveable(itemId) { mutableStateOf(0) }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val width = with(LocalDensity.current) { maxWidth.roundToPx().coerceIn(1, 1440) }
        val result by produceState<Result<Pair<Bitmap, Int>>?>(null, file, page, width) {
            value = null
            value = try {
                Result.success(withContext(Dispatchers.IO) {
                    ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { descriptor ->
                        PdfRenderer(descriptor).use { renderer ->
                            renderer.openPage(page.coerceIn(0, renderer.pageCount - 1)).use { pdfPage ->
                                val scale = minOf(width.toFloat() / pdfPage.width, 4096f / pdfPage.height)
                                val bitmap = Bitmap.createBitmap(
                                    (pdfPage.width * scale).toInt().coerceAtLeast(1),
                                    (pdfPage.height * scale).toInt().coerceAtLeast(1),
                                    Bitmap.Config.ARGB_8888,
                                )
                                bitmap.eraseColor(android.graphics.Color.WHITE)
                                pdfPage.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                                bitmap to renderer.pageCount
                            }
                        }
                    }
                })
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                Result.failure(error)
            }
        }
        val rendered = result?.getOrNull()
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.weight(1f).fillMaxWidth().clipToBounds(), contentAlignment = Alignment.Center) {
                when {
                    result == null -> CircularProgressIndicator()
                    rendered == null -> Text(stringResource(R.string.preview_failed), modifier = Modifier.padding(24.dp))
                    else -> {
                        var scale by remember(page, width) { mutableStateOf(1f) }
                        var offset by remember(page, width) { mutableStateOf(Offset.Zero) }
                        val transform = rememberTransformableState { zoom, pan, _ ->
                            scale = (scale * zoom).coerceIn(1f, 5f)
                            val limit = width * (scale - 1f) / 2f
                            offset = Offset((offset.x + pan.x).coerceIn(-limit, limit), (offset.y + pan.y).coerceIn(-limit, limit))
                        }
                        Image(
                            bitmap = rendered.first.asImageBitmap(),
                            contentDescription = stringResource(R.string.preview_page, page + 1, rendered.second),
                            contentScale = ContentScale.Fit,
                            modifier = Modifier.fillMaxSize().graphicsLayer {
                                scaleX = scale; scaleY = scale
                                translationX = offset.x; translationY = offset.y
                            }.transformable(transform),
                        )
                    }
                }
            }
            if (rendered != null) {
                Column(Modifier.fillMaxWidth().padding(8.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(stringResource(R.string.preview_page, page + 1, rendered.second), style = MaterialTheme.typography.bodyMedium)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        GhostButton(stringResource(R.string.preview_previous), { page-- }, Modifier.weight(1f), enabled = page > 0)
                        GhostButton(stringResource(R.string.preview_next), { page++ }, Modifier.weight(1f), enabled = page + 1 < rendered.second)
                    }
                }
            }
        }
    }
}

@Composable
private fun TextPreview(file: File) {
    val result by produceState<Result<Pair<String, Boolean>>?>(null, file) {
        value = try {
            Result.success(withContext(Dispatchers.IO) {
                file.inputStream().use { input ->
                    val bytes = ByteArray(TEXT_PREVIEW_BYTES + 1)
                    var count = 0
                    while (count < bytes.size) {
                        val read = input.read(bytes, count, bytes.size - count)
                        if (read < 0) break
                        count += read
                    }
                    // shortcut: text previews use UTF-8, add charset detection if UTF-16 files are needed.
                    String(bytes, 0, count.coerceAtMost(TEXT_PREVIEW_BYTES), Charsets.UTF_8) to (count > TEXT_PREVIEW_BYTES)
                }
            })
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            Result.failure(error)
        }
    }
    val text = result?.getOrNull()
    when {
        result == null -> CircularProgressIndicator()
        text == null -> Text(stringResource(R.string.preview_failed), modifier = Modifier.padding(24.dp))
        else -> Column(Modifier.fillMaxSize().padding(20.dp)) {
            if (text.second) Text(stringResource(R.string.preview_text_limit), style = MaterialTheme.typography.bodySmall)
            SelectionContainer(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                Text(
                    text.first.ifEmpty { stringResource(R.string.preview_empty) },
                    fontFamily = FontFamily.Monospace,
                    style = MaterialTheme.typography.bodyLarge,
                )
            }
        }
    }
}
