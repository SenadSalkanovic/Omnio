package com.example.gallery

import android.app.Application
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.result.IntentSenderRequest
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import androidx.work.WorkManager
import com.example.gallery.ui.theme.AppearancePalette
import com.example.gallery.ui.theme.AppearanceStyle
import com.example.gallery.ui.theme.ThemeMode
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// Long enough that typing a word is one request rather than five.
private const val SEARCH_DEBOUNCE_MS = 250L

class GalleryViewModel(application: Application) : AndroidViewModel(application) {
    // Lazy so a preview can construct the ViewModel: GalleryRepository opens
    // EncryptedSharedPreferences, which needs a real keystore Layoutlib has no.
    private val repository by lazy { GalleryRepository(application) }
    var state by mutableStateOf(GalleryState())
        private set

    // The in-flight content search, cancelled whenever the query changes.
    private var searchJob: Job? = null
    private var temporaryShareJob: Job? = null

    private fun str(resId: Int, vararg args: Any): String = AppLocale.wrap(getApplication()).getString(resId, *args)

    /** Folds the stored settings into the current state. */
    private fun GalleryState.withSettings(settings: GallerySettings) = copy(
        serverUrl = settings.serverUrl,
        username = settings.username,
        token = settings.token,
        deviceId = settings.deviceId,
        themeMode = settings.themeMode,
        appearancePalette = settings.appearancePalette,
        appearanceStyle = settings.appearanceStyle,
        autoUpload = settings.autoUpload,
        autoUploadIntervalSeconds = settings.autoUploadIntervalSeconds,
        autoUploadUseWindow = settings.autoUploadUseWindow,
        keepLowResCopies = settings.keepLowResCopies,
        deleteLocalAfterUpload = settings.deleteLocalAfterUpload,
        autoUploadStartHour = settings.autoUploadStartHour,
        autoUploadEndHour = settings.autoUploadEndHour,
    )

    fun initialize() {
        state = state.withSettings(repository.settings())
        refresh()
    }

    fun login(serverUrl: String, username: String, password: String, newPassword: String = "", confirmation: String = "") {
        clearTemporaryShare()
        if (state.passwordChangeRequired && newPassword != confirmation) {
            state = state.copy(message = str(R.string.msg_passwords_no_match))
            return
        }
        if (
            state.passwordChangeRequired &&
            (newPassword.length < 8 || newPassword.toByteArray(Charsets.UTF_8).size > 72 || newPassword == password)
        ) {
            state = state.copy(message = str(R.string.msg_private_password_invalid))
            return
        }
        viewModelScope.launch {
            state = state.copy(loading = true)
            runCatching {
                repository.login(serverUrl, username, password, newPassword)
            }.onSuccess { settings ->
                state = state.withSettings(settings).copy(
                    loading = false,
                    passwordChangeRequired = false,
                    tab = GalleryTab.Pictures,
                )
                refresh()
            }.onFailure { error ->
                state = state.copy(
                    loading = false,
                    message = if (error is PasswordChangeRequiredException) {
                        str(R.string.msg_password_change_required)
                    } else {
                        error.message ?: str(R.string.msg_login_failed)
                    },
                    passwordChangeRequired = error is PasswordChangeRequiredException || state.passwordChangeRequired,
                )
            }
        }
    }

    fun requestDeviceAccess(serverUrl: String, username: String) {
        viewModelScope.launch {
            state = state.copy(loading = true, message = null)
            runCatching {
                repository.requestDeviceAccess(serverUrl, username)
            }.onSuccess { status ->
                state = state.copy(
                    serverUrl = serverUrl.trim().trimEnd('/'),
                    username = username.trim(),
                    loading = false,
                    message = if (status == "approved") {
                        str(R.string.msg_device_already_approved)
                    } else {
                        str(R.string.msg_device_request_sent)
                    },
                )
            }.onFailure {
                state = state.copy(loading = false, message = it.message ?: str(R.string.msg_device_request_failed))
            }
        }
    }

    fun logout() {
        clearTemporaryShare()
        repository.logout()
        state = GalleryState(
            serverUrl = state.serverUrl,
            username = state.username,
            deviceId = state.deviceId,
            themeMode = state.themeMode,
            appearancePalette = state.appearancePalette,
            appearanceStyle = state.appearanceStyle,
        )
    }

