package com.margelo.nitro.app.locationaccess

import android.annotation.SuppressLint
import android.content.Context
import android.location.Location
import android.os.Looper
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import java.util.concurrent.atomic.AtomicBoolean

internal object PlayLocation {
  @SuppressLint("MissingPermission")
  fun watch(context: Context, highAccuracy: Boolean, intervalMs: Double, distanceM: Double,
    listener: (Location) -> Unit): (() -> Unit)? {
    if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) != ConnectionResult.SUCCESS) return null
    val client = LocationServices.getFusedLocationProviderClient(context)
    val priority = if (highAccuracy) Priority.PRIORITY_HIGH_ACCURACY else Priority.PRIORITY_BALANCED_POWER_ACCURACY
    val request = LocationRequest.Builder(priority, intervalMs.toLong().coerceAtLeast(500L))
      .setMinUpdateDistanceMeters(distanceM.toFloat().coerceAtLeast(0f))
      .setWaitForAccurateLocation(false)
      .build()
    val stopped = AtomicBoolean(false)
    val callback = object : LocationCallback() {
      override fun onLocationResult(result: LocationResult) {
        if (stopped.get()) return
        result.lastLocation?.let { listener(it) }
      }
    }
    client.lastLocation.addOnSuccessListener { location ->
      if (!stopped.get() && location != null) listener(location)
    }
    client.requestLocationUpdates(request, callback, Looper.getMainLooper())
    return {
      stopped.set(true)
      client.removeLocationUpdates(callback)
    }
  }
}
