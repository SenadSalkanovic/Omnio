package com.example.gallery

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DrivePreviewTest {
    private fun file(name: String, mime: String = "application/octet-stream", folder: Boolean = false) =
        DriveItem("file", null, folder, name, mime, 0, 0, null, "", "")

    @Test fun supportedMimeTypesAndFallbackExtensions() {
        assertEquals(DrivePreviewKind.IMAGE, drivePreviewKind(file("photo", "image/jpeg")))
        assertEquals(DrivePreviewKind.VIDEO, drivePreviewKind(file("clip", "video/mp4")))
        assertEquals(DrivePreviewKind.AUDIO, drivePreviewKind(file("audio", "audio/mpeg")))
        assertEquals(DrivePreviewKind.PDF, drivePreviewKind(file("document.PDF")))
        assertEquals(DrivePreviewKind.TEXT, drivePreviewKind(file("data", "Application/JSON; charset=utf-8")))
        assertEquals(DrivePreviewKind.TEXT, drivePreviewKind(file("page.html")))
        assertEquals(DrivePreviewKind.OTHER, drivePreviewKind(file("archive.zip")))
        assertEquals(DrivePreviewKind.OTHER, drivePreviewKind(file("drawing.svg", "image/svg+xml")))
        assertEquals(DrivePreviewKind.OTHER, drivePreviewKind(file("folder.pdf", folder = true)))
        assertEquals(DrivePreviewKind.OTHER, drivePreviewKind(file("fake.jpg", "application/zip")))
    }

    @Test fun previewCopyAcceptsExactLimitAndEmptyFiles() = runBlocking {
        val output = ByteArrayOutputStream()
        copyDrivePreview(ByteArrayInputStream(byteArrayOf(1, 2, 3)), output, 3)
        assertEquals(listOf<Byte>(1, 2, 3), output.toByteArray().toList())
        copyDrivePreview(ByteArrayInputStream(byteArrayOf()), ByteArrayOutputStream(), 0)
    }

    @Test fun previewCopyRejectsAnOversizedBodyEvenWhenMetadataLies() = runBlocking {
        val output = ByteArrayOutputStream()
        val result = runCatching { copyDrivePreview(ByteArrayInputStream(ByteArray(20_000)), output, 10_000) }
        assertTrue(result.exceptionOrNull() is IllegalArgumentException)
        assertTrue(output.size() <= 10_000)
    }
}
