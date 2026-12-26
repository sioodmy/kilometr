package com.margelo.nitro.app.locationaccess

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.GeomagneticField
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Looper
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.sqrt
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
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
      activeLauncher.launch(permissions)
      context.getSharedPreferences("kilometr-permissions", Context.MODE_PRIVATE).edit().putBoolean("location", true).apply()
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
      val stopFused = PlayLocation.watch(context, highAccuracy, intervalMs, distanceM) { location ->
        listener.callAndForget(fix(location))
      }
      if (stopFused != null) return Callback.native { stopFused() }
      return watchManager(highAccuracy, intervalMs, distanceM, listener)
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

    override fun watchHeading(listener: Callback<(HeadingSample) -> Unit>): Callback<() -> Unit> {
      val sensorManager = context.getSystemService(SensorManager::class.java)
        ?: return Callback.native { }
      val rotationSensor = sensorManager.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
      val magSensor = sensorManager.getDefaultSensor(Sensor.TYPE_MAGNETIC_FIELD)
      val accelSensor = if (rotationSensor == null) sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) else null
      if (rotationSensor == null && (magSensor == null || accelSensor == null)) {
        return Callback.native { }
      }

      val rotMatrix = FloatArray(9)
      val accelValues = FloatArray(3)
      val magValues = FloatArray(3)
      var hasAccel = false
      var hasMag = false
      var magAccuracyStatus = SensorManager.SENSOR_STATUS_ACCURACY_MEDIUM
      var fieldStrengthUt = 49.0
      var lastEmitMs = 0L
      var lastHeading = Double.NaN
      var lastAccDeg = Double.NaN
      var cachedDeclination = 0.0
      var hasDeclination = false
      var declinationCheckedMs = 0L

      fun currentDeclination(nowMs: Long): Pair<Double, Boolean> {
        if (declinationCheckedMs == 0L || nowMs - declinationCheckedMs > 600_000L) {
          declinationCheckedMs = nowMs
          val known = runCatching { lastKnown() }.getOrNull()
          if (known != null) {
            val geo = GeomagneticField(
              known.latitude.toFloat(),
              known.longitude.toFloat(),
              120f,
              nowMs,
            )
            cachedDeclination = geo.declination.toDouble()
            hasDeclination = true
          }
        }
        return cachedDeclination to hasDeclination
      }

      fun computeAccuracyDeg(): Double {
        // Pole magnetyczne Ziemi w Polsce to ok. 48-50 uT; silne odchylenie oznacza stal lub tramwaj obok telefonu.
        if (fieldStrengthUt < 12.0 || fieldStrengthUt > 110.0) return -1.0
        var base = when (magAccuracyStatus) {
          SensorManager.SENSOR_STATUS_ACCURACY_HIGH -> 12.0
          SensorManager.SENSOR_STATUS_ACCURACY_MEDIUM -> 24.0
          SensorManager.SENSOR_STATUS_ACCURACY_LOW -> 48.0
          else -> -1.0
        }
        if (base >= 0.0 && (fieldStrengthUt < 22.0 || fieldStrengthUt > 78.0)) {
          base = maxOf(base, 55.0)
        }
        return base
      }

      fun emitFromMatrix() {
        val nowMs = System.currentTimeMillis()
        if (nowMs - lastEmitMs < 60L) return
        // Płynne łączenie osi +Y (telefon płasko) i -Z (telefon pionowo) eliminuje przeskoki o 180 stopni.
        val wy = maxOf(0f, rotMatrix[8])
        val wNegZ = maxOf(0f, rotMatrix[7])
        var east = wy * rotMatrix[1] - wNegZ * rotMatrix[2]
        var north = wy * rotMatrix[4] - wNegZ * rotMatrix[5]
        if (east * east + north * north < 1e-4f) {
          east = rotMatrix[1]
          north = rotMatrix[4]
        }
        var heading = Math.toDegrees(atan2(east.toDouble(), north.toDouble()))
        val (decl, trueNorth) = currentDeclination(nowMs)
        if (trueNorth) heading += decl
        heading = ((heading % 360.0) + 360.0) % 360.0
        val accDeg = computeAccuracyDeg()

        val delta = if (lastHeading.isNaN()) 999.0 else abs(((heading - lastHeading + 540.0) % 360.0) - 180.0)
        if (delta < 0.6 && accDeg == lastAccDeg) return
        lastEmitMs = nowMs
        lastHeading = heading
        lastAccDeg = accDeg
        listener.callAndForget(HeadingSample(heading, accDeg, trueNorth, nowMs.toDouble()))
      }

      val sensorListener = object : SensorEventListener {
        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {
          if (sensor?.type == Sensor.TYPE_MAGNETIC_FIELD) {
            magAccuracyStatus = accuracy
          } else if (sensor?.type == Sensor.TYPE_ROTATION_VECTOR && magSensor == null) {
            magAccuracyStatus = accuracy
          }
        }

        override fun onSensorChanged(event: SensorEvent) {
          when (event.sensor.type) {
            Sensor.TYPE_MAGNETIC_FIELD -> {
              System.arraycopy(event.values, 0, magValues, 0, 3)
              hasMag = true
              fieldStrengthUt = sqrt(
                (magValues[0] * magValues[0] + magValues[1] * magValues[1] + magValues[2] * magValues[2]).toDouble()
              )
              if (rotationSensor == null && hasAccel) {
                if (SensorManager.getRotationMatrix(rotMatrix, null, accelValues, magValues)) {
                  emitFromMatrix()
                }
              }
            }
            Sensor.TYPE_ACCELEROMETER -> {
              System.arraycopy(event.values, 0, accelValues, 0, 3)
              hasAccel = true
              if (hasMag && SensorManager.getRotationMatrix(rotMatrix, null, accelValues, magValues)) {
                emitFromMatrix()
              }
            }
            Sensor.TYPE_ROTATION_VECTOR -> {
              SensorManager.getRotationMatrixFromVector(rotMatrix, event.values)
              emitFromMatrix()
            }
          }
        }
      }

      if (rotationSensor != null) {
        sensorManager.registerListener(sensorListener, rotationSensor, SensorManager.SENSOR_DELAY_UI)
        if (magSensor != null) {
          sensorManager.registerListener(sensorListener, magSensor, SensorManager.SENSOR_DELAY_NORMAL)
        }
      } else {
        sensorManager.registerListener(sensorListener, accelSensor, SensorManager.SENSOR_DELAY_UI)
        sensorManager.registerListener(sensorListener, magSensor, SensorManager.SENSOR_DELAY_UI)
      }

      return Callback.native {
        runCatching { sensorManager.unregisterListener(sensorListener) }
      }
    }
  }
}
