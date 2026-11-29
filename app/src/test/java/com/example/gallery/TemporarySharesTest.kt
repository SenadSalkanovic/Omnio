package com.example.gallery

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TemporarySharesTest {
    private fun media(source: MediaSource, remoteId: String? = null) = GalleryItem(
        id = "local-or-cloud-id", source = source, displayName = "photo.jpg", thumbUri = "", fullUri = "",
        remoteId = remoteId, takenAtMillis = 0L,
    )

    private fun drive(folder: Boolean = false) = DriveItem(
        "drive-id", null, folder, "file.pdf", "application/pdf", 1L, 0L, null, "", "",
    )

    @Test
    fun `password limits count Unicode characters and UTF8 bytes`() {
        assertFalse(validTemporarySharePassword(""))
        assertFalse(validTemporarySharePassword("a".repeat(11)))
        assertTrue(validTemporarySharePassword("a".repeat(12)))
        assertTrue(validTemporarySharePassword("a".repeat(72)))
        assertFalse(validTemporarySharePassword("a".repeat(73)))
        assertFalse(validTemporarySharePassword("🔒".repeat(11)))
        assertTrue(validTemporarySharePassword("🔒".repeat(12)))
        assertTrue(validTemporarySharePassword("🔒".repeat(18)))
        assertFalse(validTemporarySharePassword("🔒".repeat(19)))
        assertFalse(validTemporarySharePassword("ž".repeat(37)))
    }

    @Test
    fun `cloud and low resolution selections use server IDs and deduplicate copies`() {
        assertEquals(listOf(TemporaryShareRef("media", "server-id")), temporaryShareMediaRefs(listOf(
            media(MediaSource.CLOUD, "server-id"), media(MediaSource.LOW_RES, "server-id"),
        )))
        assertEquals(listOf(TemporaryShareRef("media", "local-or-cloud-id")), temporaryShareMediaRefs(listOf(media(MediaSource.CLOUD))))
    }

    @Test
    fun `mixed local selection is rejected in full rather than sharing part of it`() {
        assertNull(temporaryShareMediaRefs(listOf(media(MediaSource.CLOUD), media(MediaSource.LOCAL))))
    }

    @Test
    fun `Drive only shares files using their server IDs`() {
        assertEquals(listOf(TemporaryShareRef("drive", "drive-id")), temporaryShareDriveRefs(listOf(drive(), drive())))
        assertNull(temporaryShareDriveRefs(listOf(drive(), drive(folder = true))))
    }

    @Test
    fun `only a public web URL with a fragment token can be shared`() {
        val token = "a".repeat(43)
        assertTrue(validTemporaryShareUrl("https://share.example.com/#$token"))
        assertTrue(validTemporaryShareUrl("https://share.example.com#$token"))
        assertFalse(validTemporaryShareUrl("http://share.example.com/#$token"))
        assertTrue(validTemporaryShareUrl("http://localhost:8080/#$token", allowHttp = true))
        assertFalse(validTemporaryShareUrl("javascript:alert(1)#$token"))
        assertFalse(validTemporaryShareUrl("https://account:secret@share.example.com/#$token"))
        assertFalse(validTemporaryShareUrl("https://share.example.com/?token=$token#$token"))
        assertFalse(validTemporaryShareUrl("https://share.example.com/download#$token"))
        assertFalse(validTemporaryShareUrl("https://share.example.com/#short"))
        assertFalse(validTemporaryShareUrl("https://share.example.com/#${"!".repeat(43)}"))
        assertFalse(validTemporaryShareUrl("not a URL"))
    }
}
