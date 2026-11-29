package com.example.gallery

import android.app.Application
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import com.example.gallery.ui.theme.GalleryTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class MobileUsabilityTest {
    @get:Rule val compose = createComposeRule()

    @Test fun settingsDestinationsOpenAndReturnToTheMenu() {
        val model = GalleryViewModel(ApplicationProvider.getApplicationContext<Application>())
        val restoration = StateRestorationTester(compose)
        restoration.setContent {
            GalleryTheme { SettingsScreen(GalleryState(username = "Test"), model, onDeleteUploadedLocalCopies = {}) }
        }
        compose.onNodeWithText("Backup").performClick()
        compose.onNodeWithText("Upload now").assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText("Storage & this phone").performClick()
        compose.onNodeWithText("Keep low-res copies").assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText("Appearance & language").performClick()
        restoration.emulateSavedInstanceStateRestore()
        compose.onNodeWithText("Color palette").assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText("Account & server").performScrollTo().performClick()
        compose.onNodeWithContentDescription("Password").assert(hasSetTextAction())
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText("About & updates").performScrollTo().performClick()
        compose.onNodeWithText("Installed version " + BuildConfig.VERSION_NAME).assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText("About & updates").assertIsDisplayed()
    }

    @Test fun wholeToggleRowHasOneLabeledTarget() {
        compose.setContent {
            var checked by remember { mutableStateOf(false) }
            GalleryTheme {
                Column {
                    ToggleRow("Keep previews", "Available offline", checked, { checked = it })
                    UnderlineField("Password", "", {}, password = true)
                }
            }
        }
        compose.onAllNodes(isToggleable()).assertCountEquals(1)
        compose.onNodeWithText("Keep previews").assertIsOff().performClick().assertIsOn()
        compose.onNodeWithContentDescription("Password").assert(hasSetTextAction())
    }

    @Test fun cancellingDeletionNeverInvokesTheDestructiveAction() {
        var deleted = 0
        var dismissed = 0
        compose.setContent {
            GalleryTheme {
                DeleteConfirmationDialog("Delete from cloud?", "A photo", onDismiss = { dismissed++ }, onConfirm = { deleted++ })
            }
        }
        compose.onNodeWithText("Cancel").performClick()
        compose.runOnIdle { assertEquals(0, deleted); assertEquals(1, dismissed) }
    }

    @Test fun unsupportedDriveFileOffersAnExplicitFallback() {
        val model = GalleryViewModel(ApplicationProvider.getApplicationContext<Application>())
        val file = DriveItem("archive", null, false, "archive.zip", "application/zip", 10, 0, null, "", "")
        compose.setContent { GalleryTheme { DrivePreviewDialog(file, model, onDismiss = {}) } }
        compose.onNodeWithText("Open with another app").assertIsDisplayed()
        compose.onNodeWithText("Download").assertIsDisplayed()
    }
    @Test fun textPreviewDisplaysContentWithoutExecutingMarkup() {
        val text = "<script>alert(1)</script>\nHello preview"
        withPreviewServer(text.toByteArray(), "text/plain") { url ->
            val model = GalleryViewModel(ApplicationProvider.getApplicationContext<Application>())
            val file = DriveItem("text-test", null, false, "example.txt", "text/plain", text.length.toLong(), 0, url, "", "")
            compose.setContent { GalleryTheme { DrivePreviewDialog(file, model, onDismiss = {}) } }
            compose.waitUntil(10_000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText(text).assertIsDisplayed()
        }
    }

    @Test fun pdfPreviewRendersAndNavigatesPages() {
        val bytes = java.io.ByteArrayOutputStream()
        val document = android.graphics.pdf.PdfDocument()
        try {
            repeat(2) { index ->
                val page = document.startPage(android.graphics.pdf.PdfDocument.PageInfo.Builder(300, 500, index + 1).create())
                page.canvas.drawColor(if (index == 0) android.graphics.Color.RED else android.graphics.Color.BLUE)
                document.finishPage(page)
            }
            document.writeTo(bytes)
        } finally { document.close() }
        withPreviewServer(bytes.toByteArray(), "application/pdf") { url ->
            val model = GalleryViewModel(ApplicationProvider.getApplicationContext<Application>())
            val file = DriveItem("pdf-test", null, false, "example.pdf", "application/pdf", bytes.size().toLong(), 0, url, "", "")
            compose.setContent { GalleryTheme { DrivePreviewDialog(file, model, onDismiss = {}) } }
            compose.waitUntil(10_000) { compose.onAllNodesWithText("Page 1 of 2").fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithContentDescription("Page 1 of 2").assertIsDisplayed()
            compose.onNodeWithText("Next page").performClick()
            compose.waitUntil(10_000) { compose.onAllNodesWithText("Page 2 of 2").fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithContentDescription("Page 2 of 2").assertIsDisplayed()
            compose.onNodeWithText("Previous page").performClick()
            compose.waitUntil(10_000) { compose.onAllNodesWithText("Page 1 of 2").fetchSemanticsNodes().isNotEmpty() }
        }
    }

    @Test fun settingsChoicesRemainReadableAtDoubleTextSize() {
        val model = GalleryViewModel(ApplicationProvider.getApplicationContext<Application>())
        compose.setContent {
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale = 2f)) {
                GalleryTheme { SettingsScreen(GalleryState(), model, onDeleteUploadedLocalCopies = {}) }
            }
        }
        compose.onNodeWithText("Backup").performScrollTo().performClick()
        compose.onNodeWithText("Scheduled hours").performScrollTo().assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.onNodeWithText("Account & server").performScrollTo().performClick()
        compose.onNodeWithContentDescription("Password").performScrollTo().assertIsDisplayed()
    }

    private fun withPreviewServer(bytes: ByteArray, mime: String, block: (String) -> Unit) {
        java.net.ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1")).use { server ->
            server.soTimeout = 15_000
            val worker = kotlin.concurrent.thread(isDaemon = true) {
                runCatching {
                    server.accept().use { socket ->
                        val reader = socket.getInputStream().bufferedReader()
                        while (!reader.readLine().isNullOrEmpty()) Unit
                        socket.getOutputStream().apply {
                            write("HTTP/1.1 200 OK\r\nContent-Type: $mime\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
                            write(bytes)
                            flush()
                        }
                    }
                }
            }
            try { block("http://127.0.0.1:${server.localPort}/test-preview") }
            finally { server.close(); worker.join(1_000) }
        }
    }

}
