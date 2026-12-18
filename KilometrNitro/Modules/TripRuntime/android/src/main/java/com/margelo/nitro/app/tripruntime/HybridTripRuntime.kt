package com.margelo.nitro.app.tripruntime

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import app.kilometr.notifications.TripNotifications
import app.kilometr.tracking.DepartureAlarmCore
import app.kilometr.tracking.TrackingCore
import app.kilometr.widgets.KilometrWidgets
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitroui.runtime.NitroActivity
import com.margelo.nitroui.runtime.NitroActivityInitializer

object TripRuntimeInitializer : NitroActivityInitializer {
  internal lateinit var context: Context
    private set
  private var permission: ActivityResultLauncher<String>? = null
  private var waiting: Promise<Boolean>? = null

  override fun onCreate(activity: NitroActivity) {
    context = activity.applicationContext
    val launcher = activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val current = waiting
      waiting = null
      current?.resolve(granted)
    }
    permission = launcher
    activity.lifecycle.addObserver(object : DefaultLifecycleObserver {
      override fun onDestroy(owner: LifecycleOwner) {
        if (permission !== launcher) return
        permission = null
        waiting?.resolve(false)
        waiting = null
      }
    })
  }

  internal fun isGranted(): Boolean =
    context.getSystemService(NotificationManager::class.java)?.areNotificationsEnabled() == true

  internal fun request(): Promise<Boolean> {
    if (Build.VERSION.SDK_INT < 33 || isGranted()) return Promise.resolved(isGranted())
    waiting?.let { return it }
    val launcher = permission ?: return Promise.resolved(false)
    val promise = Promise<Boolean>()
    waiting = promise
    try {
      launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
    } catch (error: RuntimeException) {
      waiting = null
      promise.reject(error)
    }
    return promise
  }
}

class HybridTripRuntime : HybridTripRuntimeSpec() {
  companion object : HybridTripRuntimeSpec.Companion {
    private val context get() = TripRuntimeInitializer.context

    override fun hasPermission(): Promise<Boolean> = Promise.resolved(TripRuntimeInitializer.isGranted())
    override fun requestPermission() = TripRuntimeInitializer.request()
    override fun canPromote(): Promise<Boolean> = Promise.parallel { TrackingCore.canPromote(context) }
    override fun openSettings(): Promise<Boolean> = Promise.parallel { TrackingCore.openSettings(context) }
    override fun startTrip(plan: String): Promise<Boolean> = Promise.parallel { TrackingCore.start(context, plan) }
    override fun stopTrip(): Promise<Boolean> = Promise.parallel { TrackingCore.stop(context) }
    override fun hasStopRequest(): Promise<Boolean> = Promise.parallel { TrackingCore.hasStopRequest(context) }
    override fun consumeStopRequest(): Promise<Boolean> = Promise.parallel { TrackingCore.consumeStopRequest(context) }
    override fun configureTransfer(tripId: String, path: String): Promise<Boolean> =
      Promise.parallel { TrackingCore.configureTransfer(context, tripId, path) }
    override fun transferState(): Promise<String?> = Promise.parallel { TrackingCore.transferState(context) }
    override fun clearTransfer(): Promise<Boolean> = Promise.parallel { TrackingCore.clearTransfer(context) }

    override fun observeLocation(listener: Callback<(TripFix) -> Unit>): Callback<() -> Unit> {
      val stop = TrackingCore.observeLocation { location ->
        listener.callAndForget(TripFix(
          location.latitude, location.longitude,
          if (location.hasAccuracy()) location.accuracy.toDouble() else null,
          if (location.hasSpeed()) location.speed.toDouble() else null,
          if (location.hasBearing()) location.bearing.toDouble() else null,
          location.time.toDouble(),
        ))
      }
      return Callback.native { stop() }
    }

    override fun configureChannel(id: String, name: String, description: String, importance: Double): Promise<Unit> =
      Promise.parallel { TripNotifications.configureChannel(context, id, name, description, importance.toInt()) }

    override fun configureCategory(id: String, actions: String): Promise<Unit> =
      Promise.parallel { TripNotifications.configureCategory(context, id, actions) }

    override fun schedule(identifier: String, content: String, fireAt: Double?, channel: String?): Promise<Unit> =
      Promise.parallel { TripNotifications.schedule(context, identifier, content, fireAt?.toLong(), channel) }

    override fun cancel(identifier: String): Promise<Unit> =
      Promise.parallel { TripNotifications.cancel(context, identifier) }

    override fun dismiss(identifier: String): Promise<Unit> =
      Promise.parallel { TripNotifications.dismiss(context, identifier) }

    override fun scheduledIds(): Promise<Array<String>> = Promise.parallel { TripNotifications.scheduledIds(context) }

    override fun departureAlarm(): Promise<String?> = Promise.parallel { DepartureAlarmCore.get(context) }

    override fun departureAlarmAccess(): Promise<DepartureAlarmAccess> = Promise.parallel {
      val permissions = DepartureAlarmCore.permissions(context)
      DepartureAlarmAccess(
        permissions.getValue("notifications"), permissions.getValue("exact"),
        permissions.getValue("fullScreen"), permissions.getValue("channel"),
      )
    }

    override fun openDepartureAlarmAccess(kind: String): Promise<Boolean> =
      Promise.parallel { DepartureAlarmCore.openPermission(context, kind) }

    override fun scheduleDepartureAlarm(plan: String): Promise<Boolean> =
      Promise.parallel { DepartureAlarmCore.schedule(context, plan) }

    override fun cancelDepartureAlarm(): Promise<Boolean> = Promise.parallel { DepartureAlarmCore.cancel(context) }

    override fun reloadWidgets(snapshot: String): Promise<Boolean> = Promise.parallel {
      KilometrWidgets.updateAll(context)
      true
    }
  }
}
