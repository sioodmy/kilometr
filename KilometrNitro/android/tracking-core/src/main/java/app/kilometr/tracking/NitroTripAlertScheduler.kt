package app.kilometr.tracking

import android.content.Context
import app.kilometr.notifications.TripNotifications

internal object TripAlertScheduler {
  fun cancel(context: Context) = TripNotifications.cancelTripAlerts(context)
}
