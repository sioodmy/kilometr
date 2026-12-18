package com.margelo.nitro.app.systempreferences

import android.content.Context
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

private class AccessibleControl(context: Context) : NitroViewGroup(context) {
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
