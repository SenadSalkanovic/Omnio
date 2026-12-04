package com.example.gallery

import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun LoginScreen(state: GalleryState, viewModel: GalleryViewModel) {
    var serverUrl by remember(state.serverUrl) { mutableStateOf(state.serverUrl) }
    var username by remember(state.username) { mutableStateOf(state.username) }
    var password by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirmation by remember { mutableStateOf("") }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 28.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Eyebrow(serverHost(serverUrl))
        Spacer(Modifier.height(6.dp))
        Text(
            stringResource(R.string.app_name),
            color = MaterialTheme.colorScheme.onBackground,
            fontSize = 30.sp,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(28.dp))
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
        UnderlineField(
            label = stringResource(R.string.username),
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Ascii),
            value = username,
            onValueChange = { username = it },
        )
        Spacer(Modifier.height(18.dp))
        UnderlineField(
            label = stringResource(R.string.password),
            value = password,
            onValueChange = { password = it },
            password = true,
        )
        if (state.passwordChangeRequired) {
            Spacer(Modifier.height(18.dp))
            UnderlineField(
                label = stringResource(R.string.new_password),
                value = newPassword,
                onValueChange = { newPassword = it },
                password = true,
            )
            Spacer(Modifier.height(18.dp))
            UnderlineField(
                label = stringResource(R.string.confirm_new_password),
                value = confirmation,
                onValueChange = { confirmation = it },
                password = true,
            )
        }
        Spacer(Modifier.height(26.dp))
        SolidButton(
            if (state.loading) stringResource(R.string.signing_in) else stringResource(R.string.sign_in),
            { viewModel.login(serverUrl, username, password, newPassword, confirmation) },
            Modifier.fillMaxWidth(),
            enabled = !state.loading && serverUrl.isNotBlank(),
        )
        Spacer(Modifier.height(10.dp))
        GhostButton(
            stringResource(R.string.request_device_access),
            { viewModel.requestDeviceAccess(serverUrl, username) },
            Modifier.fillMaxWidth(),
            enabled = !state.loading && serverUrl.isNotBlank(),
        )
        state.message?.let {
            Spacer(Modifier.height(16.dp))
            Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 12.5.sp)
        }
    }
}

@GalleryPreview
@Composable
private fun LoginScreenPreview() = GalleryPreviewSurface {
    LoginScreen(previewState().copy(token = "", username = ""), previewViewModel())
}
