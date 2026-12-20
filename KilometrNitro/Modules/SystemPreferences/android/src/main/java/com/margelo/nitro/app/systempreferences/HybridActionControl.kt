package com.margelo.nitro.app.systempreferences

import android.animation.ValueAnimator
import android.content.Context
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.accessibility.AccessibilityNodeInfo
import android.view.animation.DecelerateInterpolator
import android.view.animation.OvershootInterpolator
import android.widget.Button
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

private val pressCurve = DecelerateInterpolator()
private val releaseCurve = OvershootInterpolator(0.65f)

private class AccessibleControl(context: Context) : NitroViewGroup(context) {
  var preview: Callback<(String) -> Unit>? = null
  private var downX = 0f
  private var downY = 0f
  private var previewing = false
  private var armed = false
  private val showPreview = Runnable {
    if (preview == null || !isEnabled || !isAttachedToWindow) return@Runnable
    previewing = true
    armed = false
    parent?.requestDisallowInterceptTouchEvent(true)
    performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    preview?.callAndForget("show")
  }

  private fun finishPreview(open: Boolean) {
    removeCallbacks(showPreview)
    if (!previewing) return
    previewing = false
    parent?.requestDisallowInterceptTouchEvent(false)
    isPressed = false
    preview?.callAndForget(if (open) "open" else "close")
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (preview == null || !isEnabled) return super.onTouchEvent(event)
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.rawX
        downY = event.rawY
        postDelayed(showPreview, 400L)
      }
      MotionEvent.ACTION_MOVE -> {
        if (previewing) {
          val distance = (downY - event.rawY) / resources.displayMetrics.density
          val next = distance >= (if (armed) 58f else 72f)
          if (next != armed) {
            armed = next
            performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
            preview?.callAndForget(if (armed) "arm" else "show")
          }
          return true
        }
        val slop = ViewConfiguration.get(context).scaledTouchSlop
        if (kotlin.math.abs(event.rawX - downX) > slop || kotlin.math.abs(event.rawY - downY) > slop) {
          removeCallbacks(showPreview)
        }
      }
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_DOWN -> {
        val consumed = previewing
        finishPreview(event.actionMasked == MotionEvent.ACTION_UP && armed)
        if (consumed) return true
      }
    }
    return super.onTouchEvent(event)
  }

  override fun setPressed(pressed: Boolean) {
    val changed = isPressed != pressed
    super.setPressed(pressed)
    if (!changed || !isAttachedToWindow || !ValueAnimator.areAnimatorsEnabled()) return
    val scale = if (pressed) 0.965f else 1f
    animate().scaleX(scale).scaleY(scale)
      .setDuration(if (pressed) 55L else 175L)
      .setInterpolator(if (pressed) pressCurve else releaseCurve)
      .start()
  }

  override fun onDetachedFromWindow() {
    finishPreview(false)
    animate().cancel()
    scaleX = 1f
    scaleY = 1f
    super.onDetachedFromWindow()
  }

  override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
    super.onInitializeAccessibilityNodeInfo(info)
    info.className = Button::class.java.name
  }

  override fun onViewAdded(child: View) {
    super.onViewAdded(child)
    child.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
  }
}

class HybridActionControl private constructor(
  private val control: AccessibleControl,
  override val nativeState: ViewState,
) : HybridActionControlSpec(), NativeView, ViewOperations by nativeState {
  override var onPress: Callback<() -> Unit>? = null
  override var onPreview: Callback<(String) -> Unit>?
    get() = control.preview
    set(value) { control.preview = value }

  override var label: String
    get() = control.contentDescription?.toString().orEmpty()
    set(value) { control.contentDescription = value }

  override var selected: Boolean
    get() = control.isSelected
    set(value) { control.isSelected = value }

  override var enabled: Boolean
    get() = control.isEnabled
    set(value) { control.isEnabled = value }

  init {
    nativeState.bind(this)
    control.isFocusable = true
    control.setOnClickListener {
      if (enabled) onPress?.callAndForget()
    }
  }

  companion object : HybridActionControlSpec.Companion {
    override fun constructor(): HybridActionControl {
      val control = AccessibleControl(AndroidHost.context)
      return HybridActionControl(control, ViewState(control))
    }
  }
}
