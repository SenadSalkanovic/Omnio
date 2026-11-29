package com.example.gallery

import android.app.Application
import coil.ImageLoader
import coil.ImageLoaderFactory
import coil.decode.VideoFrameDecoder
import coil.disk.DiskCache
import coil.memory.MemoryCache

class GalleryApplication :
    Application(),
    ImageLoaderFactory {
    // The API sends "Cache-Control: no-store" on every /api response, so Coil's
    // default (respectCacheHeaders = true) never disk-caches thumbnails and
    // re-fetches every tile over TLS on each gallery re-entry. These are the
    // user's own photos on their own device, so we ignore that header for
    // images and keep a real memory + disk cache instead.
    override fun newImageLoader(): ImageLoader = ImageLoader.Builder(this)
        .respectCacheHeaders(false)
        .crossfade(true)
        // Renders a poster frame for local (not-yet-uploaded) video URIs.
        .components { add(VideoFrameDecoder.Factory()) }
        .memoryCache {
            MemoryCache.Builder(this)
                .maxSizePercent(0.30)
                .build()
        }
        .diskCache {
            DiskCache.Builder()
                .directory(cacheDir.resolve("image_cache"))
                .maxSizeBytes(512L * 1024 * 1024)
                .build()
        }
        .build()
}
