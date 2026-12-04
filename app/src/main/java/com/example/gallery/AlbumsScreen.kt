package com.example.gallery

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil.compose.AsyncImage

@Composable
fun AlbumsScreen(state: GalleryState, viewModel: GalleryViewModel) {
    val detail = state.currentAlbum
    if (detail == null) AlbumsList(state, viewModel) else AlbumDetailView(detail, viewModel)
}

@Composable
private fun AlbumsList(state: GalleryState, viewModel: GalleryViewModel) {
    var showCreate by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize()) {
        ScreenHeader(
            eyebrow = stringResource(R.string.eyebrow_shared),
            title = stringResource(R.string.tab_albums),
            actions = {
                SolidButton(stringResource(R.string.album_new), { showCreate = true }, small = true)
            },
        )
        when {
            state.albumsLoading && state.albums.isEmpty() ->
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            else -> LazyColumn(contentPadding = PaddingValues(horizontal = 20.dp, vertical = 0.dp)) {
                item { TableHeader(stringResource(R.string.table_album)) }
                items(state.albums, key = { it.id }) { album ->
                    AlbumRow(album, viewModel)
                }
                item {
                    HollowNote(
                        if (state.albums.isEmpty()) {
                            stringResource(R.string.album_none)
                        } else {
                            stringResource(R.string.album_no_others)
                        },
                    )
                    Spacer(Modifier.height(16.dp))
                }
            }
        }
    }
    if (showCreate) {
        var name by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showCreate = false },
            containerColor = MaterialTheme.colorScheme.surface,
            title = { Text(stringResource(R.string.album_new), fontSize = 17.sp, fontWeight = FontWeight.SemiBold) },
            text = {
                UnderlineField(
                    label = stringResource(R.string.album_name_hint),
                    value = name,
                    onValueChange = { name = it },
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.createAlbum(name)
                    showCreate = false
                }) {
                    Text(stringResource(R.string.album_create), color = MaterialTheme.colorScheme.onBackground)
                }
            },
            dismissButton = {
                TextButton(onClick = { showCreate = false }) {
                    Text(stringResource(R.string.action_cancel), color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            },
        )
    }
}

@Composable
private fun AlbumRow(album: Album, viewModel: GalleryViewModel) {
    val context = LocalContext.current
    var confirmDelete by remember { mutableStateOf(false) }
    Column {
        Column(Modifier.fillMaxWidth().padding(vertical = 16.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Bottom) {
                Text(
                    album.name,
                    color = MaterialTheme.colorScheme.onBackground,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Mono(
                    (
                        stringResource(R.string.album_summary, album.itemCount, album.contributorCount) +
                            if (album.pendingCount > 0) " " + stringResource(R.string.album_pending, album.pendingCount) else ""
                        ).uppercase(),
                )
            }
            Spacer(Modifier.height(14.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                GhostButton(stringResource(R.string.album_open), { viewModel.openAlbum(album.id) }, small = true)
                GhostButton(stringResource(R.string.album_share), { viewModel.shareAlbumLink(context, album) }, small = true)
                DangerButton(stringResource(R.string.action_delete), { confirmDelete = true }, small = true)
            }
        }
        Hairline()
    }
    if (confirmDelete) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            containerColor = MaterialTheme.colorScheme.surface,
            title = { Text(album.name, fontSize = 17.sp, fontWeight = FontWeight.SemiBold) },
            text = { Text(stringResource(R.string.album_delete_confirm), color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 13.5.sp) },
            confirmButton = {
                TextButton(onClick = {
                    viewModel.deleteAlbum(album.id)
                    confirmDelete = false
                }) {
                    Text(stringResource(R.string.action_delete), color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmDelete = false }) {
                    Text(stringResource(R.string.action_cancel), color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            },
        )
    }
}

@Composable
private fun AlbumDetailView(detail: AlbumDetail, viewModel: GalleryViewModel) {
    val context = LocalContext.current
    val album = detail.album
    // Album items borrow the gallery item shape so the viewer (pager, filmstrip,
    // zoom, download, share) is the exact same composable.
    val viewerItems = remember(detail.items) { detail.items.map { it.asGalleryItem() } }
    var viewingId by remember { mutableStateOf<String?>(null) }
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = 18.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                GhostButton(stringResource(R.string.action_back), { viewModel.closeAlbum() }, small = true)
                Spacer(Modifier.width(10.dp))
                Eyebrow(stringResource(R.string.eyebrow_shared_album))
            }
            Text(
                album.name,
                color = MaterialTheme.colorScheme.onBackground,
                fontSize = 22.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 8.dp),
            )
            Row(
                Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = 14.dp, bottom = 14.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SolidButton(stringResource(R.string.album_share), { viewModel.shareAlbumLink(context, album) }, small = true)
                GhostButton(
                    stringResource(if (album.joinOpen) R.string.album_close_joining else R.string.album_reopen_link),
                    { viewModel.setAlbumJoining(album.id, !album.joinOpen) },
                    small = true,
                )
            }
            Hairline()
        }

        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 20.dp, vertical = 0.dp)) {
            if (detail.contributors.isNotEmpty()) {
                item {
                    TableHeader(stringResource(R.string.table_join_requests), stringResource(R.string.table_action))
                }
                items(detail.contributors, key = { it.id }) { c -> ContributorRow(album.id, c, viewModel) }
            }
            item {
                GroupHeader(
                    title = stringResource(R.string.photos),
                    meta = stringResource(R.string.items_count, detail.items.size).uppercase(),
                )
            }
            if (detail.items.isNotEmpty()) {
                item {
                    // ponytail: a nested fixed-height grid inside LazyColumn — fine for
                    // album sizes; swap to a single LazyVerticalGrid if albums get huge.
                    AlbumGrid(detail.items) { viewingId = it.id }
                    Spacer(Modifier.height(20.dp))
                }
            } else {
                item {
                    HollowNote(stringResource(R.string.album_no_items))
                    Spacer(Modifier.height(16.dp))
                }
            }
        }
    }
    viewerItems.firstOrNull { it.id == viewingId }?.let { item ->
        Dialog(
            onDismissRequest = { viewingId = null },
            properties = DialogProperties(usePlatformDefaultWidth = false),
        ) {
            ViewerScreen(
                items = viewerItems,
                selected = item,
                onBack = { viewingId = null },
                onSelect = { viewingId = it.id },
                onDownloadFullRes = { viewModel.downloadFullResolution(item) },
                onShare = { viewModel.shareSelected(context, item) },
            )
        }
    }
}

