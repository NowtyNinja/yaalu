package com.yaalu.dating

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.ExifInterface
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.view.WindowManager
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.UUID

class MainActivity: FlutterActivity() {
    private val LAUNCHER_CHANNEL = "com.yaalu.dating/launcher"
    private val IMAGE_PICKER_CHANNEL = "com.yaalu.dating/native_image_picker"
    private val AUDIO_CHANNEL = "com.yaalu.dating/native_audio"
    private val NOTIFICATION_METHOD_CHANNEL = "com.yaalu.dating/native_notifications"
    
    private val REQUEST_GALLERY = 1001
    private val REQUEST_CAMERA = 1002
    private val REQUEST_AUDIO_PERM = 2002
    private val REQUEST_CAMERA_PERM = 2003
    private val REQUEST_NOTIF_PERM = 3001

    private var pendingPickerResult: MethodChannel.Result? = null
    private var pendingAudioResult: MethodChannel.Result? = null
    private var pendingNotifResult: MethodChannel.Result? = null
    private var pendingUseFrontCamera: Boolean = true
    private var pendingCameraFile: File? = null

    // Native Audio Recorder & Player
    private var mediaRecorder: MediaRecorder? = null
    private var mediaPlayer: MediaPlayer? = null
    private var currentAudioFile: File? = null
    private var currentPlayingPath: String? = null
    private var recordingStartTime: Long = 0
    private var audioChannelInstance: MethodChannel? = null
    private var notificationChannelInstance: MethodChannel? = null
    private var pendingNotificationPayload: String? = null
    private var audioFocusRequest: AudioFocusRequest? = null

    private val audioFocusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        if (focusChange == AudioManager.AUDIOFOCUS_LOSS) {
            val lostPath = currentPlayingPath ?: ""
            releaseAudioPlayer()
            if (lostPath.isNotEmpty()) {
                try {
                    audioChannelInstance?.invokeMethod("onAudioCompleted", mapOf("path" to lostPath))
                } catch (_: Exception) {}
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        
        // HARDWARE LEVEL SECURITY: FLAG_SECURE
        // Prevents screenshots, screen recording, and unauthorized screen scraping
        window.setFlags(
            WindowManager.LayoutParams.FLAG_SECURE,
            WindowManager.LayoutParams.FLAG_SECURE
        )

        NotificationHelper.createChannel(this)
        pendingNotificationPayload = intent?.getStringExtra("payload")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val payload = intent.getStringExtra("payload")
        if (!payload.isNullOrEmpty()) {
            val channel = notificationChannelInstance
            if (channel != null) {
                channel.invokeMethod("onNotificationTapped", mapOf("payload" to payload))
            } else {
                pendingNotificationPayload = payload
            }
        }
    }

    override fun onDestroy() {
        releaseAudioPlayer()
        releaseAudioRecorder()
        super.onDestroy()
    }

    private fun requestPlaybackAudioFocus() {
        val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        am.mode = AudioManager.MODE_NORMAL
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build()
            val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener(audioFocusChangeListener)
                .build()
            audioFocusRequest = req
            am.requestAudioFocus(req)
        } else {
            @Suppress("DEPRECATION")
            am.requestAudioFocus(
                audioFocusChangeListener,
                AudioManager.STREAM_MUSIC,
                AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
            )
        }
    }

