package com.example.gallery

import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(UnstableApi::class)
class VideoSubtitlesTest {
    @Test fun captionsFollowThePlaybackPositionAfterSeekingBackwards() {
        val files = mapOf(
            "sl.srt" to "1\n00:00:01,000 --> 00:00:05,000\nŽivjo, svet!\n",
            "sl.vtt" to "WEBVTT\n\n00:01.000 --> 00:05.000\nŽivjo, svet!\n",
        )
        for ((name, text) in files) {
            val timeline = parseVideoSubtitle(name, text.toByteArray()).timeline
            assertEquals("Živjo, svet!", timeline.getCues(2_000_000).single().text.toString())
            assertTrue(timeline.getCues(6_000_000).isEmpty())
            assertEquals("Živjo, svet!", timeline.getCues(3_000_000).single().text.toString())
        }
    }
}
