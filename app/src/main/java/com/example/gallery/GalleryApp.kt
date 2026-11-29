package com.example.gallery

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import androidx.lifecycle.viewmodel.compose.viewModel
import com.example.gallery.ui.theme.LocalReducedMotion
import kotlinx.coroutines.launch

@Composable
fun GalleryApp(viewModel: GalleryViewModel = viewModel()) {
    val state = viewModel.state
    val context = LocalContext.current
    val snackbarHostState = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val settingsState = rememberSaveableStateHolder()
    var deleteItem by remember { mutableStateOf<GalleryItem?>(null) }
    var hasPermission by remember { mutableStateOf(hasReadPermission(context)) }
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        hasPermission = hasReadPermission(context)
        viewModel.refresh()
    }
    val notificationPermissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    val deleteLocalCopiesLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartIntentSenderForResult(),
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            viewModel.finishPendingLocalDelete()
        } else {
            viewModel.refreshPendingDeleteCount()
        }
    }
    val driveUploadLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        viewModel.uploadDriveFiles(uris)
    }

    LaunchedEffect(Unit) {
        viewModel.initialize()
        if (!hasPermission) {
            permissionLauncher.launch(readPermissions())
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    LaunchedEffect(state.message) {
        state.message?.let {
            scope.launch { snackbarHostState.showSnackbar(it) }
            viewModel.clearMessage()
        }
    }

    BackHandler(enabled = state.selectedItem != null || state.selectionMode || state.driveSelectionMode || state.currentAlbum != null || state.tab != GalleryTab.Pictures) {
        when {
            state.selectedItem != null -> viewModel.openItem(null)
            state.driveSelectionMode -> viewModel.clearDriveSelection()
            state.selectionMode -> viewModel.clearSelection()
            state.currentAlbum != null -> viewModel.closeAlbum()
            state.tab == GalleryTab.Drive && state.driveParentId != null -> viewModel.navigateUpDrive()
            state.tab != GalleryTab.Pictures -> viewModel.selectTab(GalleryTab.Pictures)
        }
    }

    // Only the viewer forces black — it is the one screen that hardcodes light-on-dark
    // chrome. Swipe is an ordinary panel screen now and has to follow the theme, or it
    // renders dark text on black in the light scheme.
    val viewerOpen = state.selectedItem != null
    val chromeColor by animateColorAsState(
        if (viewerOpen) Color.Black else MaterialTheme.colorScheme.background,
        tween(220),
        label = "chromeColor",
    )
    Surface(color = chromeColor, modifier = Modifier.fillMaxSize()) {
        Scaffold(
            containerColor = chromeColor,
            snackbarHost = { SnackbarHost(snackbarHostState) },
            bottomBar = {
                if (state.isLoggedIn && state.selectedItem == null) {
                    GalleryBottomBar(state.tab) { viewModel.selectTab(it) }
                }
            },
        ) { padding ->
            Box(Modifier.padding(padding).fillMaxSize().background(chromeColor)) {
                // The viewer is an overlay, not a branch of this `when`: the
                // gallery stays composed underneath, so its scroll position and
                // loaded thumbnails survive opening a photo and coming back.
                when {
                    !state.isLoggedIn -> LoginScreen(state, viewModel)
                    state.tab == GalleryTab.Menu -> settingsState.SaveableStateProvider(state.username + "@" + state.serverUrl) {
                        SettingsScreen(
                            state = state,
                            viewModel = viewModel,
                            onDeleteUploadedLocalCopies = {
                                viewModel.preparePendingDeleteRequest { request ->
                                    deleteLocalCopiesLauncher.launch(request)
                                }
                            },
                        )
                    }
                    state.tab == GalleryTab.Swipe -> SwipeReviewScreen(state, viewModel)
                    state.tab == GalleryTab.Drive -> DriveScreen(
                        state = state,
                        viewModel = viewModel,
                        onPickFiles = { driveUploadLauncher.launch(arrayOf("*/*")) },
                    )
                    state.tab == GalleryTab.Albums -> AlbumsScreen(state, viewModel)
                    else -> GalleryScreen(state, viewModel)
                }
                if (state.isLoggedIn) state.temporaryShare?.takeIf { it.visible }?.let { sharing ->
                    TemporaryShareDialog(
                        state = sharing,
                        onCreate = viewModel::createTemporaryShare,
                        onDismiss = viewModel::dismissTemporaryShare,
                        onRevoke = viewModel::revokeTemporaryShare,
                    )
                }
                deleteItem?.let { item ->
                    DeleteConfirmationDialog(
                        title = stringResource(R.string.action_delete),
                        message = stringResource(if (item.source == MediaSource.LOCAL) R.string.delete_phone_confirm else R.string.delete_cloud_confirm, item.displayName),
                        onDismiss = { deleteItem = null },
                        onConfirm = { deleteItem = null; viewModel.deleteSelected(item) },
                    )
                }
                // Under reduced motion the fade stays — it still explains that the
                // viewer replaced the grid — but the scale, which is pure movement, goes.
                val reducedMotion = LocalReducedMotion.current
                AnimatedVisibility(
                    visible = state.isLoggedIn && state.selectedItem != null,
                    enter = fadeIn(tween(200)).let {
                        if (reducedMotion) it else it + scaleIn(initialScale = 0.92f, animationSpec = tween(200))
                    },
                    exit = fadeOut(tween(160)).let {
                        if (reducedMotion) it else it + scaleOut(targetScale = 0.92f, animationSpec = tween(160))
                    },
                ) {
                    ViewerScreen(
                        items = state.items,
                        selected = state.selectedItem,
                        onBack = { viewModel.openItem(null) },
                        onSelect = { viewModel.openItem(it) },
                        onDownloadFullRes = { viewModel.downloadFullResolution(state.selectedItem) },
                        onShare = { viewModel.shareSelected(context) },
                        onFavorite = { viewModel.toggleFavorite(state.selectedItem) },
                        onDelete = { deleteItem = state.selectedItem },
                    )
                }
            }
        }
    }
}
