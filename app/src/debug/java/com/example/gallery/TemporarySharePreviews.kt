package com.example.gallery

import androidx.compose.runtime.Composable
import androidx.compose.ui.tooling.preview.Preview
import com.example.gallery.ui.theme.AppearancePalette
import com.example.gallery.ui.theme.AppearanceStyle
import com.example.gallery.ui.theme.GalleryTheme
import com.example.gallery.ui.theme.ThemeMode

private val previewShareItems = listOf(TemporaryShareRef("media", "preview-id"))

@Preview(name = "Share password · Classic light", device = "id:pixel_7")
@Composable
private fun SharePasswordPreview() = GalleryTheme(themeMode = ThemeMode.LIGHT) {
    TemporaryShareDialog(TemporaryShareDialogState(previewShareItems), {}, {}, {})
}

@Preview(name = "Share link · Terminal dark", device = "id:pixel_7")
@Composable
private fun ShareReadyPreview() = GalleryTheme(
    themeMode = ThemeMode.DARK, palette = AppearancePalette.PHOSPHOR, style = AppearanceStyle.TERMINAL,
) {
    TemporaryShareDialog(TemporaryShareDialogState(
        previewShareItems,
        share = TemporaryShare("preview", "ready", "https://share.example.com/#${"a".repeat(43)}", System.currentTimeMillis() + 86_400_000L),
    ), {}, {}, {})
}

@Preview(name = "Preparing · Bohemian", device = "id:pixel_7")
@Composable
private fun SharePreparingPreview() = GalleryTheme(
    themeMode = ThemeMode.LIGHT, palette = AppearancePalette.SAND, style = AppearanceStyle.BOHEMIAN,
) {
    TemporaryShareDialog(TemporaryShareDialogState(
        previewShareItems, share = TemporaryShare("preview", "preparing"), busy = true,
    ), {}, {}, {})
}
