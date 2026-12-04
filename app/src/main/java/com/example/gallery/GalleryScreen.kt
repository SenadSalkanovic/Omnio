package com.example.gallery

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlin.math.roundToInt
import kotlinx.coroutines.launch

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun GalleryScreen(state: GalleryState, viewModel: GalleryViewModel) {
    val filteredItems = remember(state.items, state.searchQuery, state.searchResultIds) {
        if (state.searchQuery.isBlank()) {
            state.items
        } else {
            val matches = state.searchResultIds
            state.items.filter { item ->
                // Photos still only on the phone are unknown to the server, so
                // they keep matching on file name. Uploaded ones match on what
                // the server found in them — until its answer arrives, when
                // they fall back to the name too.
                val remoteId = item.remoteId
                if (matches != null && remoteId != null) {
                    remoteId in matches
                } else {
                    item.displayName.contains(state.searchQuery, ignoreCase = true)
                }
            }
        }
    }
    val context = LocalContext.current
    val groups = remember(filteredItems) {
        filteredItems.groupBy { dateLabel(context, it.takenAtMillis) }
    }
    val gridState = rememberLazyGridState()
    val scrollLabels = remember(groups) {
        buildList {
            groups.forEach { (label, itemsForDay) ->
                add(label)
                repeat(itemsForDay.size) { add(label) }
            }
        }
    }
    val activeScrollLabel by remember {
        derivedStateOf {
            scrollLabels.getOrNull(gridState.firstVisibleItemIndex) ?: scrollLabels.firstOrNull().orEmpty()
        }
    }
    var pullDistance by remember { mutableStateOf(0f) }
    val refreshThreshold = with(LocalDensity.current) { 96.dp.toPx() }
    val pullRefreshConnection = remember(gridState, state.loading) {
        object : NestedScrollConnection {
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                val atTop = gridState.firstVisibleItemIndex == 0 && gridState.firstVisibleItemScrollOffset == 0
                if (source == NestedScrollSource.UserInput && atTop && available.y > 0f && !state.loading) {
                    pullDistance = (pullDistance + available.y * 0.55f).coerceAtMost(refreshThreshold * 1.4f)
                }
                return Offset.Zero
            }

            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && available.y < 0f && pullDistance > 0f) {
                    pullDistance = (pullDistance + available.y).coerceAtLeast(0f)
                }
                return Offset.Zero
            }

            override suspend fun onPreFling(available: androidx.compose.ui.unit.Velocity): androidx.compose.ui.unit.Velocity {
                if (pullDistance >= refreshThreshold && !state.loading) {
                    viewModel.refresh()
                }
                pullDistance = 0f
                return androidx.compose.ui.unit.Velocity.Zero
            }
        }
    }

    Column(Modifier.fillMaxSize()) {
        GalleryTopBar(state, viewModel)
        if (state.loading && state.items.isEmpty()) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator()
            }
        } else {
            Box(
                Modifier
                    .fillMaxSize()
                    .nestedScroll(pullRefreshConnection),
            ) {
                if (pullDistance > 0f || state.loading) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopCenter)
                            .padding(top = 8.dp)
                            .size(34.dp)
                            .clip(RoundedCornerShape(17.dp))
                            .background(MaterialTheme.colorScheme.surfaceVariant),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(20.dp),
                            strokeWidth = 2.dp,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                }
                LazyVerticalGrid(
                    state = gridState,
                    columns = GridCells.Fixed(4),
                    contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 24.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    groups.forEach { (label, itemsForDay) ->
                        item(span = { GridItemSpan(maxLineSpan) }) {
                            val pending = itemsForDay.count { !it.isUploaded }
                            GroupHeader(
                                title = label,
                                meta = if (pending > 0) {
                                    stringResource(R.string.group_pending, itemsForDay.size, pending)
                                } else {
                                    stringResource(R.string.group_synced, itemsForDay.size, itemsForDay.size)
                                }.uppercase(),
                            )
                        }
                        items(itemsForDay, key = { "${it.source}:${it.id}" }) { item ->
                            PhotoTile(
                                item = item,
                                selected = state.selectedKeys.contains(item.selectionKey()),
                                selectionMode = state.selectionMode,
                                onClick = {
                                    if (state.selectionMode) {
                                        viewModel.toggleSelection(item)
                                    } else {
                                        viewModel.openItem(item)
                                    }
                                },
                                onLongClick = { viewModel.startSelection(item) },
                            )
                        }
                    }
                    if (state.pendingDeleteCount > 0) {
                        item(span = { GridItemSpan(maxLineSpan) }) {
                            HollowNote(stringResource(R.string.local_uploaded_note, state.pendingDeleteCount))
                        }
                    }
                }
                GalleryFastScrollbar(
                    gridState = gridState,
                    label = activeScrollLabel,
                    modifier = Modifier.align(Alignment.CenterEnd),
                )
            }
        }
    }
}

