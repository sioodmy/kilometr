package app.kilometr.tracking

import android.content.Context
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class KilometrTrackingModule : Module() {
  private var removeLocationObserver: (() -> Unit)? = null
  private val context: Context?
    get() = appContext.reactContext?.applicationContext

  override fun definition() = ModuleDefinition {
    Name("KilometrTracking")
    Events("onTripLocation")

    OnCreate {
      removeLocationObserver = TrackingCore.observeLocation { location ->
        sendEvent(
          "onTripLocation",
          mapOf<String, Any?>(
            "lat" to location.latitude,
            "lon" to location.longitude,
            "accuracy" to (if (location.hasAccuracy()) location.accuracy.toDouble() else null),
            "speed" to (if (location.hasSpeed()) location.speed.toDouble() else null),
            "heading" to (if (location.hasBearing()) location.bearing.toDouble() else null),
            "timestamp" to location.time,
          ),
        )
      }
    }

    OnDestroy {
      removeLocationObserver?.invoke()
      removeLocationObserver = null
    }

    Function("isAvailable") { true }
    Function("supportsTransferDecisions") { true }
    AsyncFunction("configureTransferProtection") { tripId: String, path: String ->
      context?.let { TrackingCore.configureTransfer(it, tripId, path) } ?: false
    }
    AsyncFunction("getTransferProtectionState") { context?.let(TrackingCore::transferState) }
    AsyncFunction("canPromote") { context?.let(TrackingCore::canPromote) ?: false }
    AsyncFunction("openNotificationSettings") { context?.let(TrackingCore::openSettings) ?: false }
    AsyncFunction("getSystemPalette") { context?.let(DynamicColors::read) ?: emptyMap<String, String>() }
    AsyncFunction("startTrip") { json: String -> context?.let { TrackingCore.start(it, json) } ?: false }
    AsyncFunction("stopTrip") { context?.let(TrackingCore::stop) ?: false }
    AsyncFunction("consumeStopRequest") { context?.let(TrackingCore::consumeStopRequest) ?: false }
    AsyncFunction("hasStopRequest") { context?.let(TrackingCore::hasStopRequest) ?: false }
  }
}
