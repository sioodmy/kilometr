package app.kilometr.tracking

import android.content.Context
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class DepartureAlarmModule : Module() {
  private val context: Context?
    get() = appContext.reactContext?.applicationContext

  override fun definition() = ModuleDefinition {
    Name("KilometrAlarm")
    AsyncFunction("getAlarm") { context?.let(DepartureAlarmCore::get) }
    AsyncFunction("getPermissions") { context?.let(DepartureAlarmCore::permissions) ?: emptyMap() }
    AsyncFunction("openPermission") { kind: String ->
      context?.let { DepartureAlarmCore.openPermission(it, kind) } ?: false
    }
    AsyncFunction("schedule") { json: String ->
      context?.let { DepartureAlarmCore.schedule(it, json) } ?: false
    }
    AsyncFunction("cancel") { context?.let(DepartureAlarmCore::cancel) ?: true }
  }
}
