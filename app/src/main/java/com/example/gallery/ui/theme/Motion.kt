package com.example.gallery.ui.theme

import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.snap
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf

/**
 * True when the user has turned system animations off — Settings > Accessibility >
 * Remove animations, or Developer options > Animator duration scale = 0.
 *
 * Compose honours this for its own window transitions but not for `animate*AsState`,
 * so every movement spec in the app has to ask. Provided by [GalleryTheme].
 */
val LocalReducedMotion = staticCompositionLocalOf { false }

/**
 * Wraps a spec that moves something on screen. Under reduced motion the movement
 * collapses to an instant jump; the end state is identical either way.
 *
 * Only for movement. Colour and alpha changes aid comprehension and should keep
 * their spec — reduced motion means fewer and gentler, not none.
 */
@Composable
@ReadOnlyComposable
fun <T> movementSpec(spec: AnimationSpec<T>): AnimationSpec<T> =
    if (LocalReducedMotion.current) snap() else spec