private fun AlbumItem.asGalleryItem() = GalleryItem(
    id = id,
    source = MediaSource.CLOUD,
    displayName = originalName,
    thumbUri = thumbUri ?: fullUri,
    fullUri = fullUri,
    cloudFullUri = fullUri,
    previewUri = previewUri,
    remoteId = id,
    authToken = authToken,
    deviceId = deviceId,
    takenAtMillis = 0L,
    isVideo = isVideo,
)

@Composable
private fun ContributorRow(albumId: String, c: AlbumContributor, viewModel: GalleryViewModel) {
    // Revoked entries dim instead of repeating the row treatment.
    val revoked = c.status == "revoked" || c.status == "rejected"
    Column {
        Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    c.name,
                    color = MaterialTheme.colorScheme.onBackground.copy(alpha = if (revoked) 0.5f else 1f),
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(3.dp))
                Mono(
                    if (c.deviceInfo.isBlank()) c.status.uppercase() else "${c.status} · ${c.deviceInfo}".uppercase(),
                    color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = if (revoked) 0.5f else 1f),
                    size = 11,
                )
            }
            Spacer(Modifier.width(12.dp))
            when (c.status) {
                "pending" -> {
                    GhostButton(stringResource(R.string.album_approve), { viewModel.decideContributor(albumId, c.id, "approve") }, small = true)
                    Spacer(Modifier.width(8.dp))
                    DangerButton(stringResource(R.string.album_reject), { viewModel.decideContributor(albumId, c.id, "reject") }, small = true)
                }
                "approved" -> DangerButton(
                    stringResource(R.string.album_revoke),
                    { viewModel.decideContributor(albumId, c.id, "revoke") },
                    small = true,
                )
                else -> GhostButton(
                    stringResource(R.string.album_restore),
                    { viewModel.decideContributor(albumId, c.id, "approve") },
                    small = true,
                )
            }
        }
        Hairline()
    }
}

@Composable
private fun AlbumGrid(media: List<AlbumItem>, onOpen: (AlbumItem) -> Unit) {
    // Height sized to the row count so it lays out inside the parent LazyColumn.
    val columns = 3
    val rows = (media.size + columns - 1) / columns
    val cellDp = 118.dp
    LazyVerticalGrid(
        columns = GridCells.Fixed(columns),
        modifier = Modifier.fillMaxWidth().height(cellDp * rows),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
        userScrollEnabled = false,
    ) {
        items(media, key = { it.id }) { item ->
            val shape = RoundedCornerShape(3.dp)
            Box(
                modifier = Modifier
                    .aspectRatio(1f)
                    .clip(shape)
                    .background(MaterialTheme.colorScheme.surfaceVariant)
                    .border(1.dp, MaterialTheme.colorScheme.outlineVariant, shape)
                    .clickable { onOpen(item) },
            ) {
                if (item.thumbUri != null) {
                    AsyncImage(
                        model = authenticatedImageModel(item.thumbUri, item.authToken, item.deviceId),
                        contentDescription = item.originalName,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
                if (item.isVideo) {
                    Box(
                        modifier = Modifier.align(Alignment.Center).size(28.dp).clip(CircleShape).background(Color(0x99000000)),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(Icons.Outlined.PlayArrow, contentDescription = null, tint = Color.White, modifier = Modifier.size(18.dp))
                    }
                }
                if (item.uploaderName.isNotBlank()) {
                    Mono(
                        "BY ${item.uploaderName.uppercase()}",
                        color = Color(0xFFD8D8D6),
                        size = 9,
                        modifier = Modifier
                            .align(Alignment.BottomStart)
                            .fillMaxWidth()
                            .background(Color(0x88000000))
                            .padding(horizontal = 5.dp, vertical = 3.dp),
                    )
                }
            }
        }
    }
}

@GalleryPreview
@Composable
private fun AlbumsScreenPreview() = GalleryPreviewSurface {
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

@GalleryPreview
@Composable
private fun AlbumDetailPreview() = GalleryPreviewSurface {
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
