// Hallmark: native app screen, existing Gallery tokens and Material controls. No web/CSS renderer.
package com.example.gallery

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import com.example.gallery.ui.theme.AppearancePalette
import com.example.gallery.ui.theme.AppearanceStyle
import com.example.gallery.ui.theme.GalleryTheme
import com.example.gallery.ui.theme.ThemeMode
import kotlinx.coroutines.delay
import java.text.DateFormat
import java.util.Date

@Composable
fun TemporaryShareDialog(
    state: TemporaryShareDialogState,
    onCreate: (String) -> Unit,
    onDismiss: () -> Unit,
    onRevoke: () -> Unit,
) {
    val context = LocalContext.current
    // Never rememberSaveable: passwords and links must not enter saved-instance state.
    var password by remember { mutableStateOf("") }
    var invalidPassword by remember { mutableStateOf(false) }
    var copied by remember(state.share?.url) { mutableStateOf(false) }
    var expired by remember(state.share?.id) { mutableStateOf(false) }
    val share = state.share
    LaunchedEffect(share?.expiresAtMillis) {
        val deadline = share?.expiresAtMillis ?: return@LaunchedEffect
        delay((deadline - System.currentTimeMillis()).coerceAtLeast(0))
        expired = true
    }
    val ready = share?.state == "ready" && !expired && !state.revoking && (share.expiresAtMillis ?: 0) > System.currentTimeMillis()
    val canCreate = !state.busy && share == null && state.items.isNotEmpty()
    val canRetry = !state.busy && share?.state == "preparing" && state.error != null
    AlertDialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn),
        shape = MaterialTheme.shapes.large,
        containerColor = MaterialTheme.colorScheme.surface,
        title = { Text(stringResource(R.string.temp_share_title), style = MaterialTheme.typography.headlineSmall) },
        text = {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                if (state.items.isNotEmpty()) Text(stringResource(R.string.temp_share_description, state.items.size), style = MaterialTheme.typography.bodyMedium)
                if (share == null && state.items.isNotEmpty()) {
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it; invalidPassword = false },
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(stringResource(R.string.password)) },
                        supportingText = { Text(stringResource(R.string.temp_share_password_hint)) },
                        isError = invalidPassword,
                        enabled = !state.busy,
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                        textStyle = MaterialTheme.typography.bodyLarge.copy(fontSize = 16.sp),
                    )
                }
                // Keep this live region in place so completion and failures are announced too.
                Column(Modifier.semantics { liveRegion = LiveRegionMode.Polite }) {
                    if (state.busy) Text(stringResource(if (state.revoking) R.string.temp_share_revoking else R.string.temp_share_preparing))
                    state.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                    if (ready) Text(stringResource(R.string.temp_share_until, DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(share!!.expiresAtMillis!!))))
                    if (expired || share?.state in listOf("expired", "revoked")) Text(stringResource(R.string.temp_share_unavailable))
                }
                if (ready) {
                    OutlinedTextField(
                        value = share!!.url.orEmpty(), onValueChange = {}, readOnly = true,
                        label = { Text(stringResource(R.string.temp_share_link)) }, modifier = Modifier.fillMaxWidth(),
                        textStyle = MaterialTheme.typography.bodyLarge.copy(fontSize = 16.sp),
                    )
                    SolidButton(
                        stringResource(if (copied) R.string.temp_share_copied else R.string.temp_share_copy),
                        {
                            if ((share.expiresAtMillis ?: 0) > System.currentTimeMillis()) {
                                val clip = ClipData.newPlainText(context.getString(R.string.temp_share_link), share.url)
                                if (Build.VERSION.SDK_INT >= 33) clip.description.extras = PersistableBundle().apply {
                                    putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                                }
                                context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
                                copied = true
                            }
                        }, Modifier.fillMaxWidth(),
                    )
                    GhostButton(stringResource(R.string.temp_share_send), {
                        if ((share.expiresAtMillis ?: 0) > System.currentTimeMillis()) {
                            val intent = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, share.url)
                            context.startActivity(Intent.createChooser(intent, context.getString(R.string.temp_share_send)))
                        }
                    }, Modifier.fillMaxWidth())
                }
                if (share != null && share.state in listOf("preparing", "ready") && !expired) {
                    DangerButton(stringResource(R.string.temp_share_revoke), onRevoke, Modifier.fillMaxWidth(), enabled = !state.revoking && (!state.busy || share.state == "preparing"))
                }
            }
        },
        confirmButton = {
            if (canCreate || canRetry) TextButton(onClick = {
                if (canRetry) onCreate("")
                else if (!validTemporarySharePassword(password)) invalidPassword = true
                else { val submitted = password; password = ""; onCreate(submitted) }
            }) { Text(stringResource(if (canRetry) R.string.temp_share_retry else R.string.temp_share_create)) }
        },
        dismissButton = {
            TextButton(onClick = { password = ""; onDismiss() }) { Text(stringResource(R.string.temp_share_close)) }
        },
    )
}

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
