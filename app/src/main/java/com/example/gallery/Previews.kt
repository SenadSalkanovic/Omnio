package com.example.gallery

import android.app.Application
import android.content.res.Configuration
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.tooling.preview.Preview
import com.example.gallery.ui.theme.GalleryTheme

@Preview(name = "Dark", showBackground = true, device = "id:pixel_7", uiMode = Configuration.UI_MODE_NIGHT_YES)
@Preview(name = "Light", showBackground = true, device = "id:pixel_7", uiMode = Configuration.UI_MODE_NIGHT_NO)
internal annotation class GalleryPreview

@Composable
internal fun GalleryPreviewSurface(content: @Composable () -> Unit) {
    GalleryTheme {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background, content = content)
    }
}

// The repository behind this is lazy, so nothing touches disk/keystore until a
// callback fires — and previews never fire callbacks.
@Composable
internal fun previewViewModel() = remember { GalleryViewModel(Application()) }

private const val DAY = 86_400_000L

internal fun previewItems(count: Int = 30) = List(count) { i ->
    GalleryItem(
        id = "preview-$i",
        source = MediaSource.CLOUD,
        displayName = "IMG_${2400 + i}.jpg",
        thumbUri = "",
        fullUri = "",
        takenAtMillis = 1_753_000_000_000L - (i / 5) * DAY,
        favorite = i % 9 == 0,
        sizeBytes = 2_400_000L + i * 1_000L,
        isVideo = i % 7 == 0,
    )
}

internal fun previewState(items: List<GalleryItem> = previewItems()) = GalleryState(
    serverUrl = "https://gallery.example.com",
    username = "demo",
    token = "preview-token",
    deviceId = "preview-device",
    items = items,
    usedBytes = 2_900_000_000L,
    quotaBytes = 50_000_000_000L,
    pendingDeleteCount = 12,
)
