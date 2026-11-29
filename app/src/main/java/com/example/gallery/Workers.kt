package com.example.gallery

import android.content.Context
import android.net.Uri
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex

const val MEDIA_WATCHER_WORK_NAME = "gallery-media-watcher"
const val AUTO_UPLOAD_WORK_NAME = "gallery-auto-upload"

/**
 * One upload pass at a time. Manual and automatic runs are separate unique work
 * names, so WorkManager serializes neither against the other — and two passes
 * over the same MediaStore list each uploaded every photo in it, because a file
 * is only marked uploaded *after* its request finishes. The pass in flight
 * re-reads the list every batch, so whoever loses the lock can stand down
 * instead of waiting: its work is already covered.
 */
private val uploadPass = Mutex()

class PhotoUploadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun getForegroundInfo(): ForegroundInfo = photoUploadForegroundInfo(applicationContext)

    override suspend fun doWork(): Result {
        if (!uploadPass.tryLock()) return Result.success()
        try {
            return upload()
        } finally {
            uploadPass.unlock()
        }
    }

    private suspend fun upload(): Result {
        val force = inputData.getBoolean("force", false)
        val repository = GalleryRepository(applicationContext)
        val outcome = runCatching {
            val startedAt = System.currentTimeMillis()
            var result = repository.uploadNextBatch(force = force)
            if (result.remaining > 0 && result.uploaded > 0) {
                // Promote to a data-sync foreground service for large queues.
                // On Android 12+ this throws when started from the background —
                // the worker then just runs within the regular 10-minute budget.
                runCatching { setForeground(getForegroundInfo()) }
            }
            // Drain the whole queue in one run; stop when done, when a batch
            // makes no progress (all failed), or near the job time budget.
            while (
                result.remaining > 0 &&
                result.uploaded > 0 &&
                !isStopped &&
                System.currentTimeMillis() - startedAt < 8L * 60L * 1000L
            ) {
                result = repository.uploadNextBatch(force = force)
            }
            result
        }
        if (repository.settings().autoUpload) {
            repository.scheduleMediaWatcher()
        }
        val result = outcome.getOrElse {
            // A network/server hiccup must not kill the self-rescheduling
            // chain — this was why background upload used to stop for good.
            return Result.retry()
        }
        if (!force && repository.settings().autoUpload) {
            val delay = result.nextDelaySeconds ?: repository.settings().autoUploadIntervalSeconds.toLong()
            repository.enqueueUploadBatch(force = false, delaySeconds = delay)
        } else if (force && result.remaining > 0) {
            // Only manual runs re-enqueue here; an auto run landing in this
            // branch means auto-upload was disabled mid-run — stay stopped.
            repository.enqueueUploadBatch(force = true, delaySeconds = 15L)
        }
        return Result.success()
    }
}

/**
 * Armed with a MediaStore content-URI trigger: the system starts it when new
 * media appears, even while the app is not running. It kicks an upload pass
 * and re-arms itself (content triggers are one-shot).
 */
class MediaWatcherWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val repository = GalleryRepository(applicationContext)
        if (repository.settings().autoUpload) {
            // A running drain pass re-reads MediaStore every batch, so it will
            // pick the new photo up on its own — REPLACE-ing it here would
            // cancel an in-flight upload and risk a duplicate on the server.
            val uploaderRunning = runCatching {
                WorkManager.getInstance(applicationContext)
                    .getWorkInfosForUniqueWork(AUTO_UPLOAD_WORK_NAME)
                    .get()
                    .any { it.state == WorkInfo.State.RUNNING }
            }.getOrDefault(false)
            if (!uploaderRunning) {
                repository.enqueueUploadBatch(force = false, delaySeconds = 1L)
            }
            repository.scheduleMediaWatcher()
        }
        return Result.success()
    }
}

class DriveUploadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun getForegroundInfo(): ForegroundInfo {
        val preparing = AppLocale.wrap(applicationContext).getString(R.string.preparing_upload)
        return driveUploadForegroundInfo(applicationContext, preparing, 0L, 0L)
    }

    override suspend fun doWork(): Result {
        val uri = inputData.getString("uri")?.let { Uri.parse(it) } ?: return Result.failure()
        val parentId = inputData.getString("parentId")?.takeIf { it.isNotBlank() }
        val repository = GalleryRepository(applicationContext)
        DriveUploadControl.reset()
        setForeground(getForegroundInfo())
        return try {
            runCatching {
                repository.uploadDriveFileChunked(
                    uri = uri,
                    parentId = parentId,
                    shouldPause = { DriveUploadControl.paused },
                    isCanceled = { DriveUploadControl.canceled || isStopped },
                    onProgress = { progress ->
                        DriveUploadControl.progress = progress
                        setForegroundAsync(
                            driveUploadForegroundInfo(applicationContext, progress.name, progress.uploadedBytes, progress.totalBytes),
                        )
                    },
                )
                Result.success()
            }.getOrElse {
                if (DriveUploadControl.canceled || isStopped) Result.failure() else Result.retry()
            }
        } finally {
            DriveUploadControl.progress = null
        }
    }
}

class DriveDownloadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun getForegroundInfo(): ForegroundInfo {
        val preparing = AppLocale.wrap(applicationContext).getString(R.string.preparing_download)
        return driveDownloadForegroundInfo(applicationContext, preparing, 0L, 0L)
    }

    override suspend fun doWork(): Result {
        val repository = GalleryRepository(applicationContext)
        val settings = repository.settings()
        if (settings.token.isBlank()) return Result.failure()
        val item = DriveItem(
            id = inputData.getString("id") ?: return Result.failure(),
            parentId = null,
            isFolder = false,
            originalName = inputData.getString("name") ?: "File",
            mimeType = inputData.getString("mimeType") ?: "application/octet-stream",
            sizeBytes = inputData.getLong("sizeBytes", 0L),
            uploadedAtMillis = 0L,
            fileUrl = inputData.getString("fileUrl") ?: return Result.failure(),
            authToken = settings.token,
            deviceId = settings.deviceId,
        )
        setForeground(getForegroundInfo())
        return runCatching {
            repository.downloadDriveItemChunked(
                item = item,
                isCanceled = { isStopped },
                onProgress = { progress ->
                    setForegroundAsync(
                        driveDownloadForegroundInfo(applicationContext, progress.name, progress.uploadedBytes, progress.totalBytes),
                    )
                },
            )
            Result.success()
        }.getOrElse {
            Result.failure()
        }
    }
}
