package com.example.gallery

import android.app.Application
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.tooling.preview.Preview
import com.example.gallery.ui.theme.GalleryTheme
import com.example.gallery.ui.theme.ThemeMode

// The screens render from `state` and only touch the ViewModel from callbacks,
// so a bare Application is enough — the repository behind it stays untouched.
private val previewViewModel by lazy { GalleryViewModel(Application()) }

private const val DAY = 86_400_000L
private const val NOW = 1_785_000_000_000L

private val previewItems = List(18) { i ->
    GalleryItem(
        id = "item-$i",
        source = if (i % 3 == 0) MediaSource.CLOUD else MediaSource.LOCAL,
        displayName = "IMG_${2000 + i}.jpg",
        thumbUri = "",
        fullUri = "",
        remoteId = "r$i",
        takenAtMillis = NOW - i / 6 * DAY,
        favorite = i % 7 == 0,
        sizeBytes = 2_400_000L + i * 90_000L,
        isVideo = i % 5 == 4,
    )
}

private val previewAlbums = listOf(
    Album("a1", "Ljetovanje 2026", "https://gallery.local/s/abc", true, 128, 4, 2),
    Album("a2", "Rođendan", "https://gallery.local/s/def", false, 42, 2, 0),
)

private val previewDriveItems = listOf(
    DriveItem("d1", null, true, "Dokumenti", "", 0, NOW, null, "", ""),
    DriveItem("d2", null, false, "racun.pdf", "application/pdf", 184_000, NOW - DAY, null, "", ""),
    DriveItem("d3", null, false, "backup.zip", "application/zip", 92_000_000, NOW - 3 * DAY, null, "", ""),
)

private val previewState = GalleryState(
    serverUrl = "https://gallery.example.com",
    username = "senad",
    token = "preview-token",
    items = previewItems,
    driveItems = previewDriveItems,
    albums = previewAlbums,
    swipeQueue = previewItems,
    usedBytes = 14_200_000_000L,
    quotaBytes = 50_000_000_000L,
    pendingDeleteCount = 3,
)

@Composable
private fun PreviewShell(content: @Composable () -> Unit) {
    GalleryTheme(ThemeMode.DARK) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { content() }
    }
}

@Preview(name = "Login", showBackground = true, device = "id:pixel_7")
@Composable
private fun LoginScreenPreview() = PreviewShell {
    LoginScreen(previewState.copy(token = ""), previewViewModel)
}

@Preview(name = "Gallery", showBackground = true, device = "id:pixel_7")
@Composable
private fun GalleryScreenPreview() = PreviewShell {
    GalleryScreen(previewState, previewViewModel)
}

@Preview(name = "Gallery – light", showBackground = true, device = "id:pixel_7")
@Composable
private fun GalleryScreenLightPreview() = GalleryTheme(ThemeMode.LIGHT) {
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        GalleryScreen(previewState, previewViewModel)
    }
}

@Preview(name = "Settings", showBackground = true, device = "id:pixel_7")
@Composable
private fun SettingsScreenPreview() = PreviewShell {
    SettingsScreen(previewState, previewViewModel, onDeleteUploadedLocalCopies = {})
}

@Preview(name = "Albums", showBackground = true, device = "id:pixel_7")
@Composable
private fun AlbumsScreenPreview() = PreviewShell {
    AlbumsScreen(previewState, previewViewModel)
}

@Preview(name = "Drive", showBackground = true, device = "id:pixel_7")
@Composable
private fun DriveScreenPreview() = PreviewShell {
    DriveScreen(previewState, previewViewModel, onPickFiles = {})
}

@Preview(name = "Swipe review", showBackground = true, device = "id:pixel_7")
@Composable
private fun SwipeReviewScreenPreview() = PreviewShell {
    SwipeReviewScreen(previewState, previewViewModel)
}

@Preview(name = "Viewer", showBackground = true, device = "id:pixel_7")
@Composable
private fun ViewerScreenPreview() = PreviewShell {
    ViewerScreen(
        items = previewItems,
        selected = previewItems.first(),
        onBack = {},
        onSelect = {},
        onDownloadFullRes = {},
        onShare = {},
        onFavorite = {},
        onDelete = {},
    )
}

@Preview(name = "Bottom bar", showBackground = true, widthDp = 411)
@Composable
private fun GalleryBottomBarPreview() = PreviewShell {
    GalleryBottomBar(GalleryTab.Pictures, onSelect = {})
}