    fun setAppearance(palette: AppearancePalette, style: AppearanceStyle) {
        repository.setAppearance(palette, style)
        state = state.copy(appearancePalette = palette, appearanceStyle = style)
    }

    fun setThemeMode(mode: ThemeMode) {
        repository.setThemeMode(mode)
        state = state.copy(themeMode = mode)
    }

    fun refresh() {
        viewModelScope.launch {
            state = state.copy(loading = true)
            val local = runCatching { repository.loadLocalPhotos() }.getOrDefault(emptyList())
            val result = runCatching {
                val cloud = if (state.token.isNotBlank()) repository.fetchCloudMedia() else CloudMedia(emptyList(), 0L, 0L)
                val drive = if (state.token.isNotBlank()) repository.fetchDriveItems(state.driveParentId) else DriveListing(emptyList(), emptyList())
                cloud to drive
            }
            result.onSuccess { (cloud, drive) ->
                val sorted = (local + cloud.items).sortedByDescending { it.takenAtMillis }
                state = state.copy(
                    items = sorted,
                    driveItems = drive.items,
                    drivePath = drive.path,
                    usedBytes = cloud.usedBytes,
                    quotaBytes = cloud.quotaBytes,
                    loading = false,
                )
                if (state.autoUpload) queueUploads(force = false, showMessage = false)
                checkForUpdate(manual = false)
            }.onFailure {
                val message = it.message ?: str(R.string.msg_refresh_gallery_failed)
                if (message.contains("Session expired") || message.contains("Authentication required")) {
                    // The token is dead; drop to the login screen instead of a
                    // gallery where every image request silently fails.
                    logout()
                    state = state.copy(message = message)
                } else {
                    // Cloud failed, but local photos are still worth showing.
                    val fallback = if (state.items.isEmpty()) local.sortedByDescending { it.takenAtMillis } else state.items
                    state = state.copy(items = fallback, loading = false, message = message)
                }
            }
        }
    }

    fun enqueueAutoUpload() {
        queueUploads(force = true, showMessage = true)
    }

    fun checkForUpdate(manual: Boolean) {
        viewModelScope.launch {
            if (manual) state = state.copy(updateChecking = true)
            val result = runCatching { repository.checkForUpdate() }
            state = state.copy(
                // A failed check leaves whatever was already known standing, rather
                // than hiding a previously found update because this poll timed out.
                availableUpdate = if (result.isSuccess) result.getOrNull() else state.availableUpdate,
                updateChecking = false,
                message = when {
                    !manual -> state.message
                    result.isFailure -> result.exceptionOrNull()?.message ?: str(R.string.msg_update_failed)
                    result.getOrNull() == null -> str(R.string.msg_up_to_date)
                    else -> state.message
                },
            )
        }
    }

    fun downloadAndInstallUpdate() {
        val update = state.availableUpdate ?: return
        if (state.updateDownloadPercent != null) return
        viewModelScope.launch {
            state = state.copy(updateDownloadPercent = 0)
            // Everything from the permission probe on is inside runCatching: an
            // installer that throws (blocked source, no room, refused session)
            // has to become a message, never a dead app.
            runCatching {
                if (!repository.canInstallPackages()) {
                    repository.requestInstallPermission()
                    error(str(R.string.msg_enable_install_source))
                }
                val file = repository.downloadUpdateApk(update) { pct ->
                    viewModelScope.launch { state = state.copy(updateDownloadPercent = pct) }
                }
                repository.installApk(file)
            }.onSuccess {
                state = state.copy(updateDownloadPercent = null)
            }.onFailure {
                state = state.copy(
                    updateDownloadPercent = null,
                    message = it.message ?: str(R.string.msg_update_failed),
                )
            }
        }
    }

    private fun queueUploads(force: Boolean, showMessage: Boolean) {
        val local = state.items.filter { it.source == MediaSource.LOCAL }
        repository.enqueueUploads(local, force)
        if (showMessage) {
            state = state.copy(message = if (local.isEmpty()) str(R.string.msg_no_local_photos) else str(R.string.msg_upload_queued))
        }
    }

