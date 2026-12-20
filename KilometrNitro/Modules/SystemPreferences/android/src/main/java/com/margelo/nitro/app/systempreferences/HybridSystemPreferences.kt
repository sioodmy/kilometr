package com.margelo.nitro.app.systempreferences

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.graphics.Bitmap
import android.graphics.Canvas
import app.kilometr.tracking.TrackingCore
import android.os.Bundle
import android.os.Handler
import android.os.LocaleList
import android.os.Looper
import android.provider.Settings
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.HybridViewSpec
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitroui.runtime.NitroActivity
import com.margelo.nitroui.runtime.NitroActivityInitializer
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

object SystemPreferencesInitializer : NitroActivityInitializer, Application.ActivityLifecycleCallbacks {
  private val handler = Handler(Looper.getMainLooper())
  private val listeners = mutableSetOf<Callback<(String) -> Unit>>()
  private var initialized = false
  internal lateinit var context: Context
    private set
  private var visible = 0
  private val background = Runnable { if (visible == 0) setState("background") }
  internal var state = "inactive"
    private set

  override fun onCreate(activity: NitroActivity) {
    if (initialized) return
    initialized = true
    context = activity.applicationContext
    activity.application.registerActivityLifecycleCallbacks(this)
  }

  internal fun observe(listener: Callback<(String) -> Unit>): Callback<() -> Unit> {
    listeners.add(listener)
    return Callback.native {
      listeners.remove(listener)
      Unit
    }
  }

  private fun setState(value: String) {
    if (state == value) return
    state = value
    listeners.toList().forEach { it.callAndForget(value) }
  }

  override fun onActivityStarted(activity: Activity) {
    visible++
    handler.removeCallbacks(background)
  }

  override fun onActivityResumed(activity: Activity) {
    setState("active")
  }

  override fun onActivityPaused(activity: Activity) {
    setState("inactive")
  }

  override fun onActivityStopped(activity: Activity) {
    visible = (visible - 1).coerceAtLeast(0)
    if (visible == 0) handler.postDelayed(background, 200)
  }

  override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
  override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
  override fun onActivityDestroyed(activity: Activity) = Unit
}

class HybridSystemPreferences : HybridSystemPreferencesSpec() {
  companion object : HybridSystemPreferencesSpec.Companion {
    override fun getLanguages(): Array<String> {
      val locales = LocaleList.getDefault()
      return Array(locales.size()) { index -> locales[index].toLanguageTag() }
    }

    override fun motionEnabled(): Boolean = android.animation.ValueAnimator.areAnimatorsEnabled()

    override fun getAppState(): String = SystemPreferencesInitializer.state

    override fun getPalette(): Map<String, String> = TrackingCore.systemPalette(SystemPreferencesInitializer.context)

    override fun observeAppState(listener: Callback<(String) -> Unit>): Callback<() -> Unit> =
      SystemPreferencesInitializer.observe(listener)

    override fun openSettings(): Promise<Boolean> = Promise.parallel {
      val context = SystemPreferencesInitializer.context
      val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      runCatching { context.startActivity(intent) }.isSuccess
    }

    override fun capturePng(view: HybridViewSpec): Promise<ArrayBuffer> {
      val target = (view as NativeView).nativeState.view
      val width = target.width
      val height = target.height
      require(width > 0 && height > 0 && width.toLong() * height <= 8_000_000L)
      val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
      target.draw(Canvas(bitmap))
      return Promise.parallel {
        try {
          val output = ByteArrayOutputStream()
          check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output))
          ArrayBuffer.copy(ByteBuffer.wrap(output.toByteArray()))
        } finally {
          bitmap.recycle()
        }
      }
    }
  }
}
