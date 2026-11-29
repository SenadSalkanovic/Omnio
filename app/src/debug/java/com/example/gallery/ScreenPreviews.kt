package com.example.gallery

import android.app.Application
import android.content.res.Configuration
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.tooling.preview.Preview
import com.example.gallery.ui.theme.GalleryTheme

/**
 * Android Studio previews for every screen. Debug source set only, so nothing
 * here ships. Open a file, click the split/design view on the right.
 *
 * Photos stay blank: Coil never runs in a static preview. Everything else —
 * layout, spacing, colors, strings, both themes — renders for real.
 */

@Preview(name = "Dark", showBackground = true, device = "id:pixel_7", uiMode = Configuration.UI_MODE_NIGHT_YES)
@Preview(name = "Light", showBackground = true, device = "id:pixel_7", uiMode = Configuration.UI_MODE_NIGHT_NO)
private annotation class ScreenPreview

@Composable
private fun Shell(content: @Composable () -> Unit) {
    GalleryTheme {
        Surface(color = MaterialTheme.colorScheme.background, content = content)
    }
}

// The repository behind this is lazy, so nothing touches disk/keystore until a
// callback fires — and previews never fire callbacks.
@Composable
private fun previewViewModel() = remember { GalleryViewModel(Application()) }

private const val DAY = 86_400_000L

private fun previewItems(count: Int = 30) = List(count) { i ->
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

private fun previewState(items: List<GalleryItem> = previewItems()) = GalleryState(
    serverUrl = "https://gallery.example.com",
    username = "senad",
    token = "preview-token",
    deviceId = "preview-device",
    items = items,
    usedBytes = 2_900_000_000L,
    quotaBytes = 50_000_000_000L,
    pendingDeleteCount = 12,
)

@ScreenPreview
@Composable
private fun GalleryScreenPreview() = Shell {
    GalleryScreen(previewState(), previewViewModel())
}

@ScreenPreview
@Composable
private fun GalleryScreenSelectionPreview() = Shell {
    val items = previewItems()
    GalleryScreen(
        previewState(items).copy(
            selectionMode = true,
            selectedKeys = setOf(items[1].id, items[4].id, items[5].id),
        ),
        previewViewModel(),
    )
}

@ScreenPreview
@Composable
private fun ViewerScreenPreview() = Shell {
    val items = previewItems()
    ViewerScreen(
        items = items,
        selected = items[3],
        onBack = {},
        onSelect = {},
        onDownloadFullRes = {},
        onShare = {},
        onFavorite = {},
        onDelete = {},
    )
}

@ScreenPreview
@Composable
private fun LoginScreenPreview() = Shell {
    LoginScreen(previewState().copy(token = "", username = ""), previewViewModel())
}

@ScreenPreview
@Composable
private fun SettingsScreenPreview() = Shell {
    SettingsScreen(
        state = previewState().copy(autoUpload = true, tab = GalleryTab.Menu),
        viewModel = previewViewModel(),
        onDeleteUploadedLocalCopies = {},
    )
}

@ScreenPreview
@Composable
private fun DriveScreenPreview() = Shell {
    val folder = DriveItem(
        id = "f1",
        parentId = null,
        isFolder = true,
        originalName = "Dokumenti",
        mimeType = "",
        sizeBytes = 0L,
        uploadedAtMillis = 1_752_000_000_000L,
        fileUrl = null,
        authToken = "",
        deviceId = "",
    )
    DriveScreen(
        state = previewState().copy(
            tab = GalleryTab.Drive,
            driveItems = listOf(
                folder,
                folder.copy(id = "f2", isFolder = false, originalName = "pogodba.pdf", mimeType = "application/pdf", sizeBytes = 812_000L),
                folder.copy(id = "f3", isFolder = false, originalName = "racun.jpg", mimeType = "image/jpeg", sizeBytes = 2_100_000L),
                folder.copy(id = "f4", isFolder = false, originalName = "posnetek.mp4", mimeType = "video/mp4", sizeBytes = 48_000_000L),
            ),
        ),
        viewModel = previewViewModel(),
        onPickFiles = {},
    )
}

@ScreenPreview
@Composable
private fun AlbumsScreenPreview() = Shell {
    AlbumsScreen(
        previewState().copy(
            tab = GalleryTab.Albums,
            albums = listOf(
                Album("a1", "Poroka 2025", "https://gallery.example.com/s/abc", true, 214, 6, 3),
                Album("a2", "Morje", "https://gallery.example.com/s/def", false, 58, 2, 0),
            ),
        ),
        previewViewModel(),
    )
}

@ScreenPreview
@Composable
private fun AlbumDetailPreview() = Shell {
    val album = Album("a1", "Poroka 2025", "https://gallery.example.com/s/abc", true, 3, 2, 1)
    AlbumsScreen(
        previewState().copy(
            tab = GalleryTab.Albums,
            currentAlbum = AlbumDetail(
                album = album,
                contributors = listOf(
                    AlbumContributor("c1", "Ana", "approved", "Pixel 8"),
                    AlbumContributor("c2", "Marko", "pending", "iPhone 15"),
                ),
                items = List(6) {
                    AlbumItem(
                        id = "ai$it",
                        uploaderName = if (it % 2 == 0) "Ana" else "Marko",
                        mediaType = if (it == 4) "video" else "photo",
                        originalName = "album_$it.jpg",
                        thumbUri = null,
                        fullUri = "",
                        authToken = "",
                        deviceId = "",
                    )
                },
            ),
        ),
        previewViewModel(),
    )
}

@ScreenPreview
@Composable
private fun SwipeReviewScreenPreview() = Shell {
    val items = previewItems(8)
    SwipeReviewScreen(
        previewState(items).copy(tab = GalleryTab.Swipe, swipeQueue = items, swipeIndex = 2),
        previewViewModel(),
    )
}

@Preview(showBackground = true, uiMode = Configuration.UI_MODE_NIGHT_YES)
@Composable
private fun GalleryBottomBarPreview() = Shell {
    GalleryBottomBar(GalleryTab.Pictures) {}
}
