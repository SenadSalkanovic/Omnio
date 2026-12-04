package com.example.gallery

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowBack
import androidx.compose.material.icons.outlined.CloudDownload
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Favorite
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.example.gallery.ui.theme.Danger
import com.example.gallery.ui.theme.movementSpec

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun ViewerScreen(
    items: List<GalleryItem>,
    selected: GalleryItem?,
    onBack: () -> Unit,
    onSelect: (GalleryItem) -> Unit,
    onDownloadFullRes: () -> Unit,
    onShare: () -> Unit,
    onFavorite: (() -> Unit)? = null,
    onDelete: (() -> Unit)? = null,
) {
    // Keep showing the last item while the closing fade-out runs —
    // selectedItem is already null by then.
    val retained = remember { mutableStateOf(selected) }
    if (selected != null) retained.value = selected
    val item = retained.value ?: return
    val currentIndex = items.indexOfFirst { it.id == item.id && it.source == item.source }.coerceAtLeast(0)
    val pagerState = rememberPagerState(initialPage = currentIndex) { items.size.coerceAtLeast(1) }
    LaunchedEffect(item.id, item.source, items.size) {
        if (currentIndex != pagerState.currentPage && currentIndex in items.indices) {
            pagerState.animateScrollToPage(currentIndex)
        }
    }
    LaunchedEffect(pagerState.currentPage, items) {
        val pageItem = items.getOrNull(pagerState.currentPage)
        if (pageItem != null && (pageItem.id != item.id || pageItem.source != item.source)) {
            onSelect(pageItem)
        }
    }
    var zoomed by remember { mutableStateOf(false) }
    LaunchedEffect(pagerState.currentPage) { zoomed = false }
    Box(Modifier.fillMaxSize().background(Color.Black)) {
        HorizontalPager(
            state = pagerState,
            userScrollEnabled = !zoomed,
            modifier = Modifier.fillMaxSize(),
        ) { page ->
            val pageItem = items.getOrNull(page)
            if (pageItem != null) {
                if (pageItem.isVideo) {
                    VideoPlayer(
                        item = pageItem,
                        playing = page == pagerState.currentPage,
                        modifier = Modifier.fillMaxSize().padding(vertical = 96.dp),
                    )
                } else {
                    ZoomableImage(
                        item = pageItem,
                        modifier = Modifier.fillMaxSize().padding(vertical = 96.dp),
                        onZoomChanged = { zoomed = it },
                    )
                }
            }
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(86.dp)
                .background(Color(0x99000000))
                .padding(start = 18.dp, end = 10.dp, top = 26.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.Outlined.ArrowBack, contentDescription = stringResource(R.string.action_back), tint = Color.White)
            }
            Spacer(Modifier.weight(1f))
        }
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .background(Color(0xCC000000))
                .padding(bottom = 18.dp),
        ) {
            val stripState = rememberLazyListState()
            val stripItemPx = with(LocalDensity.current) { (54.dp + 8.dp).roundToPx() }
            LaunchedEffect(pagerState.currentPage, items.size) {
                val page = pagerState.currentPage
                if (page !in items.indices) return@LaunchedEffect
                val viewport = stripState.layoutInfo.viewportEndOffset - stripState.layoutInfo.viewportStartOffset
                val centerOffset = ((viewport - stripItemPx) / 2).coerceAtLeast(0)
                stripState.animateScrollToItem(page, -centerOffset)
            }
            LazyRow(
                state = stripState,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(horizontal = 18.dp, vertical = 12.dp),
            ) {
                itemsIndexed(items, key = { _, it -> "${it.source}:${it.id}:strip" }) { index, stripItem ->
                    val current = index == pagerState.currentPage
                    AsyncImage(
                        model = authenticatedImageModel(stripItem, stripItem.thumbUri),
                        contentDescription = stripItem.displayName,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier
                            .size(width = 54.dp, height = 64.dp)
                            .clip(RoundedCornerShape(4.dp))
                            .then(
                                if (current) {
                                    Modifier.border(2.dp, Color.White, RoundedCornerShape(4.dp))
                                } else {
                                    Modifier.alpha(0.55f)
                                },
                            )
                            .clickable { onSelect(stripItem) },
                    )
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 28.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val isCloud = item.source == MediaSource.CLOUD || item.source == MediaSource.LOW_RES
                if (isCloud && onFavorite != null) {
                    IconButton(onClick = onFavorite) {
                        Icon(
                            if (item.favorite) Icons.Outlined.Favorite else Icons.Outlined.FavoriteBorder,
                            contentDescription = stringResource(R.string.action_favorite),
                            tint = if (item.favorite) Danger else Color.White,
                            modifier = Modifier.size(24.dp),
                        )
                    }
                }
                if (isCloud) {
                    IconButton(onClick = onDownloadFullRes) {
                        Icon(
                            Icons.Outlined.CloudDownload,
                            contentDescription = stringResource(R.string.download_original),
                            tint = Color.White,
                            modifier = Modifier.size(24.dp),
                        )
                    }
                }
                IconButton(onClick = onShare) {
                    Icon(Icons.Outlined.Share, contentDescription = stringResource(R.string.action_share), tint = Color.White, modifier = Modifier.size(24.dp))
                }
                if (onDelete != null) {
                    IconButton(onClick = onDelete) {
                        Icon(Icons.Outlined.Delete, contentDescription = stringResource(R.string.action_delete), tint = Color.White, modifier = Modifier.size(24.dp))
                    }
                }
            }
        }
    }
}

