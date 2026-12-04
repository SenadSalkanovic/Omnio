package com.example.gallery

import android.app.Activity
import android.widget.NumberPicker
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material3.Icon
import androidx.compose.material3.RadioButton
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.ImeAction
import com.example.gallery.ui.theme.appearanceColors
import androidx.compose.foundation.background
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.gallery.ui.theme.Synced
import com.example.gallery.ui.theme.AppearancePalette
import com.example.gallery.ui.theme.AppearanceStyle
import com.example.gallery.ui.theme.ThemeMode

@Composable
fun SettingsScreen(
    state: GalleryState,
    viewModel: GalleryViewModel,
    onDeleteUploadedLocalCopies: () -> Unit,
) = SettingsContent(state, viewModel, onDeleteUploadedLocalCopies, SettingsPage.HOME)

@Composable
private fun SettingsContent(
    state: GalleryState,
    viewModel: GalleryViewModel,
    onDeleteUploadedLocalCopies: () -> Unit,
    initialPage: SettingsPage,
) {
    val context = LocalContext.current
    val isPreview = LocalInspectionMode.current
    var page by rememberSaveable { mutableStateOf(initialPage) }
    val pageState = rememberSaveableStateHolder()
    var confirmLocalDelete by remember { mutableStateOf(false) }
    if (!isPreview) {
        BackHandler(enabled = page != SettingsPage.HOME) { page = SettingsPage.HOME }
    }
    val paletteLabels = listOf(R.string.palette_forest, R.string.palette_ocean, R.string.palette_sand, R.string.palette_graphite, R.string.palette_oled, R.string.palette_midnight, R.string.palette_burgundy, R.string.palette_mono, R.string.palette_phosphor)
    val styleLabels = listOf(R.string.style_classic, R.string.style_terminal, R.string.style_minimal, R.string.style_bohemian, R.string.style_maximal)
    var serverUrl by rememberSaveable(state.serverUrl) { mutableStateOf(state.serverUrl) }
    var username by rememberSaveable(state.username) { mutableStateOf(state.username) }
    var password by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmation by remember { mutableStateOf("") }
    var intervalValue by remember(state.autoUploadIntervalSeconds) {
        mutableStateOf(uploadIntervalValue(state.autoUploadIntervalSeconds).toString())
    }
    var intervalUnitHours by remember(state.autoUploadIntervalSeconds) {
        mutableStateOf(uploadIntervalUsesHours(state.autoUploadIntervalSeconds))
    }

    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        ScreenHeader(
            eyebrow = listOf(state.username, serverHost(state.serverUrl))
                .filter { it.isNotBlank() }
                .joinToString(" · "),
            title = stringResource(page.title),
            onBack = if (page == SettingsPage.HOME) null else ({ page = SettingsPage.HOME }),
        )

        pageState.SaveableStateProvider(page.name) {
            LazyColumn(
                state = rememberLazyListState(),
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 32.dp),
            ) {
                if (page == SettingsPage.HOME || page == SettingsPage.STORAGE) item {
                    SectionRule(stringResource(R.string.storage))
                    Row(Modifier.fillMaxWidth().padding(top = 16.dp), verticalAlignment = Alignment.Bottom) {
                        Text(
                            formatBytes(state.usedBytes),
                            color = MaterialTheme.colorScheme.onBackground,
                            fontSize = 26.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f),
                        )
                        Mono(stringResource(R.string.storage_of, formatBytes(state.quotaBytes)).uppercase())
                    }
                    Spacer(Modifier.height(12.dp))
                    PanelProgress(
                        if (state.quotaBytes > 0L) state.usedBytes.toFloat() / state.quotaBytes.toFloat() else 0f,
                    )
                }

                if (page == SettingsPage.HOME) item {
                    Spacer(Modifier.height(16.dp))
                    SettingsDestination(stringResource(R.string.backup), uploadScheduleSubtitle(context, state)) { page = SettingsPage.BACKUP }
                    SettingsDestination(stringResource(R.string.settings_storage_phone), stringResource(if (state.deleteLocalAfterUpload) R.string.delete_local_on else R.string.delete_local_off)) { page = SettingsPage.STORAGE }
                    SettingsDestination(stringResource(R.string.settings_appearance_language), listOf(stringResource(paletteLabels[state.appearancePalette.ordinal]), stringResource(styleLabels[state.appearanceStyle.ordinal])).joinToString(" · ")) { page = SettingsPage.APPEARANCE }
                    SettingsDestination(stringResource(R.string.settings_account_server), listOf(state.username, serverHost(state.serverUrl)).filter { it.isNotBlank() }.joinToString(" · ")) { page = SettingsPage.ACCOUNT }
                    SettingsDestination(stringResource(R.string.settings_about_updates), stringResource(R.string.app_update_current, BuildConfig.VERSION_NAME)) { page = SettingsPage.ABOUT }
                }

                if (page == SettingsPage.APPEARANCE) item {
                    SectionRule(stringResource(R.string.appearance))
                    Spacer(Modifier.height(16.dp))
                    FieldLabel(stringResource(R.string.theme))
                    val themes = listOf(ThemeMode.SYSTEM, ThemeMode.LIGHT, ThemeMode.DARK)
                    SegmentedPills(
                        options = listOf(
                            stringResource(R.string.theme_system),
                            stringResource(R.string.theme_light),
                            stringResource(R.string.theme_dark),
                        ),
                        selectedIndex = themes.indexOf(state.themeMode).coerceAtLeast(0),
                        onSelect = { viewModel.setThemeMode(themes[it]) },
                    )
                    Spacer(Modifier.height(18.dp))
                    FieldLabel(stringResource(R.string.appearance_palette))
                    val palettes = AppearancePalette.entries
                    val dark = when (state.themeMode) {
                        ThemeMode.SYSTEM -> isSystemInDarkTheme()
                        ThemeMode.DARK -> true
                        ThemeMode.LIGHT -> false
                    }
                    Column(Modifier.selectableGroup()) {
                        palettes.chunked(2).forEach { row ->
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                row.forEach { palette ->
                                    val colors = appearanceColors(palette, dark)
                                    val selected = state.appearancePalette == palette
                                    Column(
                                        Modifier.weight(1f).clip(MaterialTheme.shapes.medium)
                                            .background(if (selected) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant)
                                            .selectable(selected, role = Role.RadioButton) { viewModel.setAppearance(palette, state.appearanceStyle) }
                                            .padding(12.dp),
                                    ) {
                                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            listOf(colors.primary, colors.background, colors.surfaceVariant).forEach { color ->
                                                Box(Modifier.size(18.dp).clip(CircleShape).background(color))
                                            }
                                        }
                                        Spacer(Modifier.height(8.dp))
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Text(stringResource(paletteLabels[palette.ordinal]), modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                                            if (selected) Icon(Icons.Outlined.Check, null, modifier = Modifier.size(18.dp))
                                        }
                                    }
                                }
                                if (row.size == 1) Spacer(Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(8.dp))
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                    FieldLabel(stringResource(R.string.appearance_style))
                    Text(
                        stringResource(R.string.appearance_web_styles_hint),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(bottom = 8.dp),
                    )
                    val styles = AppearanceStyle.entries
                    styles.chunked(2).forEach { row ->
                        SegmentedPills(
                            options = row.map { stringResource(styleLabels[styles.indexOf(it)]) },
                            selectedIndex = row.indexOf(state.appearanceStyle),
                            onSelect = { viewModel.setAppearance(state.appearancePalette, row[it]) },
                        )
                        Spacer(Modifier.height(6.dp))
                    }
                    Spacer(Modifier.height(18.dp))
                    FieldLabel(stringResource(R.string.language))
                    // Language names stay in their own language on purpose.
                    val tags = listOf("", "en", "sl", "hr")
                    val languages = listOf(stringResource(R.string.language_system), "English", "Slovenščina", "Hrvatski")
                    val selectedLanguage = if (isPreview) "" else AppLocale.get(context)
                    Column(Modifier.selectableGroup()) {
                        tags.forEachIndexed { index, tag ->
                            Row(
                                Modifier.fillMaxWidth().selectable(selectedLanguage == tag, role = Role.RadioButton) {
                                    if (!isPreview && AppLocale.get(context) != tag) {
                                        AppLocale.set(context, tag)
                                        (context as? Activity)?.recreate()
                                    }
                                }.padding(vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(languages[index], modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
                                RadioButton(selected = selectedLanguage == tag, onClick = null)
                            }
                        }
                    }
                }

                if (page == SettingsPage.BACKUP) item {
                    SectionRule(stringResource(R.string.backup))
                    Row(Modifier.fillMaxWidth().padding(top = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            Modifier
                                .size(6.dp)
                                .clip(CircleShape)
                                .background(if (state.autoUpload) Synced else MaterialTheme.colorScheme.onSurfaceVariant),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            uploadScheduleSubtitle(context, state),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            fontSize = 12.5.sp,
                        )
                    }
                    Spacer(Modifier.height(14.dp))
                    SegmentedPills(
                        options = listOf(
                            stringResource(R.string.mode_manual),
                            stringResource(R.string.mode_interval),
                            stringResource(R.string.mode_window),
                        ),
                        selectedIndex = when {
                            !state.autoUpload -> 0
                            !state.autoUploadUseWindow -> 1
                            else -> 2
                        },
                        onSelect = { index ->
                            when (index) {
                                0 -> viewModel.setAutoUpload(false)
                                1 -> {
                                    viewModel.setAutoUploadUseWindow(false)
                                    viewModel.setAutoUpload(true)
                                }
                                else -> {
                                    viewModel.setAutoUploadUseWindow(true)
                                    viewModel.setAutoUpload(true)
                                }
                            }
                        },
                    )
                    if (state.autoUpload) {
                        Spacer(Modifier.height(18.dp))
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Bottom) {
                            UnderlineField(
                                label = stringResource(R.string.check_every),
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done),
                                value = intervalValue,
                                onValueChange = { value ->
                                    intervalValue = value.filter { it.isDigit() }.take(4)
                                    intervalValue.toIntOrNull()?.let { viewModel.setAutoUploadInterval(intervalSeconds(it, intervalUnitHours)) }
                                },
                                mono = true,
                                modifier = Modifier.weight(1f),
                            )
                            Spacer(Modifier.width(16.dp))
                            SegmentedPills(
                                options = listOf(stringResource(R.string.minutes), stringResource(R.string.hours)),
                                selectedIndex = if (intervalUnitHours) 1 else 0,
                                onSelect = { index ->
                                    intervalUnitHours = index == 1
                                    intervalValue.toIntOrNull()?.let { viewModel.setAutoUploadInterval(intervalSeconds(it, index == 1)) }
                                },
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                    if (state.autoUpload && state.autoUploadUseWindow) {
                        Spacer(Modifier.height(18.dp))
                        Column {
                            SettingsDestination(stringResource(R.string.from_hour), hourLabel(state.autoUploadStartHour)) {
                                showHourPicker(context, R.string.from_hour, state.autoUploadStartHour) { hour ->
                                    viewModel.setAutoUploadWindow(hour, state.autoUploadEndHour)
                                }
                            }
                            SettingsDestination(stringResource(R.string.to_hour), hourLabel(state.autoUploadEndHour)) {
                                showHourPicker(context, R.string.to_hour, state.autoUploadEndHour) { hour ->
                                    viewModel.setAutoUploadWindow(state.autoUploadStartHour, hour)
                                }
                            }
                        }
                    }
                    Spacer(Modifier.height(18.dp))
                    SolidButton(stringResource(R.string.upload_now), { viewModel.enqueueAutoUpload() }, Modifier.fillMaxWidth())
                    val batteryExempt = remember { isIgnoringBatteryOptimizations(context) }
                    if (state.autoUpload && !batteryExempt) {
                        Spacer(Modifier.height(10.dp))
                        GhostButton(
                            stringResource(R.string.allow_background_button),
                            { requestIgnoreBatteryOptimizations(context) },
                            Modifier.fillMaxWidth(),
                        )
                    }
                }

                if (page == SettingsPage.STORAGE) item {
                    SectionRule(stringResource(R.string.on_this_phone))
                    ToggleRow(
                        title = stringResource(R.string.delete_local_title),
                        subtitle = if (state.deleteLocalAfterUpload) {
                            stringResource(R.string.delete_local_on)
                        } else {
                            stringResource(R.string.delete_local_off)
                        },
                        checked = state.deleteLocalAfterUpload,
                        onCheckedChange = { if (it) confirmLocalDelete = true else viewModel.setDeleteLocalAfterUpload(false) },
                    )
                    Hairline()
                    ToggleRow(
                        title = stringResource(R.string.keep_lowres_title),
                        subtitle = stringResource(R.string.keep_lowres_subtitle),
                        checked = state.keepLowResCopies,
                        onCheckedChange = { viewModel.setKeepLowResCopies(it) },
                    )
                    if (state.pendingDeleteCount > 0) {
                        DangerButton(
                            stringResource(R.string.delete_uploaded_copies, state.pendingDeleteCount),
                            onDeleteUploadedLocalCopies,
                            Modifier.fillMaxWidth(),
                        )
                    }
                }

                if (page == SettingsPage.ABOUT) item {
                    SectionRule(stringResource(R.string.app_update))
                    val update = state.availableUpdate
                    Row(Modifier.fillMaxWidth().padding(top = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                stringResource(R.string.app_update_current, BuildConfig.VERSION_NAME),
                                color = MaterialTheme.colorScheme.onSurface,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                            )
                            Spacer(Modifier.height(3.dp))
                            Mono(
                                if (update != null) {
                                    stringResource(R.string.app_update_available, update.versionName).uppercase()
                                } else {
                                    stringResource(R.string.app_update_up_to_date).uppercase()
                                },
                            )
                        }
                        Spacer(Modifier.width(12.dp))
                        if (update == null) {
                            GhostButton(
                                stringResource(R.string.app_update_check_short),
                                { viewModel.checkForUpdate(manual = true) },
                                small = true,
                                enabled = !state.updateChecking,
                            )
                        }
                    }
                    if (update != null) {
                        if (update.notes.isNotBlank()) {
                            Spacer(Modifier.height(8.dp))
                            Text(
                                update.notes,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                fontSize = 12.5.sp,
                                lineHeight = 17.sp,
                            )
                        }
                        Spacer(Modifier.height(14.dp))
                        SolidButton(
                            state.updateDownloadPercent?.let { stringResource(R.string.app_update_downloading, it) }
                                ?: stringResource(R.string.app_update_install),
                            { viewModel.downloadAndInstallUpdate() },
                            Modifier.fillMaxWidth(),
                            enabled = state.updateDownloadPercent == null,
                        )
                    }
                }

                if (page == SettingsPage.ACCOUNT) item {
                    SectionRule(stringResource(R.string.server_sign_in))
                    Spacer(Modifier.height(16.dp))
                    UnderlineField(
                        label = stringResource(R.string.device_id),
                        value = state.deviceId,
                        onValueChange = {},
                        mono = true,
                        readOnly = true,
                    )
                    Spacer(Modifier.height(18.dp))
                    UnderlineField(
                        label = stringResource(R.string.server_url),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
                        value = serverUrl,
                        onValueChange = { serverUrl = it },
                        mono = true,
                    )
                    Spacer(Modifier.height(18.dp))
                    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
                        UnderlineField(
                            label = stringResource(R.string.username),
                            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Ascii),
                            value = username,
                            onValueChange = { username = it },
                        )
                        UnderlineField(
                            label = stringResource(R.string.password),
                            value = password,
                            onValueChange = { password = it },
                            password = true,
                        )
                    }
                    if (state.passwordChangeRequired) {
                        Spacer(Modifier.height(18.dp))
                        Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
                            UnderlineField(
                                label = stringResource(R.string.new_password),
                                value = newPassword,
                                onValueChange = { newPassword = it },
                                password = true,
                            )
                            UnderlineField(
                                label = stringResource(R.string.confirm_new_password),
                                value = confirmation,
                                onValueChange = { confirmation = it },
                                password = true,
                            )
                        }
                    }
                    Spacer(Modifier.height(24.dp))
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        SolidButton(
                            stringResource(R.string.update_login),
                            { viewModel.login(serverUrl, username, password, newPassword, confirmation) },
                            Modifier.weight(1f),
                        )
                        GhostButton(stringResource(R.string.action_logout), { viewModel.logout() })
                    }
                }
            }
        }
    }
    if (confirmLocalDelete) {
        DeleteConfirmationDialog(
            title = stringResource(R.string.delete_local_title),
            message = stringResource(R.string.delete_local_confirm),
            confirmLabel = stringResource(R.string.action_enable),
            onDismiss = { confirmLocalDelete = false },
            onConfirm = {
                confirmLocalDelete = false
                viewModel.setDeleteLocalAfterUpload(true)
            },
        )
    }
}

