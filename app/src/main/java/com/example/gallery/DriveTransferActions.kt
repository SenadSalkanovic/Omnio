package com.example.gallery

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.work.WorkManager

const val ACTION_PAUSE_DRIVE_UPLOAD = "com.example.gallery.PAUSE_DRIVE_UPLOAD"
const val ACTION_CANCEL_DRIVE_UPLOAD = "com.example.gallery.CANCEL_DRIVE_UPLOAD"
const val DRIVE_UPLOAD_CHANNEL = "drive_uploads"
const val DRIVE_UPLOAD_NOTIFICATION_ID = 42
const val PHOTO_UPLOAD_NOTIFICATION_ID = 44
const val DRIVE_UPLOAD_WORK_TAG = "drive-upload"
const val ACTION_CANCEL_DRIVE_DOWNLOAD = "com.example.gallery.CANCEL_DRIVE_DOWNLOAD"
const val DRIVE_DOWNLOAD_NOTIFICATION_ID = 43
const val DRIVE_DOWNLOAD_WORK_TAG = "drive-download"
const val DRIVE_DOWNLOAD_UNIQUE_WORK_NAME = "drive-download-queue"

object DriveUploadControl {
    // Compose snapshot state so the in-app progress card and the notification
    // actions stay in sync no matter which side flips them.
    var paused: Boolean by mutableStateOf(false)
    var progress: DriveUploadProgress? by mutableStateOf(null)

    @Volatile var canceled: Boolean = false

    fun reset() {
        paused = false
        canceled = false
    }
}

class DriveUploadActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_PAUSE_DRIVE_UPLOAD -> DriveUploadControl.paused = !DriveUploadControl.paused
            ACTION_CANCEL_DRIVE_UPLOAD -> {
                DriveUploadControl.canceled = true
                WorkManager.getInstance(context).cancelAllWorkByTag(DRIVE_UPLOAD_WORK_TAG)
            }
            ACTION_CANCEL_DRIVE_DOWNLOAD -> {
                WorkManager.getInstance(context).cancelAllWorkByTag(DRIVE_DOWNLOAD_WORK_TAG)
            }
        }
    }
}
