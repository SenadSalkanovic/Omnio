package com.example.gallery

import android.content.Context
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun DriveScreen(
    state: GalleryState,
    viewModel: GalleryViewModel,
    onPickFiles: () -> Unit,
) {
    var previewId by rememberSaveable { mutableStateOf<String?>(null) }
    state.driveItems.firstOrNull { it.id == previewId }?.let { item ->
        DrivePreviewDialog(item, viewModel, onDismiss = { previewId = null })
    }
    var showFolderDialog by rememberSaveable { mutableStateOf(false) }
    var folderName by rememberSaveable { mutableStateOf("") }
    var sortAscending by rememberSaveable { mutableStateOf(true) }
    val visibleItems = remember(state.driveItems, state.driveQuery, sortAscending) {
        val query = state.driveQuery.trim().lowercase()
        val filtered = if (query.isBlank()) state.driveItems else state.driveItems.filter { it.originalName.lowercase().contains(query) }
        val byName = if (sortAscending) {
            compareBy<DriveItem> { it.originalName.lowercase() }
        } else {
            compareByDescending { it.originalName.lowercase() }
        }
        filtered.sortedWith(compareByDescending<DriveItem> { it.isFolder }.then(byName))
    }

    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        ScreenHeader(
            eyebrow = serverHost(state.serverUrl),
            onBack = if (state.driveParentId == null) null else viewModel::navigateUpDrive,
            title = if (state.driveSelectionMode) stringResource(R.string.selected_count, state.selectedDriveIds.size) else stringResource(R.string.my_drive),
            actions = {
                if (state.driveSelectionMode) {
                    GhostButton(stringResource(R.string.action_cancel), viewModel::clearDriveSelection, small = true)
                } else {
                    GhostButton(stringResource(R.string.temp_share_select), viewModel::startDriveSelection, small = true)
                    GhostButton(stringResource(R.string.action_refresh), { viewModel.refreshDrive() }, small = true)
                }
            },
            below = {
                if (state.driveSelectionMode) {
                    SolidButton(
                        stringResource(R.string.temp_share_title), viewModel::openTemporaryShareForDriveSelection,
                        Modifier.fillMaxWidth().padding(bottom = 14.dp), enabled = state.selectedDriveIds.isNotEmpty(),
                    )
                } else PanelSearchField(
                    value = state.driveQuery,
                    onValueChange = viewModel::setDriveSearch,
                    placeholder = stringResource(R.string.search_in_drive),
                    modifier = Modifier.padding(bottom = 14.dp),
                )
            },
        )

        if (state.drivePath.isNotEmpty()) {
            LazyRow(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                item {
                    Mono(
                        stringResource(R.string.my_drive),
                        modifier = Modifier.clickable { viewModel.openDriveFolder(null) },
                        size = 11,
                    )
                }
                items(state.drivePath, key = { it.id }) { folder ->
                    // One measurable per lazy item: a bare pair of siblings would share
                    // the same slot position.
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Mono(" / ", size = 11)
                        Mono(
                            folder.originalName,
                            modifier = Modifier.clickable { viewModel.openDriveFolder(folder) },
                            color = MaterialTheme.colorScheme.onBackground,
                            size = 11,
                        )
                    }
                }
            }
        }

        if (DriveUploadControl.progress != null) {
            DriveTransferProgress(viewModel)
        }

        Box(Modifier.weight(1f)) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(horizontal = 20.dp),
            ) {
                item {
                    // The right-hand cell reports the sort, not a size column — the
                    // size lives in each row's mono meta line.
                    TableHeader(
                        stringResource(R.string.table_name) + if (sortAscending) " ↑" else " ↓",
                        if (sortAscending) "A–Z" else "Z–A",
                        modifier = Modifier.clickable { sortAscending = !sortAscending },
                    )
                }
                items(visibleItems, key = { it.id }) { item ->
                    DriveRow(item, viewModel, item.id in state.selectedDriveIds, state.driveSelectionMode, onPreview = { previewId = it.id })
                }
                item {
                    HollowNote(
                        if (visibleItems.isEmpty()) {
                            stringResource(R.string.no_files)
                        } else {
                            stringResource(
                                R.string.drive_summary,
                                visibleItems.size,
                                formatBytes(state.usedBytes),
                                formatBytes(state.quotaBytes),
                            )
                        },
                    )
                    Spacer(Modifier.height(12.dp))
                }
            }
        }

        Hairline()
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            GhostButton(stringResource(R.string.new_folder), { showFolderDialog = true }, Modifier.weight(1f))
            SolidButton(stringResource(R.string.action_upload), onPickFiles, Modifier.weight(1f))
        }
    }

    if (showFolderDialog) {
        AlertDialog(
            onDismissRequest = { showFolderDialog = false },
            containerColor = MaterialTheme.colorScheme.surface,
            title = { Text(stringResource(R.string.new_folder), fontSize = 17.sp, fontWeight = FontWeight.SemiBold) },
            text = {
                UnderlineField(
                    label = stringResource(R.string.folder_name),
                    value = folderName,
                    onValueChange = { folderName = it },
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.createDriveFolder(folderName)
                    folderName = ""
                    showFolderDialog = false
                }) {
                    Text(stringResource(R.string.action_create), color = MaterialTheme.colorScheme.onBackground)
                }
            },
            dismissButton = {
                TextButton(onClick = { showFolderDialog = false }) {
                    Text(stringResource(R.string.action_cancel), color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            },
        )
    }
}