private enum class SettingsPage(val title: Int) {
    HOME(R.string.settings),
    BACKUP(R.string.backup),
    STORAGE(R.string.settings_storage_phone),
    APPEARANCE(R.string.settings_appearance_language),
    ACCOUNT(R.string.settings_account_server),
    ABOUT(R.string.settings_about_updates),
}

@Composable
private fun SettingsDestination(title: String, summary: String, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).padding(vertical = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
            Spacer(Modifier.height(4.dp))
            Text(summary, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Spacer(Modifier.width(12.dp))
        Icon(Icons.Outlined.ChevronRight, contentDescription = null)
    }
    Hairline()
}

@Composable
private fun FieldLabel(text: String) {
    Text(
        text,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        fontSize = 12.5.sp,
        modifier = Modifier.padding(bottom = 8.dp),
    )
}

private fun uploadScheduleSubtitle(context: android.content.Context, state: GalleryState): String {
    if (!state.autoUpload) return context.getString(R.string.schedule_manual_only)
    val interval = uploadIntervalLabel(context, state.autoUploadIntervalSeconds)
    if (!state.autoUploadUseWindow) return context.getString(R.string.schedule_checks_every, interval)
    return context.getString(
        R.string.schedule_checks_window,
        interval,
        hourLabel(state.autoUploadStartHour),
        hourLabel(state.autoUploadEndHour),
    )
}

