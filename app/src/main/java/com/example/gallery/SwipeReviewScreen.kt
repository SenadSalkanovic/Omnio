package com.example.gallery

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import com.example.gallery.ui.theme.movementSpec

@Composable
fun SwipeReviewScreen(state: GalleryState, viewModel: GalleryViewModel) {
    val item = state.swipeQueue.getOrNull(state.swipeIndex)
    var pendingDelete by remember { mutableStateOf<GalleryItem?>(null) }
    pendingDelete?.let { target ->
        DeleteConfirmationDialog(
            title = stringResource(R.string.delete_cloud_title),
            message = stringResource(R.string.delete_cloud_confirm, target.displayName),
            onDismiss = { pendingDelete = null },
            onConfirm = { pendingDelete = null; viewModel.swipeDelete(target) },
        )
    }
    var dragX by remember(item?.id, item?.source) { mutableStateOf(0f) }
    val animatedDragX by animateFloatAsState(
        targetValue = dragX,
        animationSpec = movementSpec(spring(dampingRatio = 0.7f, stiffness = 360f)),
        label = "swipeCard",
    )
    val marking = animatedDragX < -20f
    // The queue drops deleted items, so it holds kept + remaining; everything ever
    // queued is that plus the deletions.
    val reviewed = state.swipeIndex + state.swipeDeletedCount
    val total = state.swipeQueue.size + state.swipeDeletedCount

    Column(Modifier.fillMaxSize()) {
        ScreenHeader(
            eyebrow = stringResource(R.string.eyebrow_clean_up),
            title = stringResource(R.string.tab_swipe),
            actions = {
                Mono("$reviewed / $total", size = 12)
            },
        )

        Column(Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = 14.dp)) {
            PanelProgress(if (total > 0) reviewed.toFloat() / total else 0f)
            Spacer(Modifier.height(10.dp))
            Row(Modifier.fillMaxWidth()) {
                Mono(
                    stringResource(R.string.swipe_kept, state.swipeIndex).uppercase(),
                    modifier = Modifier.weight(1f),
                    size = 11,
                )
                Mono(stringResource(R.string.swipe_marked, state.swipeDeletedCount).uppercase(), size = 11)
            }
        }

        if (item == null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text(
                    stringResource(R.string.no_cloud_photos),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    fontSize = 13.sp,
                )
            }
        } else {
            Column(
                Modifier.fillMaxSize().padding(horizontal = 20.dp, vertical = 22.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                val cardShape = RoundedCornerShape(12.dp)
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .clip(cardShape)
                        .background(MaterialTheme.colorScheme.surfaceVariant)
                        // The DELETE state is a hairline red frame, not a pink wash.
                        .border(
                            1.dp,
                            if (marking) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.outlineVariant,
                            cardShape,
                        )
                        .pointerInput(item.id, item.source) {
                            detectDragGestures(
                                onDrag = { change, dragAmount ->
                                    change.consume()
                                    dragX += dragAmount.x
                                },
                                onDragEnd = {
                                    when {
                                        dragX > 140f -> viewModel.swipeKeep()
                                        dragX < -140f -> pendingDelete = item
                                    }
                                    dragX = 0f
                                },
                                onDragCancel = { dragX = 0f },
                            )
                        }
                        .graphicsLayer {
                            translationX = animatedDragX
                            rotationZ = animatedDragX / 28f
                        },
                ) {
                    ProgressivePhoto(
                        item = item,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize(),
                    )
                    Mono(
                        if (marking) {
                            stringResource(R.string.swipe_marked_delete).uppercase()
                        } else {
                            stringResource(R.string.swipe_keep).uppercase()
                        },
                        color = if (marking) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                        size = 11,
                        modifier = Modifier
                            .align(Alignment.TopStart)
                            .padding(16.dp),
                    )
                    Column(
                        Modifier
                            .align(Alignment.BottomStart)
                            .fillMaxWidth()
                            .padding(16.dp),
                    ) {
                        Text(
                            item.displayName,
                            color = MaterialTheme.colorScheme.onBackground,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Spacer(Modifier.height(4.dp))
                        Mono(
                            listOf(
                                formatBytes(item.sizeBytes),
                                shortDate(item.takenAtMillis),
                                if (item.isUploaded) "" else stringResource(R.string.swipe_not_uploaded),
                            ).filter { it.isNotBlank() }.joinToString(" · ").uppercase(),
                            size = 11,
                        )
                    }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    DangerButton(stringResource(R.string.action_delete), { pendingDelete = item }, Modifier.weight(1f))
                    SolidButton(stringResource(R.string.swipe_keep), { viewModel.swipeKeep() }, Modifier.weight(1f))
                }
            }
        }
    }
}

@GalleryPreview
@Composable
private fun SwipeReviewScreenPreview() = GalleryPreviewSurface {
    val items = previewItems(8)
    SwipeReviewScreen(
        previewState(items).copy(tab = GalleryTab.Swipe, swipeQueue = items, swipeIndex = 2),
        previewViewModel(),
    )
}