@Composable
fun ZoomableImage(
    item: GalleryItem,
    modifier: Modifier = Modifier,
    onZoomChanged: (Boolean) -> Unit = {},
    onError: () -> Unit = {},
) {
    var scale by remember(item.id, item.source) { mutableStateOf(1f) }
    var offsetX by remember(item.id, item.source) { mutableStateOf(0f) }
    var offsetY by remember(item.id, item.source) { mutableStateOf(0f) }
    var boxSize by remember(item.id, item.source) { mutableStateOf(IntSize.Zero) }
    val zoomSpec = movementSpec(tween<Float>(160))
    val animatedScale by animateFloatAsState(scale, zoomSpec, label = "zoomScale")
    val animatedOffsetX by animateFloatAsState(offsetX, zoomSpec, label = "zoomOffsetX")
    val animatedOffsetY by animateFloatAsState(offsetY, zoomSpec, label = "zoomOffsetY")

    fun applyTransform(newScale: Float, panX: Float, panY: Float) {
        scale = newScale.coerceIn(1f, 5f)
        if (scale > 1f) {
            // Keep the scaled image within its own bounds so it can't be flung off-screen.
            val maxX = (boxSize.width * (scale - 1f) / 2f).coerceAtLeast(0f)
            val maxY = (boxSize.height * (scale - 1f) / 2f).coerceAtLeast(0f)
            offsetX = (offsetX + panX).coerceIn(-maxX, maxX)
            offsetY = (offsetY + panY).coerceIn(-maxY, maxY)
        } else {
            offsetX = 0f
            offsetY = 0f
        }
        onZoomChanged(scale > 1f)
    }

    Box(
        modifier = modifier
            .onGloballyPositioned { boxSize = it.size }
            .graphicsLayer {
                scaleX = animatedScale
                scaleY = animatedScale
                translationX = animatedOffsetX
                translationY = animatedOffsetY
            }
            .pointerInput(item.id, item.source) {
                detectTapGestures(
                    onDoubleTap = {
                        if (scale > 1.05f) applyTransform(1f, 0f, 0f) else applyTransform(2.5f, 0f, 0f)
                    },
                )
            }
            .pointerInput(item.id, item.source) {
                // Handle (and consume) touches only while pinching or zoomed in, so
                // one-finger swipes at 1x stay with the pager for page changes.
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    do {
                        val event = awaitPointerEvent()
                        val pointerCount = event.changes.count { it.pressed }
                        if (pointerCount > 1 || scale > 1f) {
                            val zoom = event.calculateZoom()
                            val pan = event.calculatePan()
                            applyTransform(scale * zoom, pan.x, pan.y)
                            event.changes.forEach { if (it.positionChanged()) it.consume() }
                        }
                    } while (event.changes.any { it.pressed })
                }
            },
    ) {
        ProgressivePhoto(
            item = item,
            contentScale = ContentScale.Fit,
            modifier = Modifier.fillMaxSize(),
            onError = onError,
        )
    }
}

@Composable
fun ProgressivePhoto(
    item: GalleryItem,
    contentScale: ContentScale,
    modifier: Modifier = Modifier,
    onError: () -> Unit = {},
) {
    // For a video the "full" URL is the video file, and Coil would download all of
    // it just to decode one frame. The server's poster thumbnail is the still.
    val fullModel = if (item.isVideo) item.thumbUri else item.cloudFullUri ?: item.fullUri
    Box(modifier) {
        AsyncImage(
            model = authenticatedImageModel(item, item.thumbUri),
            onError = { if (fullModel == item.thumbUri) onError() },
            contentDescription = item.displayName,
            contentScale = contentScale,
            modifier = Modifier.fillMaxSize(),
        )
        if (fullModel != item.thumbUri) {
            AsyncImage(
                model = authenticatedImageModel(item, fullModel),
                onError = { onError() },
                contentDescription = item.displayName,
                contentScale = contentScale,
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

@Composable
fun authenticatedImageModel(item: GalleryItem, url: String): Any = authenticatedImageModel(url, item.authToken, item.deviceId)

@Composable
fun authenticatedImageModel(url: String, authToken: String, deviceId: String): Any {
    val context = LocalContext.current
    return remember(url, authToken, deviceId) {
        if (url.startsWith("https://") && authToken.isNotBlank() && deviceId.isNotBlank()) {
            ImageRequest.Builder(context)
                .data(url)
                .addHeader("Authorization", "Bearer $authToken")
                .addHeader("X-Device-Id", deviceId)
                .build()
        } else {
            url
        }
    }
}

@GalleryPreview
@Composable
private fun ViewerScreenPreview() = GalleryPreviewSurface {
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