/**
 * The scrollbar you can hold: dragging it walks the grid by date, which beats
 * flinging through ten years of photos. The track spans the whole screen, so a
 * thumb-length drag covers the whole library, and the chip beside it names the
 * day under the handle as it moves.
 */
@Composable
fun GalleryFastScrollbar(gridState: LazyGridState, label: String, modifier: Modifier = Modifier) {
    val total by remember { derivedStateOf { gridState.layoutInfo.totalItemsCount.coerceAtLeast(1) } }
    val visible by remember { derivedStateOf { gridState.layoutInfo.visibleItemsInfo.size.coerceAtLeast(1) } }
    val first by remember { derivedStateOf { gridState.firstVisibleItemIndex.coerceAtLeast(0) } }
    val progress = (first.toFloat() / (total - visible).coerceAtLeast(1).toFloat()).coerceIn(0f, 1f)
    val scope = rememberCoroutineScope()
    var dragging by remember { mutableStateOf(false) }
    if (total <= visible + 2 || label.isBlank()) return

    // Where on the track the finger is, as an item to jump to. Scrolled without
    // animation on purpose: an animation started per drag event never finishes
    // before the next one cancels it, and the grid crawls behind the finger.
    fun jumpTo(y: Float, trackHeight: Int) {
        val fraction = (y / trackHeight.coerceAtLeast(1).toFloat()).coerceIn(0f, 1f)
        val index = (fraction * (total - visible).coerceAtLeast(1)).roundToInt().coerceIn(0, total - 1)
        scope.launch { gridState.scrollToItem(index) }
    }

    Row(
        modifier = modifier
            .fillMaxHeight()
            .padding(end = 6.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val shape = RoundedCornerShape(7.dp)
        Box(
            modifier = Modifier
                .clip(shape)
                .background(MaterialTheme.colorScheme.surfaceVariant)
                .border(1.dp, MaterialTheme.colorScheme.outline, shape)
                .padding(horizontal = 10.dp, vertical = 6.dp),
        ) {
            Mono(label.uppercase(), color = MaterialTheme.colorScheme.onBackground, size = 11)
        }
        Spacer(Modifier.width(8.dp))
        Box(
            modifier = Modifier
                .fillMaxHeight()
                // A 2.dp line is nothing to aim at; the box around it is the
                // part the thumb actually has to hit.
                .width(28.dp)
                // Keyed on nothing on purpose: every jump changes the visible
                // items, and re-keying on those would restart the gesture
                // detector mid-drag and cancel the drag that caused it. jumpTo
                // reads `total`/`visible` off the remembered derived state, so
                // it still sees current values without a restart.
                .pointerInput(Unit) {
                    detectTapGestures { offset -> jumpTo(offset.y, size.height) }
                }
                .pointerInput(Unit) {
                    detectVerticalDragGestures(
                        onDragStart = { offset ->
                            dragging = true
                            jumpTo(offset.y, size.height)
                        },
                        onDragEnd = { dragging = false },
                        onDragCancel = { dragging = false },
                    ) { change, _ -> jumpTo(change.position.y, size.height) }
                },
            contentAlignment = Alignment.CenterEnd,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxHeight()
                    .width(if (dragging) 4.dp else 2.dp)
                    .background(MaterialTheme.colorScheme.outlineVariant),
            ) {
                Spacer(Modifier.weight(progress.coerceAtLeast(0.001f)))
                Box(
                    Modifier
                        .height(34.dp)
                        .fillMaxWidth()
                        .background(MaterialTheme.colorScheme.primary),
                )
                Spacer(Modifier.weight((1f - progress).coerceAtLeast(0.001f)))
            }
        }
    }
}

@GalleryPreview
@Composable
private fun GalleryScreenPreview() = GalleryPreviewSurface {
    GalleryScreen(previewState(), previewViewModel())
}

@GalleryPreview
@Composable
private fun GalleryScreenSelectionPreview() = GalleryPreviewSurface {
    val items = previewItems()
    GalleryScreen(
        previewState(items).copy(
            selectionMode = true,
            selectedKeys = setOf(items[1].id, items[4].id, items[5].id),
        ),
        previewViewModel(),
    )
}
