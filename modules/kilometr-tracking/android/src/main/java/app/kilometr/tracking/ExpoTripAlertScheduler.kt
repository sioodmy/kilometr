package app.kilometr.tracking

import android.content.Context
import expo.modules.notifications.service.delegates.ExpoSchedulingDelegate

internal object TripAlertScheduler {
  fun cancel(context: Context) {
    val scheduler = ExpoSchedulingDelegate(context)
    val ids = scheduler.getAllScheduledNotifications()
      .map { it.identifier }.filter { it.startsWith("kilometr.alert.") }
    scheduler.removeScheduledNotifications(ids)
  }
}
