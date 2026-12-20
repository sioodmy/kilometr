package app.kilometr.tracking

import android.content.Context
import android.content.Intent
import android.location.Location
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.io.File
import java.util.concurrent.CopyOnWriteArraySet

object TrackingCore {
  private val locations = CopyOnWriteArraySet<(Location) -> Unit>()

  fun observeLocation(listener: (Location) -> Unit): () -> Unit {
    locations.add(listener)
    return { locations.remove(listener) }
  }

  fun emitLocation(location: Location) {
    for (listener in locations) {
      runCatching { listener(location) }
    }
  }

  fun canPromote(context: Context): Boolean = LiveUpdateFactory.canPromote(context)

  fun systemPalette(context: Context): Map<String, String> = DynamicColors.read(context)

  fun openSettings(context: Context): Boolean = runCatching {
    context.startActivity(
      Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
        .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    )
  }.isSuccess

  fun start(context: Context, json: String): Boolean {
    val plan = LiveTripPlan.fromJson(json) ?: return false
    if (LocalStopSignal.isPending(context)) return false
    LiveUpdateFactory.ensureChannel(context, plan.channelName, plan.channelDescription)
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
    return runCatching {
      val intent = LiveTripService.planIntent(context, json)
      if (LiveTripService.isRunning) context.startService(intent)
      else ContextCompat.startForegroundService(context, intent)
    }.isSuccess
  }

  fun stop(context: Context): Boolean {
    LocalStopSignal.clear(context)
    clearTransfer(context)
    runCatching { context.stopService(Intent(context, LiveTripService::class.java)) }
    runCatching { NotificationManagerCompat.from(context).cancel(LiveUpdateFactory.NOTIFICATION_ID) }
    return true
  }

  fun hasStopRequest(context: Context): Boolean = LocalStopSignal.isPending(context)
  fun consumeStopRequest(context: Context): Boolean = LocalStopSignal.consume(context)

  fun configureTransfer(context: Context, tripId: String, path: String): Boolean {
    if (LiveTripService.activeTripId != tripId) return false
    val file = File(path.removePrefix("file://"))
    if (!file.canonicalPath.startsWith(context.filesDir.canonicalPath + "/") || !file.isFile) return false
    TransferProtection.configure(context, tripId, path)
    return true
  }

  fun transferState(context: Context): String? = TransferProtection.readState(context)

  fun clearTransfer(context: Context): Boolean {
    TransferProtection.clear(context)
    TransferPresentation.cancel(context)
    return true
  }

}