    fun setAutoUpload(enabled: Boolean) {
        repository.setAutoUpload(enabled)
        state = state.copy(autoUpload = enabled)
        if (enabled) queueUploads(force = false, showMessage = true)
    }

    fun setAutoUploadInterval(seconds: Int) {
        repository.setAutoUploadInterval(seconds)
        state = state.copy(autoUploadIntervalSeconds = seconds.coerceIn(60, 24 * 60 * 60))
        if (state.autoUpload) queueUploads(force = false, showMessage = true)
    }

    fun setAutoUploadUseWindow(enabled: Boolean) {
        repository.setAutoUploadUseWindow(enabled)
        state = state.copy(autoUploadUseWindow = enabled)
        if (state.autoUpload) queueUploads(force = false, showMessage = true)
    }

    fun setKeepLowResCopies(enabled: Boolean) {
        repository.setKeepLowResCopies(enabled)
        state = state.copy(keepLowResCopies = enabled)
    }

    fun setDeleteLocalAfterUpload(enabled: Boolean) {
        repository.setDeleteLocalAfterUpload(enabled)
        state = state.copy(deleteLocalAfterUpload = enabled)
    }

    fun setAutoUploadWindow(startHour: Int, endHour: Int) {
        val start = startHour.coerceIn(0, 23)
        val end = endHour.coerceIn(0, 23)
        repository.setAutoUploadWindow(start, end)
        state = state.copy(autoUploadStartHour = start, autoUploadEndHour = end)
    }

    fun selectTab(tab: GalleryTab) {
        state = state.copy(tab = tab, driveSelectionMode = false, selectedDriveIds = emptySet())
        if (tab == GalleryTab.Menu) {
            refreshPendingDeleteCount()
        }
        if (tab == GalleryTab.Swipe) {
            prepareSwipeQueue()
        }
        if (tab == GalleryTab.Drive) {
            refreshDrive()
        }
        if (tab == GalleryTab.Albums) {
            loadAlbums()
        }
    }

    // One launch/error frame for every album mutation: run the call, refresh
    // on success, surface a message on failure.
    private fun albumCall(onSuccess: () -> Unit = {}, block: suspend () -> Unit) {
        viewModelScope.launch {
            runCatching { block() }
                .onSuccess { onSuccess() }
                .onFailure { state = state.copy(message = it.message ?: str(R.string.msg_albums_failed)) }
        }
    }

    fun loadAlbums() {
        viewModelScope.launch {
            state = state.copy(albumsLoading = true, currentAlbum = null)
            runCatching { repository.fetchAlbums() }
                .onSuccess { state = state.copy(albums = it, albumsLoading = false) }
                .onFailure { state = state.copy(albumsLoading = false, message = it.message ?: str(R.string.msg_albums_failed)) }
        }
    }

    fun openAlbum(id: String) = albumCall { state = state.copy(currentAlbum = repository.fetchAlbumDetail(id)) }

    fun closeAlbum() {
        state = state.copy(currentAlbum = null)
    }

    fun createAlbum(name: String) {
        val trimmed = name.trim()
        if (trimmed.isBlank()) return
        albumCall(onSuccess = ::loadAlbums) { repository.createAlbum(trimmed) }
    }

    fun decideContributor(albumId: String, contributorId: String, action: String) = albumCall(onSuccess = { openAlbum(albumId) }) { repository.decideContributor(albumId, contributorId, action) }

    fun setAlbumJoining(albumId: String, open: Boolean) = albumCall(onSuccess = { openAlbum(albumId) }) { repository.setAlbumJoining(albumId, open) }

    fun deleteAlbum(albumId: String) = albumCall(onSuccess = ::loadAlbums) { repository.deleteAlbum(albumId) }

