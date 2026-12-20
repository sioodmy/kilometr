package app.kilometr.notifications

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import app.kilometr.tracking.R
import app.kilometr.tracking.TripActionReceiver
import org.json.JSONArray
import org.json.JSONObject

class TripNotificationReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val id = intent.data?.lastPathSegment ?: return
    TripNotifications.showScheduled(context, id)
  }
}

object TripNotifications {
  private const val DEFAULT_CHANNEL = "kilometr_alerts"
  private const val DATA_PREFIX = "scheduled:"
  private fun store(context: Context) = context.getSharedPreferences("kilometr-local-notifications", Context.MODE_PRIVATE)

  fun configureChannel(context: Context, id: String, name: String, description: String, importance: Int) {
    val manager = checkNotNull(context.getSystemService(NotificationManager::class.java))
    manager.createNotificationChannel(NotificationChannel(id, name, importance).apply {
      this.description = description
      lockscreenVisibility = NotificationCompat.VISIBILITY_PUBLIC
      if (importance <= NotificationManager.IMPORTANCE_LOW) setSound(null, null)
    })
  }

  fun configureCategory(context: Context, id: String, actions: String) {
    store(context).edit().putString("category:$id", actions).apply()
  }

  private fun alarm(context: Context, id: String, create: Boolean): PendingIntent? {
    val data = Uri.Builder().scheme("kilometr-notification").appendPath(id).build()
    val intent = Intent(context, TripNotificationReceiver::class.java).setData(data)
    val flags = PendingIntent.FLAG_IMMUTABLE or if (create) PendingIntent.FLAG_UPDATE_CURRENT else PendingIntent.FLAG_NO_CREATE
    return PendingIntent.getBroadcast(context, 0, intent, flags)
  }

  fun schedule(context: Context, id: String, content: String, time: Long?, channel: String?) {
    cancel(context, id)
    if (time == null || time <= System.currentTimeMillis()) {
      show(context, id, JSONObject(content), channel)
      return
    }
    val record = JSONObject().put("channel", channel ?: DEFAULT_CHANNEL).put("content", JSONObject(content))
    store(context).edit().putString(DATA_PREFIX + id, record.toString()).apply()
    val manager = checkNotNull(context.getSystemService(AlarmManager::class.java))
    val request = checkNotNull(alarm(context, id, true))
    if (Build.VERSION.SDK_INT < 31 || manager.canScheduleExactAlarms()) {
      manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time, request)
    } else {
      manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, time, request)
    }
  }

  fun showScheduled(context: Context, id: String) {
    val data = store(context).getString(DATA_PREFIX + id, null) ?: return
    store(context).edit().remove(DATA_PREFIX + id).apply()
    runCatching {
      val record = JSONObject(data)
      show(context, id, record.getJSONObject("content"), record.optString("channel", DEFAULT_CHANNEL))
    }
  }

  fun cancel(context: Context, id: String) {
    val request = alarm(context, id, false)
    if (request != null) {
      context.getSystemService(AlarmManager::class.java)?.cancel(request)
      request.cancel()
    }
    store(context).edit().remove(DATA_PREFIX + id).apply()
  }

  fun cancelTripAlerts(context: Context) {
    for (record in store(context).all.keys.filter { it.startsWith(DATA_PREFIX + "kilometr.alert.") }) {
      cancel(context, record.removePrefix(DATA_PREFIX))
    }
  }

  fun scheduledIds(context: Context): Array<String> =
    store(context).all.keys.filter { it.startsWith(DATA_PREFIX) }
      .map { it.removePrefix(DATA_PREFIX) }.toTypedArray()

  fun dismiss(context: Context, id: String) {
    context.getSystemService(NotificationManager::class.java)?.cancel(id, id.hashCode())
  }

  private fun launch(context: Context, data: JSONObject?, action: String? = null): PendingIntent? {
    val deepLink = Uri.Builder().scheme("kilometr").apply {
      val shared = data?.optString("sharedTrip").orEmpty()
      val route = data?.optString("open").orEmpty()
      when {
        shared.isNotEmpty() -> authority("shared").appendQueryParameter("trip", shared)
        route.isNotEmpty() -> authority("routes").appendPath(route)
        else -> authority("home")
      }
      if (action == "kilometr.action.ticket") appendQueryParameter("action", "ticket")
    }.build()
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
      this.data = deepLink
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    } ?: return null
    return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  @SuppressLint("MissingPermission")
  private fun show(context: Context, id: String, data: JSONObject, channel: String?) {
    val manager = checkNotNull(context.getSystemService(NotificationManager::class.java))
    if (!manager.areNotificationsEnabled()) return
    val channelId = channel ?: DEFAULT_CHANNEL
    val title = data.optString("title")
    if (manager.getNotificationChannel(channelId) == null) {
      configureChannel(context, channelId, title.ifEmpty { context.applicationInfo.loadLabel(context.packageManager).toString() },
        "", NotificationManager.IMPORTANCE_DEFAULT)
    }
    val payload = data.optJSONObject("data")
    val builder = NotificationCompat.Builder(context, channelId)
      .setSmallIcon(R.drawable.ic_kilometr_tram)
      .setContentTitle(title)
      .setContentText(data.optString("body"))
      .setSubText(data.optString("subtitle"))
      .setStyle(NotificationCompat.BigTextStyle().bigText(data.optString("body")))
      .setContentIntent(launch(context, payload))
      .setOngoing(data.optBoolean("sticky"))
      .setAutoCancel(!data.optBoolean("sticky"))
    val category = data.optString("categoryIdentifier")
    val actions = JSONArray(store(context).getString("category:$category", "[]"))
    for (index in 0 until actions.length()) {
      val action = actions.getJSONObject(index)
      val identifier = action.optString("identifier")
      val intent = if (identifier == "kilometr.action.stop") {
        val broadcast = Intent(context, TripActionReceiver::class.java).setAction(TripActionReceiver.ACTION_STOP)
        PendingIntent.getBroadcast(context, 0, broadcast, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      } else {
        launch(context, payload, identifier)
      }
      if (intent != null) builder.addAction(R.drawable.ic_kilometr_route, action.optString("buttonTitle"), intent)
    }
    manager.notify(id, id.hashCode(), builder.build())
  }
}
