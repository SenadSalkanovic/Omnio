package com.example.gallery

import com.example.gallery.ui.theme.AppearancePalette
import com.example.gallery.ui.theme.AppearanceStyle
import com.example.gallery.ui.theme.ThemeMode
import java.util.Calendar

data class GalleryState(
    val serverUrl: String = "",
    val username: String = "",
    val token: String = "",
    val deviceId: String = "",
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val appearancePalette: AppearancePalette = AppearancePalette.FOREST,
    val appearanceStyle: AppearanceStyle = AppearanceStyle.CLASSIC,
    val autoUpload: Boolean = false,
    val autoUploadIntervalSeconds: Int = 60,
    val autoUploadUseWindow: Boolean = true,
    val keepLowResCopies: Boolean = true,
    val deleteLocalAfterUpload: Boolean = false,
    val autoUploadStartHour: Int = 0,
    val autoUploadEndHour: Int = 6,
    val items: List<GalleryItem> = emptyList(),
    val selectedItem: GalleryItem? = null,
    val selectionMode: Boolean = false,
    val selectedKeys: Set<String> = emptySet(),
    val temporaryShare: TemporaryShareDialogState? = null,
    val driveSelectionMode: Boolean = false,
    val selectedDriveIds: Set<String> = emptySet(),
    val driveItems: List<DriveItem> = emptyList(),
    val drivePath: List<DriveItem> = emptyList(),
    val driveParentId: String? = null,
    val driveQuery: String = "",
    val swipeQueue: List<GalleryItem> = emptyList(),
    // Deleting removes the item from the queue rather than advancing, so the index
    // counts kept items and marked-for-delete needs its own tally.
    val swipeIndex: Int = 0,
    val swipeDeletedCount: Int = 0,
    val loading: Boolean = false,
    val message: String? = null,
    val passwordChangeRequired: Boolean = false,
    val tab: GalleryTab = GalleryTab.Pictures,
    val searchVisible: Boolean = false,
    val searchQuery: String = "",
    // Remote ids the server matched for the current query, or null while the
    // answer is still on its way (or the search failed). Null means the grid
    // falls back to filtering on file name, which is also all a phone can do
    // for photos that have not been uploaded yet.
    val searchResultIds: Set<String>? = null,
    val usedBytes: Long = 0L,
    val quotaBytes: Long = 0L,
    val pendingDeleteCount: Int = 0,
    val albums: List<Album> = emptyList(),
    val currentAlbum: AlbumDetail? = null,
    val albumsLoading: Boolean = false,
    val availableUpdate: AppUpdate? = null,
    val updateChecking: Boolean = false,
    val updateDownloadPercent: Int? = null,
) {
    val isLoggedIn: Boolean get() = token.isNotBlank()
}

data class AppUpdate(
    val versionCode: Int,
    val versionName: String,
    val notes: String,
    val sizeBytes: Long,
    val checksum: String,
    val downloadPath: String,
)

data class GallerySettings(
    val serverUrl: String,
    val username: String,
    val token: String,
    val deviceId: String,
    val themeMode: ThemeMode,
    val appearancePalette: AppearancePalette,
    val appearanceStyle: AppearanceStyle,
    val autoUpload: Boolean,
    val autoUploadIntervalSeconds: Int,
    val autoUploadUseWindow: Boolean,
    val keepLowResCopies: Boolean,
    val deleteLocalAfterUpload: Boolean,
    val autoUploadStartHour: Int,
    val autoUploadEndHour: Int,
) {
    fun shouldRunAutoUpload(): Boolean = !autoUploadUseWindow || isWithinAutoUploadWindow()

    fun isWithinAutoUploadWindow(): Boolean {
        val hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)
        return if (autoUploadStartHour <= autoUploadEndHour) {
            hour in autoUploadStartHour until autoUploadEndHour
        } else {
            hour >= autoUploadStartHour || hour < autoUploadEndHour
        }
    }
}

data class GalleryItem(
    val id: String,
    val source: MediaSource,
    val displayName: String,
    val thumbUri: String,
    val fullUri: String,
    val cloudFullUri: String? = null,
    // Server-side 720p transcode. Streaming this instead of the original is the
    // difference between a few MB and a phone-camera 4K file.
    val previewUri: String? = null,
    val remoteId: String? = null,
    val authToken: String = "",
    val deviceId: String = "",
    val takenAtMillis: Long,
    val favorite: Boolean = false,
    val sizeBytes: Long = 0L,
    val isVideo: Boolean = false,
)

data class CloudMedia(
    val items: List<GalleryItem>,
    val usedBytes: Long,
    val quotaBytes: Long,
)

data class DriveItem(
    val id: String,
    val parentId: String?,
    val isFolder: Boolean,
    val originalName: String,
    val mimeType: String,
    val sizeBytes: Long,
    val uploadedAtMillis: Long,
    val fileUrl: String?,
    val authToken: String,
    val deviceId: String,
)

data class DriveListing(
    val items: List<DriveItem>,
    val path: List<DriveItem>,
)

data class Album(
    val id: String,
    val name: String,
    val shareLink: String,
    val joinOpen: Boolean,
    val itemCount: Int,
    val contributorCount: Int,
    val pendingCount: Int,
)

data class AlbumContributor(
    val id: String,
    val name: String,
    val status: String,
    val deviceInfo: String = "",
)

data class AlbumItem(
    val id: String,
    val uploaderName: String,
    val mediaType: String,
    val originalName: String,
    val thumbUri: String?,
    val fullUri: String,
    val previewUri: String? = null,
    val authToken: String,
    val deviceId: String,
) {
    val isVideo: Boolean get() = mediaType == "video"
}

data class AlbumDetail(
    val album: Album,
    val contributors: List<AlbumContributor>,
    val items: List<AlbumItem>,
)

data class DriveUploadProgress(
    val name: String,
    val uploadedBytes: Long,
    val totalBytes: Long,
)

data class UploadBatchResult(
    val uploaded: Int,
    val failed: Int,
    val remaining: Int,
    val nextDelaySeconds: Long? = null,
)

enum class MediaSource {
    LOCAL,
    CLOUD,
    LOW_RES,
}

enum class GalleryTab {
    Pictures,
    Drive,
    Albums,
    Swipe,
    Menu,
}
