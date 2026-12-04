package com.example.gallery

import android.provider.OpenableColumns
import android.view.ViewGroup
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.media3.common.Player
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.text.Cue
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
import androidx.media3.ui.SubtitleView
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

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
    val base = videoApiBase(item.cloudFullUri ?: item.fullUri)
    val subtitlesEnabled = item.isVideo && (base != null || item.source != MediaSource.CLOUD)
    val drivePreview = base?.takeIf {
        "/api/drive/" in it && item.isVideo && item.displayName.substringAfterLast('.').lowercase() in listOf("mp4", "mkv")
    }?.let { "$it/video-preview" }

    val dataSource = remember(item.authToken, item.deviceId) {
        // Media GETs authenticate by header here, not the browser's media cookie.
        val headers = buildMap {
            if (item.authToken.isNotBlank()) put("Authorization", "Bearer ${item.authToken}")
            if (item.deviceId.isNotBlank()) put("X-Device-Id", item.deviceId)
        }
        // DefaultDataSource dispatches by scheme: the authenticated HTTP factory for
        // cloud URLs, and content://-file:// locally, so on-device videos play too.
        DefaultDataSource.Factory(
            context,
            DefaultHttpDataSource.Factory()
                .setDefaultRequestProperties(headers)
                .setReadTimeoutMs(65_000)
                .setAllowCrossProtocolRedirects(true),
        )
    }
    val sourceFactory = remember(dataSource) { ProgressiveMediaSource.Factory(dataSource) }
    val player = remember(context, url, sourceFactory) {
        ExoPlayer.Builder(context).build().apply {
            if (subtitlesEnabled) trackSelectionParameters = trackSelectionParameters.buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build()
            setMediaSource(sourceFactory.createMediaSource(MediaItem.fromUri(url)))
            prepare()
            repeatMode = ExoPlayer.REPEAT_MODE_OFF
        }
    }
    var preparing by remember(player) { mutableStateOf(false) }
    var previewAttempted by remember(player) { mutableStateOf(false) }
    var embedded by remember(player) { mutableStateOf(emptyList<EmbeddedSubtitle>()) }
    var nativeTracks by remember(player) { mutableStateOf(emptyList<Tracks.Group>()) }
    var sidecar by remember(player) { mutableStateOf<VideoSubtitle?>(null) }
    var localSubtitle by remember(player) { mutableStateOf<VideoSubtitle?>(null) }
    var sidecarView by remember { mutableStateOf<SubtitleView?>(null) }
    var subtitleStatus by remember(player) { mutableStateOf<Int?>(null) }
    var menuOpen by remember(player) { mutableStateOf(false) }
    var pendingSubtitle by remember(player) { mutableStateOf<Job?>(null) }
    var resumeAfterPicker by remember(player) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val lifecycleOwner = LocalLifecycleOwner.current
    val currentPlaying by rememberUpdatedState(playing)

    fun selectSubtitle(subtitle: VideoSubtitle?, native: TrackSelectionOverride? = null) {
        subtitleStatus = null
        sidecar = subtitle
        val selection = player.trackSelectionParameters.buildUpon().clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, native == null)
        if (native != null) selection.setOverrideForType(native)
        player.trackSelectionParameters = selection.build()
    }

    fun loadSubtitle(load: suspend () -> VideoSubtitle, onLoaded: (VideoSubtitle) -> Unit = {}) {
        pendingSubtitle?.cancel()
        subtitleStatus = null
        pendingSubtitle = scope.launch {
            try {
                val subtitle = withContext(Dispatchers.IO) { load() }
                onLoaded(subtitle)
                selectSubtitle(subtitle)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                subtitleStatus = R.string.video_subtitles_error
            }
        }
    }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && resumeAfterPicker) {
            resumeAfterPicker = false
            player.playWhenReady = currentPlaying
        }
        if (uri != null) loadSubtitle({
            val name = context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            } ?: error("Missing subtitle name")
            val bytes = checkNotNull(context.contentResolver.openInputStream(uri)).use { it.readSubtitleBytes() }
            parseVideoSubtitle(name, bytes)
        }, { localSubtitle = it })
    }

    // Only the page the user is looking at plays; swiping away pauses rather than
    // tearing the player down, so coming back does not re-buffer from zero.
    LaunchedEffect(player, playing) { player.playWhenReady = playing }
    LaunchedEffect(player, sidecarView, sidecar, playing) {
        val view = sidecarView ?: return@LaunchedEffect
        val timeline = sidecar?.timeline
        view.setCues(emptyList())
        if (timeline == null || !playing) return@LaunchedEffect
        // Resolve cues from the video clock so a seek also shows any cue already in progress.
        var previous = emptyList<Cue>()
        while (true) {
            val cues = timeline.getCues(player.currentPosition * 1000)
            if (cues != previous) {
                view.setCues(cues)
                previous = cues
            }
            delay(50)
        }
    }

    val currentOnError by rememberUpdatedState(onError)
    LaunchedEffect(player, base) {
        if (subtitlesEnabled && base != null) {
            try {
                embedded = embeddedSubtitles(dataSource, base)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                if ((error as? HttpDataSource.InvalidResponseCodeException)?.responseCode != 404) {
                    subtitleStatus = R.string.video_subtitles_embedded_error
                }
            }
        }
    }
    LaunchedEffect(player, preparing) {
        if (preparing && drivePreview != null) {
            try {
                val preview = drivePlaybackPreview(dataSource, drivePreview)
                preparing = false
                player.setMediaSource(sourceFactory.createMediaSource(MediaItem.fromUri(preview)), player.currentPosition)
                player.prepare()
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                preparing = false
                currentOnError()
            }
        }
    }

    DisposableEffect(player, lifecycleOwner) {
        fun startPreview(): Boolean {
            if (drivePreview == null || previewAttempted) return false
            previewAttempted = true
            preparing = true
            return true
        }
        val listener = object : Player.Listener {
            override fun onPlayerError(error: PlaybackException) {
                if (preparing) return
                if (error.errorCode in 3000..4999 && startPreview()) return
                currentOnError()
            }

            override fun onTracksChanged(tracks: Tracks) {
                if (!subtitlesEnabled) return
                nativeTracks = tracks.groups.filter { it.type == C.TRACK_TYPE_TEXT && it.isSupported }
                if (!tracks.isEmpty && !tracks.isTypeSupported(C.TRACK_TYPE_VIDEO)) startPreview()
            }
        }
        player.addListener(listener)
        player.playerError?.let(listener::onPlayerError)
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP || event == Lifecycle.Event.ON_PAUSE) {
                player.playWhenReady = false
            }
            if (event == Lifecycle.Event.ON_RESUME && resumeAfterPicker) {
                resumeAfterPicker = false
                player.playWhenReady = currentPlaying
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            pendingSubtitle?.cancel()
            lifecycleOwner.lifecycle.removeObserver(observer)
            player.removeListener(listener)
            player.release()
        }
    }

    Column(modifier.background(Color.Black)) {
        if (subtitlesEnabled) {
            Box(Modifier.align(Alignment.CenterHorizontally)) {
                TextButton(onClick = { menuOpen = true }, enabled = !preparing) {
                    Text(stringResource(R.string.video_subtitles), color = Color.White)
                }
                DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                    DropdownMenuItem(text = { Text(stringResource(R.string.video_subtitles_off)) }, onClick = {
                        menuOpen = false
                        pendingSubtitle?.cancel()
                        selectSubtitle(null)
                    })
                    embedded.forEach { track ->
                        val language = track.language.takeUnless { it == "und" }.orEmpty()
                        val localizedLanguage = Locale.forLanguageTag(language).getDisplayLanguage()
                        val label = listOf(track.title, localizedLanguage.ifBlank { language })
                            .filter(String::isNotBlank).joinToString(" · ")
                            .ifBlank { stringResource(R.string.video_subtitles_track, track.id + 1) }
                        DropdownMenuItem(text = { Text(label) }, onClick = {
                            menuOpen = false
                            loadSubtitle({
                                val bytes = readVideoResource(dataSource, "$base/subtitles/${track.id}.vtt")
                                parseVideoSubtitle("subtitle.vtt", bytes)
                            })
                        })
                    }
                    if (embedded.isEmpty()) nativeTracks.forEachIndexed { index, group ->
                        val format = group.getTrackFormat(0)
                        val label = format.label ?: format.language ?: stringResource(R.string.video_subtitles_track, index + 1)
                        DropdownMenuItem(text = { Text(label) }, onClick = {
                            menuOpen = false
                            pendingSubtitle?.cancel()
                            selectSubtitle(null, TrackSelectionOverride(group.mediaTrackGroup, 0))
                        })
                    }
                    localSubtitle?.let { subtitle ->
                        DropdownMenuItem(text = { Text(subtitle.name) }, onClick = {
                            menuOpen = false
                            pendingSubtitle?.cancel()
                            selectSubtitle(subtitle)
                        })
                    }
                    DropdownMenuItem(text = { Text(stringResource(R.string.video_subtitles_add)) }, onClick = {
                        menuOpen = false
                        resumeAfterPicker = player.playWhenReady
                        picker.launch("*/*")
                    })
                }
            }
            val status = if (preparing) R.string.video_preparing else subtitleStatus
            if (status != null) Text(
                stringResource(status),
                Modifier.align(Alignment.CenterHorizontally).padding(horizontal = 12.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
                color = Color.White,
            )
        }
        AndroidView(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            factory = { ctx ->
                PlayerView(ctx).apply {
                    useController = true
                    setShutterBackgroundColor(Color.Black.toArgb())
                    layoutParams = ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT,
                    )
                    if (subtitlesEnabled) {
                        val content = findViewById<ViewGroup>(androidx.media3.ui.R.id.exo_content_frame)
                        sidecarView = SubtitleView(ctx).apply {
                            setUserDefaultStyle()
                            setUserDefaultTextSize()
                            content.addView(this, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                        }
                    }
                }
            },
            update = { it.player = player },
            onRelease = { it.player = null },
        )
    }
}
