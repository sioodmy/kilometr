package com.margelo.nitro.app.locationaccess

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Looper
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitroui.runtime.NitroActivity
import com.margelo.nitroui.runtime.NitroActivityInitializer

object LocationAccessInitializer : NitroActivityInitializer {
  internal lateinit var context: Context
    private set
  private var launcher: ActivityResultLauncher<Array<String>>? = null
  private var pending: Promise<String>? = null
  internal val permissions = arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)

  override fun onCreate(activity: NitroActivity) {
    context = activity.applicationContext
    val activityLauncher = activity.registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
      val request = pending
      pending = null
      request?.resolve(permission())
    }
    launcher = activityLauncher
    activity.lifecycle.addObserver(object : DefaultLifecycleObserver {
      override fun onDestroy(owner: LifecycleOwner) {
        if (launcher !== activityLauncher) return
        launcher = null
        pending?.reject(IllegalStateException("Activity closed during permission request"))
        pending = null
      }
    })
  }

  internal fun permission(): String {
    if (permissions.any { ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED }) {
      return "granted"
    }
    val asked = context.getSharedPreferences("kilometr-permissions", Context.MODE_PRIVATE).getBoolean("location", false)
    return if (asked) "denied" else "undetermined"
  }

  internal fun request(): Promise<String> {
    if (permission() == "granted") return Promise.resolved("granted")
    pending?.let { return it }
    val activeLauncher = launcher ?: return Promise.rejected(IllegalStateException("Activity unavailable"))
    val promise = Promise<String>()
    pending = promise
    try {
      context.getSharedPreferences("kilometr-permissions", Context.MODE_PRIVATE).edit().putBoolean("location", true).apply()
      activeLauncher.launch(permissions)
    } catch (error: RuntimeException) {
      pending = null
      promise.reject(error)
    }
    return promise
  }
}

class HybridLocationAccess : HybridLocationAccessSpec() {
  companion object : HybridLocationAccessSpec.Companion {
    private val context get() = LocationAccessInitializer.context
    private val manager get() = checkNotNull(context.getSystemService(LocationManager::class.java))
    override fun getPermission() = LocationAccessInitializer.permission()
    override fun hasPrecisePermission(): Boolean =
      ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
    override fun requestPermission() = LocationAccessInitializer.request()
    override fun isEnabled(): Promise<Boolean> = Promise.parallel {
      manager.getProviders(true).any { it == LocationManager.GPS_PROVIDER || it == LocationManager.NETWORK_PROVIDER }
    }

    private fun fusedAvailable(): Boolean =
      GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS

    private fun fix(location: Location) = LocationFix(
      location.latitude, location.longitude, if (location.hasAccuracy()) location.accuracy.toDouble() else -1.0,
      if (location.hasSpeed()) location.speed.toDouble() else null,
      if (location.hasBearing()) location.bearing.toDouble() else null, location.time.toDouble(),
    )

    @SuppressLint("MissingPermission")
    override fun lastKnown(): LocationFix? {
      if (getPermission() != "granted") return null
      return manager.getProviders(true).asSequence()
        .mapNotNull { provider -> runCatching { manager.getLastKnownLocation(provider) }.getOrNull() }
        .maxByOrNull { it.time }
        ?.let(::fix)
    }

    @SuppressLint("MissingPermission")
    override fun watch(highAccuracy: Boolean, intervalMs: Double, distanceM: Double,
      listener: Callback<(LocationFix) -> Unit>): Callback<() -> Unit> {
      check(getPermission() == "granted")
      lastKnown()?.let { listener.callAndForget(it) }
      if (fusedAvailable()) {
        return watchFused(highAccuracy, intervalMs, distanceM, listener)
      }
      return watchManager(highAccuracy, intervalMs, distanceM, listener)
    }

    @SuppressLint("MissingPermission")
    private fun watchFused(highAccuracy: Boolean, intervalMs: Double, distanceM: Double,
      listener: Callback<(LocationFix) -> Unit>): Callback<() -> Unit> {
      val client = LocationServices.getFusedLocationProviderClient(context)
      val priority = if (highAccuracy) Priority.PRIORITY_HIGH_ACCURACY else Priority.PRIORITY_BALANCED_POWER_ACCURACY
      val request = LocationRequest.Builder(priority, intervalMs.toLong().coerceAtLeast(500L))
        .setMinUpdateDistanceMeters(distanceM.toFloat().coerceAtLeast(0f))
        .setWaitForAccurateLocation(false)
        .build()
      val callback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
          result.lastLocation?.let { listener.callAndForget(fix(it)) }
        }
      }
      client.lastLocation.addOnSuccessListener { location ->
        if (location != null) listener.callAndForget(fix(location))
      }
      client.requestLocationUpdates(request, callback, Looper.getMainLooper())
      return Callback.native { client.removeLocationUpdates(callback) }
    }

    @SuppressLint("MissingPermission")
    private fun watchManager(highAccuracy: Boolean, intervalMs: Double, distanceM: Double,
      listener: Callback<(LocationFix) -> Unit>): Callback<() -> Unit> {
      val locationManager = manager
      val fine = hasPrecisePermission()
      val allowed = locationManager.getProviders(true).filter {
        it == LocationManager.NETWORK_PROVIDER || (fine && it == LocationManager.GPS_PROVIDER)
      }
      check(allowed.isNotEmpty())
      val providers = if (highAccuracy) allowed else allowed.sortedBy { it != LocationManager.NETWORK_PROVIDER }
      val updates = LocationListener { position -> listener.callAndForget(fix(position)) }
      try {
        for (provider in providers) {
          locationManager.requestLocationUpdates(provider, intervalMs.toLong(), distanceM.toFloat(), updates, Looper.getMainLooper())
        }
      } catch (error: RuntimeException) {
        locationManager.removeUpdates(updates)
        throw error
      }
      return Callback.native { locationManager.removeUpdates(updates) }
    }
  }
}
