package app.kilometr.tracking

import android.app.AlarmManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat

object DepartureAlarmCore {
  fun get(context: Context): String? = DepartureAlarmStore.readNormalized(context)?.toString()

  fun permissions(context: Context): Map<String, Boolean> {
    val manager = context.getSystemService(NotificationManager::class.java)
    return mapOf(
      "notifications" to NotificationManagerCompat.from(context).areNotificationsEnabled(),
      "exact" to (Build.VERSION.SDK_INT < 31 || context.getSystemService(AlarmManager::class.java).canScheduleExactAlarms()),
      "fullScreen" to (Build.VERSION.SDK_INT < 34 || manager.canUseFullScreenIntent()),
      "channel" to (Build.VERSION.SDK_INT < 26 || manager.getNotificationChannel(DepartureAlarmService.CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE),
    )
  }

  fun openPermission(context: Context, kind: String): Boolean {
    val intent = when {
      kind == "exact" && Build.VERSION.SDK_INT >= 31 ->
        Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${context.packageName}"))
      kind == "fullScreen" && Build.VERSION.SDK_INT >= 34 ->
        Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:${context.packageName}"))
      kind == "channel" && Build.VERSION.SDK_INT >= 26 ->
        Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
          .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
          .putExtra(Settings.EXTRA_CHANNEL_ID, DepartureAlarmService.CHANNEL)
      else -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
    }
    return try {
      context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      true
    } catch (_: Exception) { false }
  }

  fun schedule(context: Context, json: String): Boolean = DepartureAlarmStore.schedule(context, json)

  fun cancel(context: Context): Boolean {
    DepartureAlarmStore.cancel(context)
    return true
  }
}
