package com.margelo.nitro.app.locationaccess

import android.content.Context
import android.location.Location

internal object PlayLocation {
  @Suppress("UNUSED_PARAMETER")
  fun watch(context: Context, highAccuracy: Boolean, intervalMs: Double, distanceM: Double,
    listener: (Location) -> Unit): (() -> Unit)? = null
}
