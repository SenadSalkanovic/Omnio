package com.example.gallery.ui.theme

import android.app.Activity
import android.provider.Settings
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat

enum class ThemeMode { SYSTEM, LIGHT, DARK }

@Composable
fun GalleryTheme(
    themeMode: ThemeMode = ThemeMode.SYSTEM,
    palette: AppearancePalette = AppearancePalette.FOREST,
    style: AppearanceStyle = AppearanceStyle.CLASSIC,
    content: @Composable () -> Unit,
) {
    val dark = when (themeMode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.DARK -> true
        ThemeMode.LIGHT -> false
    }
    val colorScheme = appearanceColors(palette, dark)
    val radius = when (style) {
        AppearanceStyle.TERMINAL -> 2.dp
        AppearanceStyle.MINIMAL -> 3.dp
        AppearanceStyle.BOHEMIAN -> 28.dp
        AppearanceStyle.MAXIMAL -> 6.dp
        AppearanceStyle.CLASSIC -> 10.dp
    }
    val bodyFamily = if (style == AppearanceStyle.TERMINAL) FontFamily.Monospace else FontFamily.Default
    val headingFamily = if (style == AppearanceStyle.BOHEMIAN) FontFamily.Serif else bodyFamily
    val typography = Typography.copy(
        bodyLarge = Typography.bodyLarge.copy(fontFamily = bodyFamily),
        bodyMedium = Typography.bodyMedium.copy(fontFamily = bodyFamily),
        bodySmall = Typography.bodySmall.copy(fontFamily = bodyFamily),
        labelLarge = Typography.labelLarge.copy(fontFamily = bodyFamily),
        labelMedium = Typography.labelMedium.copy(fontFamily = bodyFamily),
        labelSmall = Typography.labelSmall.copy(fontFamily = bodyFamily),
        headlineSmall = Typography.headlineSmall.copy(fontFamily = headingFamily, fontWeight = if (style == AppearanceStyle.MAXIMAL) FontWeight.ExtraBold else FontWeight.Medium),
    )

    val context = LocalContext.current
    val view = LocalView.current
    // ponytail: read once per composition root. Toggling "Remove animations" while
    // the app is foregrounded won't take effect until relaunch — register a
    // ContentObserver on ANIMATOR_DURATION_SCALE if that ever matters.
    // Layoutlib has no settings provider, so previews skip the read.
    val reducedMotion = remember(context) {
        !view.isInEditMode &&
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }

    if (!view.isInEditMode) {
        SideEffect {
            val window = (view.context as Activity).window
            val lightBars = colorScheme.background.luminance() > 0.5f
            val controller = WindowCompat.getInsetsController(window, view)
            controller.isAppearanceLightStatusBars = lightBars
            controller.isAppearanceLightNavigationBars = lightBars
        }
    }

    CompositionLocalProvider(LocalReducedMotion provides reducedMotion) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = typography,
            shapes = Shapes(small = RoundedCornerShape(radius), medium = RoundedCornerShape(radius), large = RoundedCornerShape(radius)),
            content = content,
        )
    }
}
