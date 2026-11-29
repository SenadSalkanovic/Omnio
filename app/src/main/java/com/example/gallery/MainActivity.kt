package com.example.gallery

import android.content.Context
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.lifecycle.viewmodel.compose.viewModel
import com.example.gallery.ui.theme.GalleryTheme

class MainActivity : ComponentActivity() {
    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(AppLocale.wrap(newBase))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            val galleryViewModel: GalleryViewModel = viewModel()
            GalleryTheme(
                themeMode = galleryViewModel.state.themeMode,
                palette = galleryViewModel.state.appearancePalette,
                style = galleryViewModel.state.appearanceStyle,
            ) {
                GalleryApp(galleryViewModel)
            }
        }
    }
}
