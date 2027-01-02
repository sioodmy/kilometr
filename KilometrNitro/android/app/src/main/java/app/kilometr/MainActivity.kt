package app.kilometr

import android.content.Intent
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.os.SystemClock
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.fragment.app.FragmentManager
import com.margelo.nitro.app.journeylinks.JourneyLinksInitializer
import com.margelo.nitroui.runtime.NitroActivity

class MainActivity : NitroActivity() {
  private var lastBackPressAtMs = 0L
  private var exitToast: Toast? = null

  private val doubleBackToExit =
    object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        // Podwójne cofnięcie chroni wyłącznie główny ekran; na podstronach nigdy nie pokazujemy Toasta wyjścia.
        if (hasStackedScreens(supportFragmentManager)) {
          return
        }
        val now = SystemClock.elapsedRealtime()
        if (now - lastBackPressAtMs <= EXIT_CONFIRM_WINDOW_MS) {
          lastBackPressAtMs = 0L
          exitToast?.cancel()
          moveTaskToBack(true)
          return
        }
        lastBackPressAtMs = now
        exitToast?.cancel()
        exitToast = Toast.makeText(
          this@MainActivity,
          getString(R.string.press_back_again_to_exit),
          Toast.LENGTH_SHORT,
        ).also { it.show() }
      }
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    // Bazowy callback przed fragmentami nawigacji: najpierw cofają się podstrony i arkusze,
    // a dopiero na głównym ekranie wymagamy drugiego gestu wstecz, aby wyjść z aplikacji.
    onBackPressedDispatcher.addCallback(this, doubleBackToExit)
    // Chroni przed jasną klatką okna zanim Nitro wyrenderuje pierwszy widok.
    val background = ColorDrawable(0xFF111414.toInt())
    window.setBackgroundDrawable(background)
    super.onCreate(savedInstanceState)
    window.setBackgroundDrawable(background)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    JourneyLinksInitializer.receive(intent)
    setIntent(Intent(intent).setData(null))
  }

  override fun onDestroy() {
    exitToast?.cancel()
    exitToast = null
    super.onDestroy()
  }

  private fun hasStackedScreens(fm: FragmentManager): Boolean {
    val added = fm.fragments.filter { it.isAdded }
    if (added.size > 1) return true
    return added.any { hasStackedScreens(it.childFragmentManager) }
  }

  companion object {
    private const val EXIT_CONFIRM_WINDOW_MS = 2_000L
  }
}