    fun shareAlbumLink(context: Context, album: Album) {
        if (album.shareLink.isBlank()) return
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, album.shareLink)
        }
        context.startActivity(Intent.createChooser(intent, context.getString(R.string.album_share_link)))
    }

    fun refreshDrive() {
        viewModelScope.launch {
            runCatching { repository.fetchDriveItems(state.driveParentId) }
                .onSuccess { state = state.copy(driveItems = it.items, drivePath = it.path) }
                .onFailure { state = state.copy(message = it.message ?: str(R.string.msg_refresh_drive_failed)) }
        }
    }

    fun navigateUpDrive() {
        if (state.driveParentId != null) openDriveFolder(state.drivePath.dropLast(1).lastOrNull())
    }

    fun openDriveFolder(folder: DriveItem?) {
        state = state.copy(driveParentId = folder?.id, driveQuery = "", driveSelectionMode = false, selectedDriveIds = emptySet())
        refreshDrive()
    }

    fun setDriveSearch(query: String) {
        state = state.copy(driveQuery = query)
    }

    fun createDriveFolder(name: String) {
        val trimmed = name.trim()
        if (trimmed.isBlank()) return
        viewModelScope.launch {
            runCatching { repository.createDriveFolder(trimmed, state.driveParentId) }
                .onSuccess { refreshDrive() }
                .onFailure { state = state.copy(message = it.message ?: str(R.string.msg_folder_failed)) }
        }
    }

    fun uploadDriveFiles(uris: List<Uri>) {
        if (uris.isEmpty()) return
        DriveUploadControl.reset()
        runCatching {
            uris.forEach { uri ->
                getApplication<Application>().contentResolver.takePersistableUriPermission(
                    uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION,
                )
            }
        }
        // Show the card immediately; the worker replaces this with real progress.
        DriveUploadControl.progress = DriveUploadProgress(str(R.string.preparing_upload), 0L, 0L)
        repository.enqueueDriveUploads(uris, state.driveParentId)
        state = state.copy(message = str(R.string.msg_drive_upload_queued))
    }

    fun pauseDriveUpload() {
        DriveUploadControl.paused = true
    }

    fun resumeDriveUpload() {
        DriveUploadControl.paused = false
    }

    fun cancelDriveUpload() {
        DriveUploadControl.canceled = true
        DriveUploadControl.progress = null
        WorkManager.getInstance(getApplication<Application>()).cancelAllWorkByTag(DRIVE_UPLOAD_WORK_TAG)
        clearDriveUploadNotification()
        state = state.copy(message = str(R.string.msg_upload_canceled))
    }

    fun downloadDriveFile(item: DriveItem) {
        if (item.isFolder) {
            openDriveFolder(item)
            return
        }
        repository.enqueueDriveDownload(item)
        state = state.copy(message = str(R.string.msg_drive_download_queued))
    }

    suspend fun prepareDrivePreview(item: DriveItem) = repository.prepareDrivePreview(item)

    fun previewDriveFile(item: DriveItem) {
        if (item.isFolder) {
            openDriveFolder(item)
            return
        }
        viewModelScope.launch {
            runCatching { repository.openDrivePreview(item) }
                .onFailure { state = state.copy(message = it.message ?: str(R.string.msg_preview_failed)) }
        }
    }

    fun deleteDriveFile(item: DriveItem) {
        viewModelScope.launch {
            runCatching { repository.deleteDriveItem(item.id) }
                .onSuccess {
                    state = state.copy(driveItems = state.driveItems.filterNot { it.id == item.id })
                }
                .onFailure { state = state.copy(message = it.message ?: str(R.string.msg_delete_failed)) }
        }
    }

    private fun clearDriveUploadNotification() {
        val manager = getApplication<Application>().getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.cancel(DRIVE_UPLOAD_NOTIFICATION_ID)
    }

    fun openItem(item: GalleryItem?) {
        state = state.copy(selectedItem = item)
    }

    fun startSelection(item: GalleryItem) {
        state = state.copy(selectionMode = true, selectedKeys = setOf(item.selectionKey()))
    }

    fun toggleSelection(item: GalleryItem) {
        val key = item.selectionKey()
        val next = state.selectedKeys.toMutableSet()
        if (next.contains(key)) next.remove(key) else next.add(key)
        state = state.copy(selectionMode = next.isNotEmpty(), selectedKeys = next)
    }

    fun clearSelection() {
        state = state.copy(selectionMode = false, selectedKeys = emptySet())
    }

    fun toggleSearch() {
        searchJob?.cancel()
        state = state.copy(
            searchVisible = !state.searchVisible,
            searchQuery = if (state.searchVisible) "" else state.searchQuery,
            searchResultIds = null,
        )
    }

    /**
     * Every keystroke filters the loaded photos by name straight away; a moment
     * later the server answers with what the photos actually contain.
     *
     * Cancelling the previous job is what keeps the answers in order — a slow
     * response for "ca" must never overwrite the results for "cat".
     */
    fun setSearch(query: String) {
        searchJob?.cancel()
        state = state.copy(searchQuery = query, searchResultIds = null)
        if (query.isBlank()) return
        searchJob = viewModelScope.launch {
            delay(SEARCH_DEBOUNCE_MS)
            val matches = runCatching { repository.searchCloudMedia(query) }.getOrNull() ?: return@launch
            state = state.copy(searchResultIds = matches)
        }
    }

    fun toggleFavorite(item: GalleryItem?) {
        if (item == null || (item.source != MediaSource.CLOUD && item.source != MediaSource.LOW_RES)) return
        viewModelScope.launch {
            runCatching { repository.toggleFavorite(item.remoteId ?: item.id, !item.favorite) }
                .onSuccess { updated ->
                    val visible = if (item.source == MediaSource.LOW_RES) item.copy(favorite = updated.favorite) else updated
                    state = state.copy(
                        items = state.items.map { if ((it.remoteId ?: it.id) == updated.id) visible else it },
                        selectedItem = visible,
                    )
                }
                .onFailure { state = state.copy(message = it.message ?: str(R.string.msg_favorite_failed)) }
        }
    }

    fun deleteSelected(item: GalleryItem) {
        viewModelScope.launch {
            runCatching {
                when (item.source) {
                    MediaSource.CLOUD -> repository.deleteCloud(item.id)
                    MediaSource.LOW_RES -> {
                        repository.deleteCloud(item.remoteId ?: item.id)
                        repository.deleteLowResProxy(item.remoteId ?: item.id)
                    }
                    MediaSource.LOCAL -> repository.deleteLocal(item.fullUri)
                }
            }.onSuccess {
                state = state.copy(selectedItem = null)
                refresh()
            }.onFailure {
                state = state.copy(message = it.message ?: str(R.string.msg_delete_failed))
            }
        }
    }

    fun downloadFullResolution(item: GalleryItem?) {
        if (item == null || (item.source != MediaSource.LOW_RES && item.source != MediaSource.CLOUD) || item.remoteId == null) return
        viewModelScope.launch {
            state = state.copy(message = str(R.string.msg_downloading_original))
            runCatching {
                repository.downloadFullResolution(item)
            }.onSuccess {
                state = state.copy(selectedItem = null, message = str(R.string.msg_original_downloaded))
                refresh()
            }.onFailure {
                state = state.copy(message = it.message ?: str(R.string.msg_download_failed))
            }
        }
    }

    fun shareSelected(context: Context, target: GalleryItem? = null) {
        val item = target ?: state.selectedItem ?: return
        viewModelScope.launch {
            state = state.copy(message = str(R.string.msg_preparing_share))
            runCatching {
                repository.prepareShareFile(item)
            }.onSuccess { uri ->
                state = state.copy(message = null)
                sharePreparedUris(context, listOf(uri), item.displayName)
            }.onFailure {
                state = state.copy(message = it.message ?: str(R.string.msg_share_failed))
            }
        }
    }

    fun openTemporaryShareForSelection() {
        val selected = state.items.filter { it.selectionKey() in state.selectedKeys }
        if (selected.size != state.selectedKeys.size) {
            state = state.copy(message = str(R.string.temp_share_selection_error))
            return
        }
        showTemporaryShare(temporaryShareMediaRefs(selected), R.string.temp_share_upload_first)
    }

    fun startDriveSelection() {
        state = state.copy(driveSelectionMode = true, selectedDriveIds = emptySet())
    }

    fun toggleDriveSelection(item: DriveItem) {
        if (item.isFolder) return
        val ids = state.selectedDriveIds
        state = state.copy(driveSelectionMode = true, selectedDriveIds = if (item.id in ids) ids - item.id else ids + item.id)
    }

    fun clearDriveSelection() {
        state = state.copy(driveSelectionMode = false, selectedDriveIds = emptySet())
    }

    fun openTemporaryShareForDriveSelection() {
        val selected = state.driveItems.filter { it.id in state.selectedDriveIds }
        if (selected.size != state.selectedDriveIds.size) {
            state = state.copy(message = str(R.string.temp_share_selection_error))
            return
        }
        showTemporaryShare(temporaryShareDriveRefs(selected), R.string.temp_share_selection_error)
    }

    private fun showTemporaryShare(items: List<TemporaryShareRef>?, invalidMessage: Int) {
        if (!state.isLoggedIn) return
        val current = state.temporaryShare
        val sameItems = current?.items?.toSet() == items?.toSet()
        if (current != null && (current.busy || current.share?.state == "preparing" ||
            sameItems && current.share?.state == "ready" && (current.share.expiresAtMillis ?: 0) > System.currentTimeMillis())) {
            state = state.copy(temporaryShare = current.copy(visible = true))
            return
        }
        clearTemporaryShare()
        val error = when {
            items == null -> str(invalidMessage)
            items.size !in 1..500 -> str(R.string.temp_share_selection_error)
            else -> null
        }
        state = state.copy(temporaryShare = TemporaryShareDialogState(if (error == null) items.orEmpty() else emptyList(), error = error))
    }

    fun dismissTemporaryShare() {
        val current = state.temporaryShare ?: return
        if (current.busy || current.share?.state in listOf("preparing", "ready")) {
            // Keep the accepted preparation available when the same selection is reopened.
            state = state.copy(temporaryShare = current.copy(visible = false))
        } else clearTemporaryShare()
    }

    private fun clearTemporaryShare() {
        temporaryShareJob?.cancel()
        temporaryShareJob = null
        state = state.copy(temporaryShare = null)
    }

    fun createTemporaryShare(password: String) {
        val current = state.temporaryShare ?: return
        if (current.busy || current.items.isEmpty() || current.share?.state in listOf("ready", "failed", "revoked", "expired")) return
        if (current.share == null && !validTemporarySharePassword(password)) {
            state = state.copy(temporaryShare = current.copy(error = str(R.string.temp_share_password_hint)))
            return
        }
        temporaryShareJob?.cancel()
        state = state.copy(temporaryShare = current.copy(busy = true, error = null))
        temporaryShareJob = viewModelScope.launch {
            try {
                // Retries with an existing ID resume polling instead of creating another copy.
                var share = current.share ?: repository.createTemporaryShare(current.items, password)
                while (share.state == "preparing") {
                    currentCoroutineContext().ensureActive()
                    state = state.copy(temporaryShare = state.temporaryShare?.copy(share = share, busy = true))
                    delay(1000)
                    share = repository.fetchTemporaryShare(share.id)
                }
                currentCoroutineContext().ensureActive()
                state = state.copy(temporaryShare = state.temporaryShare?.copy(
                    share = share, busy = false,
                    error = if (share.state == "ready") null else share.error ?: str(R.string.temp_share_unavailable),
                ))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                state = state.copy(temporaryShare = state.temporaryShare?.copy(busy = false, error = error.message ?: str(R.string.temp_share_failed)))
            }
        }
    }

    fun revokeTemporaryShare() {
        val current = state.temporaryShare ?: return
        val share = current.share ?: return
        temporaryShareJob?.cancel()
        state = state.copy(temporaryShare = current.copy(busy = true, revoking = true, error = null))
        temporaryShareJob = viewModelScope.launch {
            try {
                repository.revokeTemporaryShare(share.id)
                currentCoroutineContext().ensureActive()
                state = state.copy(temporaryShare = state.temporaryShare?.copy(share = share.copy(state = "revoked", url = null), busy = false, revoking = false, error = null))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                state = state.copy(temporaryShare = state.temporaryShare?.copy(busy = false, revoking = false, error = error.message ?: str(R.string.temp_share_failed)))
            }
        }
    }

    fun shareSelectedItems(context: Context) {
        val selected = state.items.filter { state.selectedKeys.contains(it.selectionKey()) }
        if (selected.isEmpty()) return
        viewModelScope.launch {
            state = state.copy(message = str(R.string.msg_preparing_share))
            runCatching {
                repository.prepareShareFiles(selected)
            }.onSuccess { uris ->
                state = state.copy(message = null)
                val title = if (uris.size == 1) selected.first().displayName else str(R.string.photos_count, uris.size)
                sharePreparedUris(context, uris, title)
            }.onFailure {
                state = state.copy(message = it.message ?: str(R.string.msg_share_failed))
            }
        }
    }

    fun downloadSelected() {
        val selected = state.items.filter { state.selectedKeys.contains(it.selectionKey()) }
        viewModelScope.launch {
            state = state.copy(message = str(R.string.msg_downloading_selected))
            runCatching {
                selected.filter { it.source == MediaSource.CLOUD || it.source == MediaSource.LOW_RES }
                    .forEach { repository.downloadFullResolution(it) }
            }.onSuccess {
                clearSelection()
                state = state.copy(message = str(R.string.msg_selected_downloaded))
                refresh()
            }.onFailure {
                state = state.copy(message = it.message ?: str(R.string.msg_download_failed))
            }
        }
    }

    fun deleteSelectedItems() {
        val selected = state.items.filter { state.selectedKeys.contains(it.selectionKey()) }
        viewModelScope.launch {
            runCatching {
                selected.forEach { item ->
                    when (item.source) {
                        MediaSource.CLOUD -> repository.deleteCloud(item.id)
                        MediaSource.LOW_RES -> {
                            repository.deleteCloud(item.remoteId ?: item.id)
                            repository.deleteLowResProxy(item.remoteId ?: item.id)
                        }
                        MediaSource.LOCAL -> repository.deleteLocal(item.fullUri)
                    }
                }
            }.onSuccess {
                clearSelection()
                refresh()
            }.onFailure {
                state = state.copy(message = it.message ?: str(R.string.msg_delete_failed))
            }
        }
    }

    fun prepareSwipeQueue() {
        val cloudOnly = state.items
            .filter { it.source == MediaSource.CLOUD || it.source == MediaSource.LOW_RES }
            .shuffled()
        state = state.copy(swipeQueue = cloudOnly, swipeIndex = 0, swipeDeletedCount = 0)
    }

    fun swipeKeep() {
        state = state.copy(swipeIndex = state.swipeIndex + 1)
    }

    fun swipeDelete(item: GalleryItem) {
        if (state.swipeQueue.none { it.id == item.id && it.source == item.source }) return
        viewModelScope.launch {
            runCatching {
                repository.deleteCloud(item.remoteId ?: item.id)
                if (item.source == MediaSource.LOW_RES) {
                    repository.deleteLowResProxy(item.remoteId ?: item.id)
                }
            }.onSuccess {
                state = state.copy(
                    items = state.items.filterNot { (it.remoteId ?: it.id) == (item.remoteId ?: item.id) },
                    swipeQueue = state.swipeQueue.filterNot { (it.remoteId ?: it.id) == (item.remoteId ?: item.id) },
                    swipeDeletedCount = state.swipeDeletedCount + 1,
                )
            }.onFailure {
                state = state.copy(message = it.message ?: str(R.string.msg_delete_failed))
            }
        }
    }

    fun clearMessage() {
        state = state.copy(message = null)
    }

    fun refreshPendingDeleteCount() {
        viewModelScope.launch {
            val count = withContext(Dispatchers.IO) {
                repository.pendingDeleteCount()
            }
            state = state.copy(pendingDeleteCount = count)
        }
    }

    fun preparePendingDeleteRequest(onReady: (IntentSenderRequest) -> Unit) {
        viewModelScope.launch {
            state = state.copy(message = str(R.string.msg_preparing_local_delete))
            val request = withContext(Dispatchers.IO) {
                repository.pendingDeleteRequest()
            }
            if (request == null) {
                state = state.copy(message = str(R.string.msg_no_local_copies))
                refreshPendingDeleteCount()
            } else {
                onReady(request)
            }
        }
    }

    fun finishPendingLocalDelete() {
        repository.clearPendingDeleteTracking()
        repository.removeMissingLowResTracking()
        state = state.copy(
            pendingDeleteCount = 0,
            message = str(R.string.msg_local_copies_deleted),
        )
        refresh()
    }
}
