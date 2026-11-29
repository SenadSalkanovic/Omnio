package com.example.gallery

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.outlined.Done
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import com.example.gallery.ui.theme.Synced
import com.example.gallery.ui.theme.movementSpec

@Composable
fun GalleryTopBar(state: GalleryState, viewModel: GalleryViewModel) {
    val context = LocalContext.current
    ScreenHeader(
        eyebrow = stringResource(R.string.eyebrow_library),
        title = if (state.selectionMode) {
            stringResource(R.string.selected_count, state.selectedKeys.size)
        } else {
            stringResource(R.string.tab_pictures)
        },
        actions = {
            if (!state.selectionMode) {
                GhostButton(stringResource(R.string.action_search), { viewModel.toggleSearch() }, small = true)
                GhostButton(stringResource(R.string.action_sync), { viewModel.enqueueAutoUpload() }, small = true)
            }
        },
        below = {
            // Four selection actions do not fit beside a title, so they get their
            // own full-width row under it.
            if (state.selectionMode) {
                SolidButton(
                    stringResource(R.string.temp_share_title), viewModel::openTemporaryShareForSelection,
                    Modifier.fillMaxWidth().padding(bottom = 8.dp),
                )
                Row(
                    Modifier.fillMaxWidth().padding(bottom = 14.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    GhostButton(stringResource(R.string.action_share), { viewModel.shareSelectedItems(context) }, Modifier.weight(1f), small = true)
                    GhostButton(stringResource(R.string.action_get), { viewModel.downloadSelected() }, Modifier.weight(1f), small = true)
                    DangerButton(stringResource(R.string.action_delete), { viewModel.deleteSelectedItems() }, Modifier.weight(1f), small = true)
                    GhostButton(stringResource(R.string.action_cancel), { viewModel.clearSelection() }, Modifier.weight(1f), small = true)
                }
            }
            if (state.searchVisible && !state.selectionMode) {
                PanelSearchField(
                    value = state.searchQuery,
                    onValueChange = { viewModel.setSearch(it) },
                    placeholder = stringResource(R.string.action_search),
                    modifier = Modifier.padding(bottom = 14.dp),
                )
            }
        },
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun PhotoTile(
    item: GalleryItem,
    selected: Boolean,
    selectionMode: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val tileScale by animateFloatAsState(
        targetValue = if (selected) 0.92f else 1f,
        animationSpec = movementSpec(spring(dampingRatio = 0.72f, stiffness = 420f)),
        label = "tileScale",
    )
    val shape = RoundedCornerShape(3.dp)
    Box(
        modifier = Modifier
            .aspectRatio(1f)
            .graphicsLayer {
                scaleX = tileScale
                scaleY = tileScale
            }
            .clip(shape)
            .background(MaterialTheme.colorScheme.surfaceVariant)
            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, shape)
            .combinedClickable(
                onClick = onClick,
                onLongClick = onLongClick,
            ),
    ) {
        AsyncImage(
            model = authenticatedImageModel(item, item.thumbUri),
            contentDescription = item.displayName,
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxSize(),
        )
        if (item.isVideo) {
            Box(
                modifier = Modifier
                    .align(Alignment.Center)
                    .size(28.dp)
                    .clip(CircleShape)
                    .background(Color(0x99000000)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Filled.PlayArrow,
                    contentDescription = null,
                    tint = Color.White,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
        // Upload state is a 5dp dot, not a cloud badge over the photo: filled when
        // the server has it, a hollow ring while it is still only on the phone.
        Box(
            modifier = Modifier
                .align(Alignment.TopEnd)
                .padding(6.dp)
                .size(5.dp)
                .then(
                    if (item.isUploaded) {
                        Modifier.clip(CircleShape).background(Synced)
                    } else {
                        Modifier.border(1.dp, MaterialTheme.colorScheme.outline, CircleShape)
                    },
                ),
        )
        if (selectionMode) {
            Box(
                Modifier
                    .align(Alignment.TopStart)
                    .padding(5.dp)
                    .size(20.dp)
                    .clip(RoundedCornerShape(3.dp))
                    .background(if (selected) MaterialTheme.colorScheme.primary else Color(0x99000000)),
                contentAlignment = Alignment.Center,
            ) {
                if (selected) {
                    Icon(
                        Icons.Outlined.Done,
                        contentDescription = stringResource(R.string.cd_selected),
                        tint = MaterialTheme.colorScheme.onPrimary,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
        }
    }
}