    private fun abandonPlaybackAudioFocus() {
        val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            audioFocusRequest?.let { am.abandonAudioFocusRequest(it) }
            audioFocusRequest = null
        } else {
            @Suppress("DEPRECATION")
            am.abandonAudioFocus(audioFocusChangeListener)
        }
    }

    private fun releaseAudioPlayer() {
        try {
            mediaPlayer?.apply {
                try {
                    if (isPlaying) stop()
                } catch (_: Exception) {}
                release()
            }
        } catch (_: Exception) {}
        mediaPlayer = null
        currentPlayingPath = null
        abandonPlaybackAudioFocus()
    }

    private fun releaseAudioRecorder() {
        try {
            mediaRecorder?.apply {
                try {
                    stop()
                } catch (_: Exception) {}
                release()
            }
        } catch (_: Exception) {}
        mediaRecorder = null
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        
        // URL Launcher Method Channel
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, LAUNCHER_CHANNEL).setMethodCallHandler { call, result ->
            if (call.method == "openUrl") {
                val url = call.argument<String>("url")
                if (url != null) {
                    try {
                        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        startActivity(intent)
                        result.success(true)
                    } catch (e: Exception) {
                        result.error("ERROR", e.message, null)
                    }
                } else {
                    result.error("INVALID_URL", "URL is null", null)
                }
            } else {
                result.notImplemented()
            }
        }

        // Native Push Notifications Channel
        val notificationChannel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, NOTIFICATION_METHOD_CHANNEL)
        notificationChannelInstance = notificationChannel
        notificationChannel.setMethodCallHandler { call, result ->
            when (call.method) {
                "getInitialNotificationPayload" -> {
                    val payload = pendingNotificationPayload
                    pendingNotificationPayload = null
                    result.success(payload)
                }
                "hasPermission" -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        val has = ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
                        result.success(has)
                    } else {
                        result.success(true)
                    }
                }
                "requestPermission" -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
                            result.success(true)
                        } else {
                            pendingNotifResult = result
                            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIF_PERM)
                        }
                    } else {
                        result.success(true)
                    }
                }
                "showNotification" -> {
                    try {
                        val title = call.argument<String>("title") ?: "Yaalu"
                        val body = call.argument<String>("body") ?: ""
                        val id = call.argument<Int>("id") ?: (System.currentTimeMillis() % 100000).toInt()
                        val payload = call.argument<String>("payload")
                        val notifUuid = call.argument<String>("notifId")
                        NotificationHelper.showNotification(this, id, title, body, payload, notifUuid)
                        result.success(true)
                    } catch (e: Exception) {
                        result.error("NOTIFICATION_ERROR", e.message, null)
                    }
                }
                "setAuthSession" -> {
                    val token = call.argument<String>("token")
                    val baseUrl = call.argument<String>("baseUrl")
                    if (!token.isNullOrEmpty() && !baseUrl.isNullOrEmpty()) {
                        NotificationHelper.saveAuthSession(this, token, baseUrl)
                    }
                    result.success(true)
                }
                "clearAuthSession" -> {
                    NotificationHelper.clearAuthSession(this)
                    result.success(true)
                }
                "setActiveMatchId" -> {
                    val matchId = call.argument<String>("matchId")
                    NotificationHelper.setActiveMatchId(this, matchId)
                    result.success(true)
                }
                else -> result.notImplemented()
            }
        }

        // Native Direct Photo Picker Channel (100% Native without external Gradle plugins!)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, IMAGE_PICKER_CHANNEL).setMethodCallHandler { call, result ->
            when (call.method) {
                "pickImageFromGallery" -> {
                    pendingPickerResult = result
                    try {
                        val intent = Intent(Intent.ACTION_PICK, MediaStore.Images.Media.EXTERNAL_CONTENT_URI)
                        intent.type = "image/*"
                        startActivityForResult(Intent.createChooser(intent, "Select Photo"), REQUEST_GALLERY)
                    } catch (e: Exception) {
                        try {
                            val intent = Intent(Intent.ACTION_GET_CONTENT)
                            intent.type = "image/*"
                            startActivityForResult(intent, REQUEST_GALLERY)
                        } catch (e2: Exception) {
                            pendingPickerResult = null
                            result.error("PICK_ERROR", e2.message, null)
                        }
                    }
                }
                "takePhotoWithCamera" -> {
                    pendingPickerResult = result
                    pendingUseFrontCamera = call.argument<Boolean>("frontCamera") ?: true
                    if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                        ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA_PERM)
                    } else {
                        launchCamera(pendingUseFrontCamera)
                    }
                }
                else -> result.notImplemented()
            }
        }

        // Native Audio Channel for True Voice Messaging & Audio Playback
        val audioChannel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, AUDIO_CHANNEL)
        audioChannelInstance = audioChannel
        audioChannel.setMethodCallHandler { call, result ->
            when (call.method) {
                "getCacheDir" -> {
                    result.success(cacheDir.absolutePath)
                }
                "hasPermission" -> {
                    val has = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                    result.success(has)
                }
                "requestPermission" -> {
                    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        result.success(true)
                    } else {
                        pendingAudioResult = result
                        ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.RECORD_AUDIO), REQUEST_AUDIO_PERM)
                    }
                }
                "startRecording" -> {
                    try {
                        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                            result.error("PERMISSION_DENIED", "Microphone permission is required to record", null)
                            return@setMethodCallHandler
                        }

                        releaseAudioPlayer()
                        releaseAudioRecorder()

                        val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                        am?.mode = AudioManager.MODE_NORMAL

                        val file = File(cacheDir, "voice_${UUID.randomUUID()}.m4a")
                        currentAudioFile = file
                        recordingStartTime = System.currentTimeMillis()

                        val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            MediaRecorder(this)
                        } else {
                            @Suppress("DEPRECATION")
                            MediaRecorder()
                        }

                        recorder.apply {
                            setAudioSource(MediaRecorder.AudioSource.MIC)
                            setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                            setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                            setAudioChannels(1)
                            setAudioEncodingBitRate(128000)
                            setAudioSamplingRate(44100)
                            setOutputFile(file.absolutePath)
                            prepare()
                            start()
                        }
                        mediaRecorder = recorder
                        result.success(mapOf("path" to file.absolutePath))
                    } catch (e: Exception) {
                        releaseAudioRecorder()
                        result.error("RECORD_START_FAILED", e.message, null)
                    }
                }
                "stopRecording" -> {
                    try {
                        mediaRecorder?.apply {
                            stop()
                            release()
                        }
                        mediaRecorder = null
                        val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                        am?.mode = AudioManager.MODE_NORMAL

                        val durationMs = (System.currentTimeMillis() - recordingStartTime).toInt()
                        val file = currentAudioFile
                        if (file != null && file.exists() && file.length() > 0) {
                            result.success(mapOf(
                                "path" to file.absolutePath,
                                "durationMs" to durationMs
                            ))
                        } else {
                            result.error("FILE_NOT_FOUND", "Audio recording file missing or empty", null)
                        }
                    } catch (e: Exception) {
                        releaseAudioRecorder()
                        result.error("RECORD_STOP_FAILED", e.message, null)
                    }
                }
                "cancelRecording" -> {
                    releaseAudioRecorder()
                    currentAudioFile?.delete()
                    currentAudioFile = null
                    result.success(true)
                }
                "playAudio" -> {
                    val path = call.argument<String>("path")
                    if (path.isNullOrEmpty()) {
                        result.error("INVALID_PATH", "Audio path is null or empty", null)
                        return@setMethodCallHandler
                    }

                    releaseAudioPlayer()
                    var replied = false

                    try {
                        requestPlaybackAudioFocus()
                        val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                        val streamVolume = am?.getStreamVolume(AudioManager.STREAM_MUSIC) ?: -1
                        val maxVolume = am?.getStreamMaxVolume(AudioManager.STREAM_MUSIC) ?: -1

                        val player = MediaPlayer()
                        player.setAudioAttributes(
                            AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                                .build()
                        )
                        player.setVolume(1.0f, 1.0f)

                        val localFile = File(path)
                        if (localFile.exists() && localFile.isFile && localFile.length() > 0) {
                            try {
                                FileInputStream(localFile).use { fis ->
                                    player.setDataSource(fis.fd, 0, localFile.length())
                                }
                            } catch (_: Exception) {
                                player.setDataSource(localFile.absolutePath)
                            }
                        } else {
                            player.setDataSource(path)
                        }

                        currentPlayingPath = path

                        player.setOnPreparedListener { mp ->
                            mp.setVolume(1.0f, 1.0f)
                            mp.start()
                            if (!replied) {
                                replied = true
                                result.success(mapOf(
                                    "durationMs" to mp.duration,
                                    "streamVolume" to streamVolume,
                                    "maxVolume" to maxVolume
                                ))
                            }
                        }
                        player.setOnCompletionListener {
                            releaseAudioPlayer()
                            audioChannel.invokeMethod("onAudioCompleted", mapOf("path" to path))
                        }
                        player.setOnErrorListener { _, what, extra ->
                            releaseAudioPlayer()
                            if (!replied) {
                                replied = true
                                result.error("PLAY_FAILED", "MediaPlayer error ($what/$extra)", null)
                            } else {
                                audioChannel.invokeMethod("onAudioError", mapOf("path" to path))
                            }
                            true
                        }
                        player.prepareAsync()
                        mediaPlayer = player
                    } catch (e: Exception) {
                        releaseAudioPlayer()
                        if (!replied) {
                            replied = true
                            result.error("PLAY_FAILED", e.message, null)
                        }
                    }
                }
                "stopAudio" -> {
                    releaseAudioPlayer()
                    result.success(true)
                }
                "isPlaying" -> {
                    result.success(mediaPlayer?.isPlaying == true)
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun launchCamera(frontCamera: Boolean) {
        try {
            val outFile = File(cacheDir, "camera_photo_${UUID.randomUUID()}.jpg")
            pendingCameraFile = outFile
            val photoUri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", outFile)

            val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                if (frontCamera) {
                    putExtra("android.intent.extras.CAMERA_FACING", 1)
                    putExtra("android.intent.extras.LENS_FACING_FRONT", 1)
                    putExtra("android.intent.extra.USE_FRONT_CAMERA", true)
                }
            }
            startActivityForResult(intent, REQUEST_CAMERA)
        } catch (e: Exception) {
            pendingCameraFile = null
            pendingPickerResult?.error("CAMERA_ERROR", e.message, null)
            pendingPickerResult = null
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_AUDIO_PERM) {
            val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
            pendingAudioResult?.success(granted)
            pendingAudioResult = null
        } else if (requestCode == REQUEST_CAMERA_PERM) {
            val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
            if (granted) {
                launchCamera(pendingUseFrontCamera)
            } else {
                pendingPickerResult?.error("PERMISSION_DENIED", "Camera permission is required to capture photo", null)
                pendingPickerResult = null
            }
        } else if (requestCode == REQUEST_NOTIF_PERM) {
            val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
            pendingNotifResult?.success(granted)
            pendingNotifResult = null
        }
    }

    private fun copyUriToTempFile(uri: Uri, prefix: String): File {
        val tempFile = File(cacheDir, "${prefix}_${UUID.randomUUID()}.tmp")
        contentResolver.openInputStream(uri)?.use { input ->
            FileOutputStream(tempFile).use { output ->
                input.copyTo(output)
            }
        } ?: throw IllegalStateException("Unable to read selected image")
        return tempFile
    }

    private fun normalizeAndCompressImage(sourceFile: File, prefix: String): File {
        val outFile = File(cacheDir, "${prefix}_${UUID.randomUUID()}.jpg")
        try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(sourceFile.absolutePath, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                return sourceFile
            }

            val maxDim = 1600
            var sampleSize = 1
            while ((bounds.outWidth / sampleSize) > maxDim * 2 || (bounds.outHeight / sampleSize) > maxDim * 2) {
                sampleSize *= 2
            }

            val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
            var bitmap = BitmapFactory.decodeFile(sourceFile.absolutePath, decodeOpts) ?: return sourceFile

            val rotationDegrees = try {
                val exif = ExifInterface(sourceFile.absolutePath)
                when (exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
                    ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                    ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                    ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                    else -> 0f
                }
            } catch (_: Exception) {
                0f
            }

            val longest = maxOf(bitmap.width, bitmap.height)
            val scale = if (longest > maxDim) maxDim.toFloat() / longest.toFloat() else 1f
            if (rotationDegrees != 0f || scale < 1f) {
                val matrix = Matrix().apply {
                    if (scale < 1f) postScale(scale, scale)
                    if (rotationDegrees != 0f) postRotate(rotationDegrees)
                }
                val transformed = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
                if (transformed != bitmap) {
                    bitmap.recycle()
                    bitmap = transformed
                }
            }

            FileOutputStream(outFile).use { fos ->
                bitmap.compress(Bitmap.CompressFormat.JPEG, 86, fos)
            }
            bitmap.recycle()

            if (outFile.exists() && outFile.length() > 0) {
                if (sourceFile.absolutePath != outFile.absolutePath) {
                    sourceFile.delete()
                }
                return outFile
            }
        } catch (_: Exception) {
            outFile.delete()
        }
        return sourceFile
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        
        if (requestCode == REQUEST_GALLERY) {
            val pickedUri = data?.data ?: if (data?.clipData != null && data.clipData!!.itemCount > 0) {
                data.clipData!!.getItemAt(0).uri
            } else {
                null
            }
            if (resultCode == Activity.RESULT_OK && pickedUri != null) {
                try {
                    val rawFile = copyUriToTempFile(pickedUri, "picked_raw")
                    val finalFile = normalizeAndCompressImage(rawFile, "picked_photo")
                    pendingPickerResult?.success(finalFile.absolutePath)
                } catch (e: Exception) {
                    pendingPickerResult?.error("COPY_ERROR", e.message, null)
                }
            } else {
                pendingPickerResult?.success(null) // User cancelled
            }
            pendingPickerResult = null
        } else if (requestCode == REQUEST_CAMERA) {
            if (resultCode == Activity.RESULT_OK) {
                try {
                    val fullFile = pendingCameraFile
                    if (fullFile != null && fullFile.exists() && fullFile.length() > 0) {
                        val finalFile = normalizeAndCompressImage(fullFile, "camera_photo")
                        pendingPickerResult?.success(finalFile.absolutePath)
                    } else {
                        @Suppress("DEPRECATION")
                        val bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            data?.extras?.getParcelable("data", Bitmap::class.java)
                        } else {
                            data?.extras?.get("data") as? Bitmap
                        }
                        if (bitmap != null) {
                            val cacheFile = File(cacheDir, "camera_photo_${UUID.randomUUID()}.jpg")
                            FileOutputStream(cacheFile).use { outputStream ->
                                bitmap.compress(Bitmap.CompressFormat.JPEG, 90, outputStream)
                            }
                            pendingPickerResult?.success(cacheFile.absolutePath)
                        } else if (data?.data != null) {
                            val rawFile = copyUriToTempFile(data.data!!, "camera_raw")
                            val finalFile = normalizeAndCompressImage(rawFile, "camera_photo")
                            pendingPickerResult?.success(finalFile.absolutePath)
                        } else {
                            pendingPickerResult?.success(null)
                        }
                    }
                } catch (e: Exception) {
                    pendingPickerResult?.error("CAMERA_SAVE_ERROR", e.message, null)
                }
            } else {
                pendingCameraFile?.delete()
                pendingPickerResult?.success(null)
            }
            pendingCameraFile = null
            pendingPickerResult = null
        }
    }
}
