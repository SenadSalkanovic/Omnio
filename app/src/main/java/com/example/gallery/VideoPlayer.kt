package com.example.gallery

import android.view.ViewGroup
import androidx.annotation.OptIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.media3.common.Player
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView

/**
 * Streams a cloud video.
 *
 * ExoPlayer pulls the file in small pieces with HTTP Range requests and starts
 * playing once a few seconds are buffered — it never downloads the whole file up
 * front. The server already answers ranges with 206, so no segmenting is needed
 * on either side.
 *
 * [GalleryItem.previewUri] (the server's 720p transcode) is preferred over the
 * original: a phone-camera 4K original is often an order of magnitude larger and
 * may use a profile the device cannot decode.
 */
// PlayerView and the data-source/media-source factories are all @UnstableApi in
// Media3 — the opt-in is required to use them at all, not a warning to silence.
@OptIn(UnstableApi::class)
@Composable
fun VideoPlayer(
    item: GalleryItem,
    playing: Boolean,
    modifier: Modifier = Modifier,
    onError: () -> Unit = {},
) {
    val context = LocalContext.current
    val url = item.previewUri ?: item.cloudFullUri ?: item.fullUri

    val player = remember(url, item.authToken, item.deviceId) {
        // Media GETs authenticate by header here, not the browser's media cookie.
        val headers = buildMap {
            if (item.authToken.isNotBlank()) put("Authorization", "Bearer ${item.authToken}")
            if (item.deviceId.isNotBlank()) put("X-Device-Id", item.deviceId)
        }
        // DefaultDataSource dispatches by scheme: the authenticated HTTP factory for
        // cloud URLs, and content://-file:// locally, so on-device videos play too.
        val dataSource = DefaultDataSource.Factory(
            context,
            DefaultHttpDataSource.Factory()
                .setDefaultRequestProperties(headers)
                .setAllowCrossProtocolRedirects(true),
        )
        ExoPlayer.Builder(context).build().apply {
            setMediaSource(ProgressiveMediaSource.Factory(dataSource).createMediaSource(MediaItem.fromUri(url)))
            prepare()
            repeatMode = ExoPlayer.REPEAT_MODE_OFF
        }
    }

    // Only the page the user is looking at plays; swiping away pauses rather than
    // tearing the player down, so coming back does not re-buffer from zero.
    LaunchedEffect(player, playing) { player.playWhenReady = playing }

    val lifecycleOwner = LocalLifecycleOwner.current
    val currentOnError by rememberUpdatedState(onError)
    DisposableEffect(player, lifecycleOwner) {
        val listener = object : Player.Listener {
            override fun onPlayerError(error: androidx.media3.common.PlaybackException) { currentOnError() }
        }
        player.addListener(listener)
        if (player.playerError != null) currentOnError()
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP || event == Lifecycle.Event.ON_PAUSE) {
                player.playWhenReady = false
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            player.removeListener(listener)
            player.release()
        }
    }

    AndroidView(
        modifier = modifier,
        factory = { ctx ->
            PlayerView(ctx).apply {
                this.player = player
                useController = true
                setShutterBackgroundColor(Color.Black.toArgb())
                layoutParams = ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                )
            }
        },
        onRelease = { it.player = null },
    )
}
