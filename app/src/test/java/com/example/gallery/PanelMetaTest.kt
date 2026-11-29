package com.example.gallery

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The meta lines the redesign puts in monospace next to every row. */
class PanelMetaTest {

    private fun drive(name: String, mime: String = "") = DriveItem(
        id = "1",
        parentId = null,
        isFolder = false,
        originalName = name,
        mimeType = mime,
        sizeBytes = 0L,
        uploadedAtMillis = 0L,
        fileUrl = null,
        authToken = "",
        deviceId = "",
    )

    @Test
    fun `type tag prefers the extension`() {
        assertEquals("PDF", driveTypeLabel(drive("CV_Senad.pdf", "application/pdf")))
        assertEquals("APK", driveTypeLabel(drive("salko.apk")))
    }

    @Test
    fun `type tag falls back to the mime group when there is no usable extension`() {
        assertEquals("IMAGE", driveTypeLabel(drive("scan", "image/jpeg")))
        // A long trailing segment is not an extension — "my.holiday.photos" is a name.
        assertEquals("VIDEO", driveTypeLabel(drive("my.holiday.photos", "video/mp4")))
        assertEquals("FILE", driveTypeLabel(drive("noname")))
    }

    @Test
    fun `server host drops scheme, port and path`() {
        assertEquals("example.com", serverHost("https://example.com"))
        assertEquals("example.com", serverHost("https://www.example.com/api/albums"))
        assertEquals("192.0.2.10", serverHost("https://192.0.2.10:4000"))
        // Nothing parseable: show what the user typed rather than an empty eyebrow.
        assertEquals("not a url", serverHost("not a url"))
    }

    @Test
    fun `only local items count as pending upload`() {
        val local = GalleryItem("1", MediaSource.LOCAL, "a.jpg", "", "", takenAtMillis = 0L)
        assertFalse(local.isUploaded)
        assertTrue(local.copy(source = MediaSource.CLOUD).isUploaded)
        assertTrue(local.copy(source = MediaSource.LOW_RES).isUploaded)
    }
}