@Composable
fun DriveTransferProgress(viewModel: GalleryViewModel) {
    val transfer = DriveUploadControl.progress ?: return
    val paused = DriveUploadControl.paused
    val fraction = if (transfer.totalBytes > 0L) {
        (transfer.uploadedBytes.toFloat() / transfer.totalBytes.toFloat()).coerceIn(0f, 1f)
    } else {
        0f
    }
    // Smoothed transfer speed from progress samples.
    var lastBytes by remember(transfer.name) { mutableStateOf(transfer.uploadedBytes) }
    var lastAtNanos by remember(transfer.name) { mutableStateOf(System.nanoTime()) }
    var bytesPerSecond by remember(transfer.name) { mutableStateOf(0L) }
    LaunchedEffect(transfer.uploadedBytes) {
        val now = System.nanoTime()
        val dtSeconds = (now - lastAtNanos) / 1_000_000_000.0
        if (dtSeconds > 0.2) {
            val instant = ((transfer.uploadedBytes - lastBytes) / dtSeconds).toLong().coerceAtLeast(0L)
            bytesPerSecond = if (bytesPerSecond == 0L) instant else (bytesPerSecond * 7 + instant * 3) / 10
            lastBytes = transfer.uploadedBytes
            lastAtNanos = now
        }
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp)) {
        Text(
            transfer.name,
            color = MaterialTheme.colorScheme.onBackground,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.height(10.dp))
        PanelProgress(fraction)
        Spacer(Modifier.height(10.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            val speedSuffix = when {
                paused -> " · ${stringResource(R.string.paused_label)}"
                bytesPerSecond > 0L -> " · ${formatBytes(bytesPerSecond)}/S"
                else -> ""
            }
            Mono(
                "${formatBytes(transfer.uploadedBytes)} / ${formatBytes(transfer.totalBytes)}$speedSuffix".uppercase(),
                modifier = Modifier.weight(1f),
                size = 11,
            )
            Spacer(Modifier.width(8.dp))
            GhostButton(
                if (paused) stringResource(R.string.action_resume) else stringResource(R.string.action_pause),
                { if (paused) viewModel.resumeDriveUpload() else viewModel.pauseDriveUpload() },
                small = true,
            )
            Spacer(Modifier.width(8.dp))
            GhostButton(stringResource(R.string.action_cancel), { viewModel.cancelDriveUpload() }, small = true)
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun DriveRow(item: DriveItem, viewModel: GalleryViewModel, selected: Boolean = false, selectionMode: Boolean = false, onPreview: (DriveItem) -> Unit = viewModel::previewDriveFile) {
    val context = LocalContext.current
    var confirmDelete by remember(item.id) { mutableStateOf(false) }
    if (confirmDelete) {
        DeleteConfirmationDialog(
            title = stringResource(R.string.action_delete),
            message = stringResource(R.string.delete_drive_confirm, item.originalName),
            onDismiss = { confirmDelete = false },
            onConfirm = { confirmDelete = false; viewModel.deleteDriveFile(item) },
        )
    }
    Column {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (selected) Modifier.background(MaterialTheme.colorScheme.primaryContainer) else Modifier)
                .then(when {
                    selectionMode && !item.isFolder -> Modifier.toggleable(
                        value = selected, role = Role.Checkbox, onValueChange = { viewModel.toggleDriveSelection(item) },
                    )
                    selectionMode -> Modifier
                    else -> Modifier.combinedClickable(
                        onClick = {
                            if (item.isFolder) viewModel.openDriveFolder(item) else onPreview(item)
                        },
                        onLongClick = { if (!item.isFolder) viewModel.toggleDriveSelection(item) },
                    )
                })
                .padding(vertical = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (selectionMode && !item.isFolder) {
                Checkbox(checked = selected, onCheckedChange = null)
                Spacer(Modifier.width(8.dp))
            }
            Column(Modifier.weight(1f)) {
                Text(
                    item.originalName,
                    color = MaterialTheme.colorScheme.onBackground,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(3.dp))
                Mono(driveSubtitle(context, item))
            }
            if (!selectionMode) {
                Spacer(Modifier.width(12.dp))
                if (!item.isFolder) {
                    GhostButton(stringResource(R.string.action_get), { viewModel.downloadDriveFile(item) }, small = true)
                    Spacer(Modifier.width(8.dp))
                }
                DangerButton(stringResource(R.string.action_delete), { confirmDelete = true }, small = true)
            }
        }
        Hairline()
    }
}

fun driveSubtitle(context: Context, item: DriveItem): String = if (item.isFolder) {
    context.getString(R.string.drive_meta_folder, shortDate(item.uploadedAtMillis))
} else {
    context.getString(
        R.string.drive_meta_file,
        driveTypeLabel(item),
        formatBytes(item.sizeBytes),
        shortDate(item.uploadedAtMillis),
    )
}.uppercase()

@GalleryPreview
@Composable
private fun DriveScreenPreview() = GalleryPreviewSurface {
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
