package com.yaalu.dating

import android.app.job.JobParameters
import android.app.job.JobService
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class NotificationPollJobService : JobService() {
    private val executor = Executors.newSingleThreadExecutor()

    override fun onStartJob(params: JobParameters?): Boolean {
        val token = NotificationHelper.getAuthToken(applicationContext)
        val baseUrl = NotificationHelper.getBaseUrl(applicationContext)

        if (token.isNullOrEmpty() || baseUrl.isNullOrEmpty()) {
            return false
        }

        executor.execute {
            try {
                val url = URL("$baseUrl/notifications/pending?ack=1")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 10000
                    readTimeout = 10000
                    setRequestProperty("Authorization", "Bearer $token")
                    setRequestProperty("Accept", "application/json")
                }

                val code = conn.responseCode
                if (code in 200..299) {
                    val reader = BufferedReader(InputStreamReader(conn.inputStream))
                    val responseText = reader.use { it.readText() }
                    val json = JSONObject(responseText)
                    val dataObj = json.optJSONObject("data")
                    val items = dataObj?.optJSONArray("notifications")
                    val activeMatchId = NotificationHelper.getActiveMatchId(applicationContext)

                    if (items != null) {
                        for (i in 0 until items.length()) {
                            val item = items.optJSONObject(i) ?: continue
                            val notifUuid = item.optString("id", "")
                            val matchId = item.optString("matchId", "")
                            if (matchId.isNotEmpty() && matchId == activeMatchId) {
                                continue
                            }

                            val notifType = item.optString("type", "")
                            val senderName = item.optString("senderName", "")
                            val payloadJson = JSONObject().apply {
                                put("type", notifType)
                                put("matchId", matchId)
                                put("senderName", senderName)
                            }.toString()

                            val title = item.optString("title", "Yaalu")
                            val body = item.optString("body", item.optString("preview", "New notification"))
                            val notifIntId = if (notifUuid.isNotEmpty()) {
                                (notifUuid.hashCode() and 0x7FFFFFFF)
                            } else {
                                ((System.currentTimeMillis() + i) % 100000).toInt()
                            }

                            NotificationHelper.showNotification(
                                context = applicationContext,
                                id = notifIntId,
                                title = title,
                                body = body,
                                payload = payloadJson,
                                notifUuid = notifUuid.ifEmpty { null }
                            )
                        }
                    }
                }
                conn.disconnect()
            } catch (_: Exception) {
                // Silent fallback; JobScheduler will retry on next periodic window
            } finally {
                jobFinished(params, false)
            }
        }

        return true
    }

    override fun onStopJob(params: JobParameters?): Boolean {
        return true
    }
}
