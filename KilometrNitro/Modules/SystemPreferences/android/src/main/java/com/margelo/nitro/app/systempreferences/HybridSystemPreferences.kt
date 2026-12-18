package com.margelo.nitro.app.systempreferences

import android.os.LocaleList

class HybridSystemPreferences : HybridSystemPreferencesSpec() {
  companion object : HybridSystemPreferencesSpec.Companion {
    override fun getLanguages(): Array<String> {
      val locales = LocaleList.getDefault()
      return Array(locales.size()) { index -> locales[index].toLanguageTag() }
    }
  }
}
