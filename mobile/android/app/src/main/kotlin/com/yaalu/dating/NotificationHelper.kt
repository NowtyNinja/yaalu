package com.yaalu.dating

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat

object NotificationHelper {
    const val CHANNEL_ID = "yaalu_push_notifications"
    private const val CHANNEL_NAME = "Yaalu Matches & Messages"
    private const val PREFS_NAME = "yaalu_notif_prefs"
    private const val KEY_AUTH_TOKEN = "auth_token"
    private const val KEY_BASE_URL = "api_base_url"
    private const val KEY_ACTIVE_MATCH = "active_match_id"
    private const val KEY_SHOWN_IDS = "shown_notif_ids"
    private const val POLL_JOB_ID = 7701

    fun createChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val importance = NotificationManager.IMPORTANCE_HIGH
            val channel = NotificationChannel(CHANNEL_ID, CHANNEL_NAME, importance).apply {
                description = "Realtime notifications for matches, messages, and VIP updates on Yaalu"
                enableLights(true)
                enableVibration(true)
                setShowBadge(true)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                val soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val audioAttributes = AudioAttributes.Builder()
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_INSTANT)
                    .build()
                setSound(soundUri, audioAttributes)
            }
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(channel)
        }
    }

    fun saveAuthSession(context: Context, token: String, baseUrl: String) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putString(KEY_AUTH_TOKEN, token)
            .putString(KEY_BASE_URL, baseUrl.trimEnd('/'))
            .apply()
        scheduleBackgroundPoll(context)
    }

    fun clearAuthSession(context: Context) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .remove(KEY_AUTH_TOKEN)
            .remove(KEY_BASE_URL)
            .remove(KEY_ACTIVE_MATCH)
            .apply()
        cancelBackgroundPoll(context)
    }

    fun setActiveMatchId(context: Context, matchId: String?) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (matchId.isNullOrEmpty()) {
            prefs.edit().remove(KEY_ACTIVE_MATCH).apply()
        } else {
            prefs.edit().putString(KEY_ACTIVE_MATCH, matchId).apply()
        }
    }

    fun getAuthToken(context: Context): String? {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_AUTH_TOKEN, null)
    }

    fun getBaseUrl(context: Context): String? {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_BASE_URL, null)
    }

    fun getActiveMatchId(context: Context): String? {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_ACTIVE_MATCH, null)
    }

    @Synchronized
    fun markShownIfNew(context: Context, notifId: String?): Boolean {
        if (notifId.isNullOrEmpty()) return true
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val raw = prefs.getString(KEY_SHOWN_IDS, "") ?: ""
        val list = if (raw.isEmpty()) mutableListOf() else raw.split(",").toMutableList()
        if (list.contains(notifId)) {
            return false
        }
        list.add(notifId)
        if (list.size > 100) {
            list.subList(0, list.size - 100).clear()
        }
        prefs.edit().putString(KEY_SHOWN_IDS, list.joinToString(",")).apply()
        return true
    }

    fun showNotification(
        context: Context,
        id: Int,
        title: String,
        body: String,
        payload: String?,
        notifUuid: String? = null
    ) {
        if (!markShownIfNew(context, notifUuid)) {
            return
        }

        createChannel(context)

        val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (!payload.isNullOrEmpty()) {
                putExtra("payload", payload)
            }
        }
        val pendingIntentFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val pendingIntent = if (launchIntent != null) {
            PendingIntent.getActivity(context, id, launchIntent, pendingIntentFlags)
        } else null

        val soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        val largeIcon = try {
            BitmapFactory.decodeResource(context.resources, R.mipmap.ic_launcher)
        } catch (_: Exception) {
            null
        }

        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(0xFFFF1A53.toInt())
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setSound(soundUri)
            .setAutoCancel(true)

        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon)
        }
        if (pendingIntent != null) {
            builder.setContentIntent(pendingIntent)
        }

        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(id, builder.build())
    }

    fun scheduleBackgroundPoll(context: Context) {
        val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler ?: return
        val component = ComponentName(context, NotificationPollJobService::class.java)
        val builder = JobInfo.Builder(POLL_JOB_ID, component)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPeriodic(15 * 60 * 1000L)
            .setPersisted(true)

        scheduler.schedule(builder.build())
    }

    fun cancelBackgroundPoll(context: Context) {
        val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler ?: return
        scheduler.cancel(POLL_JOB_ID)
    }
}