private fun uploadIntervalValue(seconds: Int): Int = if (uploadIntervalUsesHours(seconds)) {
    (seconds / 3600).coerceAtLeast(1)
} else {
    (seconds / 60).coerceAtLeast(1)
}

private fun uploadIntervalUsesHours(seconds: Int): Boolean = seconds >= 3600 && seconds % 3600 == 0

private fun intervalSeconds(value: Int, hours: Boolean): Int {
    val count = value.coerceAtLeast(1)
    return if (hours) {
        (count * 3600).coerceAtMost(24 * 60 * 60)
    } else {
        (count * 60).coerceAtMost(24 * 60 * 60)
    }
}

private fun showHourPicker(context: android.content.Context, title: Int, hour: Int, onSelect: (Int) -> Unit) {
    val picker = NumberPicker(context).apply {
        minValue = 0
        maxValue = 23
        displayedValues = Array(24) { hourLabel(it) }
        value = hour
    }
    android.app.AlertDialog.Builder(context)
        .setTitle(title)
        .setView(picker)
        .setPositiveButton(android.R.string.ok) { _, _ -> picker.clearFocus(); onSelect(picker.value) }
        .setNegativeButton(android.R.string.cancel, null)
        .show()
}

private fun hourLabel(hour: Int): String = "${hour.coerceIn(0, 23).toString().padStart(2, '0')}:00"

@GalleryPreview
@Composable
private fun SettingsScreenPreview() = SettingsPagePreview(SettingsPage.HOME)

@GalleryPreview
@Composable
private fun BackupPreview() = SettingsPagePreview(SettingsPage.BACKUP)

@GalleryPreview
@Composable
private fun StoragePreview() = SettingsPagePreview(SettingsPage.STORAGE)

@GalleryPreview
@Composable
private fun AppearanceAndLanguagePreview() = SettingsPagePreview(SettingsPage.APPEARANCE)

@GalleryPreview
@Composable
private fun AccountAndServerPreview() = SettingsPagePreview(SettingsPage.ACCOUNT)

@GalleryPreview
@Composable
private fun AboutAndUpdatesPreview() = SettingsPagePreview(SettingsPage.ABOUT)

@Composable
private fun SettingsPagePreview(page: SettingsPage) = GalleryPreviewSurface {
    SettingsContent(
        state = previewState().copy(autoUpload = true, tab = GalleryTab.Menu),
        viewModel = previewViewModel(),
        onDeleteUploadedLocalCopies = {},
        initialPage = page,
    )
}
